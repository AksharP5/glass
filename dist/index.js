// A packet starts with its sequence number and byte count. The high bits
// of the count describe which representation of the reference to copy.
const HEADER = 8;
const PATCH = 0x80000000;
const UNSTUFFED = 0x40000000;
const REMAPPED = 0x20000000;
const MAX_BYTES = 8 * 1024 * 1024;
const MIN_RUN = 16;
function checkSize(size) {
    if (size === 0 || size > MAX_BYTES)
        throw new RangeError("Invalid frame size");
}
function word(data, i) {
    return (data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3];
}
function viewOf(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function hash(value) {
    return Math.imul(value, 0x9e3779b1) >>> 16;
}
function shifted(data, i, shift) {
    return (((data[i] << 8) | data[i + 1]) >>> (8 - shift)) & 255;
}
function shiftedWord(data, i, shift) {
    const bits = data.getInt32(i);
    return shift ? (bits << shift) | (data.getUint8(i + 4) >>> (8 - shift)) : bits;
}
// A JPEG scan escapes each FF as FF 00. After a bit shift those zeros
// move to unrelated positions and break otherwise long matches. Only
// transform a single escaped span with an unambiguous inverse.
function scanStart(bytes) {
    if (bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217)
        return;
    for (let i = bytes.indexOf(255, 2); i >= 0; i = bytes.indexOf(255, i + 1)) {
        if (bytes[i + 1] === 218)
            return i + 2;
    }
}
function transformScan(bytes, mode) {
    const start = scanStart(bytes);
    if (start === undefined)
        return;
    const end = bytes.length - 2;
    let size = bytes.length;
    if (mode === "restore") {
        // Count escapes with native scans so the output is sized in one pass.
        for (let i = bytes.indexOf(255, start); i >= 0 && i < end; i = bytes.indexOf(255, i + 1))
            size++;
        checkSize(size);
    }
    const out = new Uint8Array(size);
    out.set(bytes.subarray(0, start));
    let pos = start;
    // Copy each escape-free span with one native copy. Short spans go byte
    // by byte so dense escape clusters don't pay for a subarray per pair.
    for (let i = start; i < end;) {
        const escape = bytes.indexOf(255, i);
        if (escape < 0 || escape >= end) {
            out.set(bytes.subarray(i, end), pos);
            pos += end - i;
            break;
        }
        if (mode === "remove" && bytes[escape + 1] !== 0)
            return;
        // Removing keeps the FF and skips its stuffed zero; restoring copies
        // the FF and inserts a zero after it.
        const stop = mode === "remove" ? escape : escape + 1;
        if (stop - i >= 16) {
            out.set(bytes.subarray(i, stop), pos);
            pos += stop - i;
            i = stop;
        }
        else {
            while (i < stop)
                out[pos++] = bytes[i++];
        }
        if (mode === "restore") {
            out[pos++] = 0;
        }
        else {
            out[pos++] = 255;
            i = escape + 2;
        }
    }
    out.set(bytes.subarray(end), pos);
    return out.subarray(0, pos + 2);
}
function scanOf(reference) {
    return "scan" in reference ? reference.scan : transformScan(reference.image, "remove");
}
function imageOf(reference) {
    if ("image" in reference)
        return reference.image;
    const image = transformScan(reference.scan, "restore");
    if (!image)
        throw new RangeError("Invalid JPEG patch");
    return image;
}
// A small edit can change the optimized Huffman codes for the whole JPEG.
// Recognize the common baseline layout. Other layouts use ordinary matches.
function jpegTables(bytes) {
    const tables = [];
    let blocks = 0;
    for (let i = 2; i + 4 <= bytes.length;) {
        const marker = bytes[i + 1];
        const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
        if (bytes[i] !== 255 || end <= i + 4 || end > bytes.length || end > 2048)
            return;
        if (marker === 0xc0 && end === i + 19 && bytes[i + 9] === 3) {
            const sampling = bytes[i + 11];
            blocks = (sampling >>> 4) * (sampling & 15);
        }
        if (marker === 0xc4) {
            if (bytes[i + 4] !== [0, 16, 1, 17][tables.length])
                return;
            tables.push(bytes.subarray(i + 5, end));
        }
        if (marker === 0xda) {
            if (tables.length === 4 && [1, 2, 4].includes(blocks))
                return { tables, blocks, end };
            return;
        }
        i = end;
    }
}
// Short codes share a 10-bit lookup. Reserve a full 16 bits of lookahead
// for the final 16 prefixes, where the longer codes usually fall.
function codeIndex(bits) {
    return bits < 0xfc00 ? bits >>> 6 : bits - 0xf800;
}
function huffman(data, mode) {
    const table = new Uint32Array(mode === "write" ? 256 : 2048);
    let code = 0;
    let pos = 16;
    for (let width = 1; width <= 16; width++) {
        for (let i = 0; i < data[width - 1]; i++) {
            if (pos >= data.length || code >= 1 << width)
                return;
            const symbol = data[pos++];
            if (mode === "write") {
                table[symbol] = (width << 16) | code;
            }
            else {
                const start = codeIndex(code << (16 - width));
                const end = codeIndex((code + 1) << (16 - width));
                if (start >= end)
                    return;
                table.fill((width << 8) | symbol, start, end);
            }
            code++;
        }
        code <<= 1;
    }
    if (pos === data.length)
        return table;
}
function remap(base, target, requireStableChroma = false) {
    const before = jpegTables(base);
    const after = jpegTables(target);
    if (!before || !after || before.blocks !== after.blocks)
        return;
    // A small text edit can change every luminance code. A change in the
    // chroma codes too, with no useful matches, usually means a new scene.
    let changed = false;
    for (const [i, data] of before.tables.entries()) {
        const next = after.tables[i];
        if (data.length === next.length && data.every((v, j) => v === next[j]))
            continue;
        if (i >= 2 && requireStableChroma)
            return;
        changed = true;
    }
    if (!changed)
        return;
    const symbols = [];
    const codes = [];
    for (const [i, data] of before.tables.entries()) {
        const read = huffman(data, "read");
        const write = huffman(after.tables[i], "write");
        if (!read || !write)
            return;
        symbols.push(read);
        codes.push(write);
    }
    // This temporary dictionary can omit the tail or contain symbols absent
    // from the target. Only verified byte matches will become copies.
    const out = new Uint8Array(base.length + Math.floor(base.length / 16));
    const blocks = before.blocks;
    const endBit = (base.length - 2) * 8 - 7;
    let pos = 0;
    let bits = 0;
    let buffered = 0;
    let block = 0;
    let coefficient = 0;
    let read = symbols[0];
    let write = codes[0];
    for (let bit = before.end * 8; bit < endBit;) {
        const window = word(base, bit >>> 3) << (bit & 7);
        const peek = window >>> 16;
        const entry = read[peek < 0xfc00 ? peek >>> 6 : peek - 0xf800];
        const symbol = entry & 255;
        const extra = symbol & 15;
        let width = (entry >>> 8) + extra;
        if (!entry || width + (bit & 7) > 32)
            return;
        let value = window >>> (32 - width);
        bit += width;
        const replacement = write[symbol];
        if (replacement) {
            value = ((replacement & 65535) << extra) | (value & ((1 << extra) - 1));
            width = (replacement >>> 16) + extra;
        }
        if (width + buffered > 32 || pos + 4 > out.length)
            return;
        bits = (bits << width) | value;
        buffered += width;
        while (buffered >= 8) {
            buffered -= 8;
            out[pos++] = bits >>> buffered;
        }
        // A zero AC symbol ends the block. The high nibble counts skipped zeros.
        // The read/write pair only changes when a block ends (back to a DC
        // table) or right after a symbol read with a zero count (on to its AC
        // table), so refresh it at those transitions instead of per symbol.
        const wasZero = coefficient === 0;
        coefficient = coefficient !== 0 && symbol === 0 ? 64 : coefficient + (symbol >>> 4) + 1;
        if (coefficient >= 64) {
            coefficient = 0;
            if (++block === blocks + 2)
                block = 0;
            const dc = block < blocks ? 0 : 2;
            read = symbols[dc];
            write = codes[dc];
        }
        else if (wasZero) {
            const ac = (block < blocks ? 0 : 2) + 1;
            read = symbols[ac];
            write = codes[ac];
        }
    }
    return { scan: out.subarray(0, pos), prefix: after.end };
}
function patch(base, frame, table, prefix = 0) {
    // Index all eight bit alignments. Spread the samples out for large
    // images so the end of the scan doesn't evict most of the beginning.
    const source = viewOf(base);
    const target = viewOf(frame);
    const stride = Math.max(32, Math.ceil(base.length * 8 / table.length));
    table.fill(-1);
    function index(i) {
        if (i + 5 > base.length)
            return;
        let bits = source.getInt32(i);
        for (let shift = 0; shift < 8; shift++) {
            table[hash(bits)] = i * 8 + shift;
            bits = (bits << 1) | ((base[i + 4] >>> (7 - shift)) & 1);
        }
    }
    for (let i = 0; i < base.length; i += stride)
        index(i);
    // Unrelated frames rarely share even two of these windows. Avoid a
    // full scan and a temporary output buffer during sustained motion.
    const span = Math.min(stride + MIN_RUN, frame.length - MIN_RUN);
    let hits = 0;
    for (let sample = 0; sample < 12 && hits < 2; sample++) {
        const at = Math.floor(((sample + 0.5) * (frame.length - span - MIN_RUN)) / 12);
        for (let j = at; j < at + span; j++) {
            const offset = table[hash(target.getInt32(j))];
            if (offset < 0)
                continue;
            const i = offset >>> 3;
            if (i + 9 <= base.length && target.getInt32(j + 4) === shiftedWord(source, i + 4, offset & 7)) {
                hits++;
                break;
            }
        }
    }
    if (hits < 2)
        return;
    const budget = Math.floor(frame.length * 0.9);
    if (prefix >= budget)
        return;
    const out = new Uint8Array(HEADER + budget);
    const view = new DataView(out.buffer);
    if (prefix)
        out.set(frame.subarray(0, prefix), HEADER);
    let pos = HEADER + prefix;
    let start = prefix;
    // Negative lengths introduce raw bytes. Positive lengths copy from a bit offset.
    function literal(end) {
        if (end === start)
            return;
        view.setInt32(pos, start - end);
        out.set(frame.subarray(start, end), pos + 4);
        pos += 4 + end - start;
    }
    for (let j = prefix; j + MIN_RUN <= frame.length;) {
        const offset = table[hash(target.getInt32(j))];
        if (offset < 0) {
            j++;
            continue;
        }
        const shift = offset & 7;
        let i = offset >>> 3;
        const limit = Math.min(frame.length - j, base.length - i - (shift ? 1 : 0));
        let length = 0;
        while (length + 4 <= limit && target.getInt32(j + length) === shiftedWord(source, i + length, shift)) {
            length += 4;
        }
        while (length < limit && frame[j + length] === shifted(base, i + length, shift))
            length++;
        if (length < MIN_RUN) {
            j++;
            continue;
        }
        const end = j + length;
        while (j > start && i > 0 && frame[j - 1] === shifted(base, i - 1, shift)) {
            j--;
            i--;
        }
        if (pos + 12 + j - start > out.length)
            return;
        literal(j);
        view.setInt32(pos, end - j);
        view.setUint32(pos + 4, i * 8 + shift);
        pos += 8;
        // A changed code often interrupts a match for only a few bytes.
        // Look nearby before waiting for the next widely spaced sample.
        if (stride > 32) {
            const next = (offset >>> 3) + length;
            for (let gap = 4; gap < stride; gap *= 4)
                index(next + gap);
        }
        j = start = end;
    }
    if (pos + 4 + frame.length - start > out.length)
        return;
    literal(frame.length);
    return out.slice(0, pos);
}
/** One encoder per ordered stream. Only encode frames selected for transmission. */
export function createEncoder() {
    // Without link feedback, don't spend a full-scan transcode (plus the
    // same transcode at the decoder) to save a small fraction of the frame
    // on the wire. The floor scales down for small frames, whose transcode
    // is cheap, and caps at 16 KiB for large ones. The stream sender
    // passes a link-derived budget instead.
    return createPacketEncoder((length) => Math.min(16 * 1024, Math.max(4096, length / 16)));
}
function createPacketEncoder(transferBudget) {
    const table = new Int32Array(65536);
    let previous;
    let sequence = 0;
    function packet(frame, delta, size = frame.length) {
        const bytes = delta ?? new Uint8Array(HEADER + frame.length);
        const view = new DataView(bytes.buffer);
        sequence = (sequence + 1) >>> 0;
        view.setUint32(0, sequence);
        view.setUint32(4, delta ? PATCH | size : frame.length);
        if (!delta)
            bytes.set(frame, HEADER);
        return bytes;
    }
    return {
        encode(frame) {
            checkSize(frame.length);
            const base = previous;
            const match = base && frame.length >= 512;
            const current = match ? transformScan(frame, "remove") : undefined;
            previous = current ? { scan: current } : { image: new Uint8Array(frame) };
            if (!match)
                return packet(frame);
            const reference = current && scanOf(base);
            if (current && reference) {
                const delta = patch(reference, current, table);
                const length = delta?.length ?? current.length;
                // A second pass at both ends can cost more than sending a small
                // patch. Still try to rescue a full image after a change of codes.
                const expensive = !delta || length > Math.max(current.length / 64, transferBudget(current.length));
                if (expensive && length >= 4096 && Math.abs(current.length - reference.length) < current.length / 64) {
                    const mapped = remap(reference, current, !delta);
                    const smaller = mapped && patch(mapped.scan, current, table, mapped.prefix);
                    if (smaller && smaller.length < length / 2) {
                        return packet(frame, smaller, REMAPPED | UNSTUFFED | current.length);
                    }
                }
                return packet(frame, delta, UNSTUFFED | current.length);
            }
            return packet(frame, patch(imageOf(base), frame, table));
        },
        /** Send this reply when a decoder loses its reference, even if capture is idle. */
        refresh(frame) {
            if (frame) {
                checkSize(frame.length);
                previous = { image: new Uint8Array(frame) };
            }
            if (!previous)
                throw new Error("No frame to refresh");
            return packet(imageOf(previous));
        },
    };
}
function apply(view, base, size, prefix = 0) {
    const frame = new Uint8Array(size);
    const source = viewOf(base);
    const target = viewOf(frame);
    if (prefix)
        frame.set(new Uint8Array(view.buffer, view.byteOffset + HEADER, prefix));
    let written = prefix;
    for (let pos = HEADER + prefix; pos < view.byteLength;) {
        const run = view.getInt32(pos);
        pos += 4;
        if (!run || written + Math.abs(run) > size)
            throw new RangeError("Invalid run length");
        if (run < 0) {
            if (pos - run > view.byteLength)
                throw new RangeError("Truncated literal");
            frame.set(new Uint8Array(view.buffer, view.byteOffset + pos, -run), written);
            pos -= run;
            written -= run;
            continue;
        }
        const offset = view.getUint32(pos);
        pos += 4;
        if (offset + run * 8 > base.length * 8)
            throw new RangeError("Invalid reference");
        const shift = offset & 7;
        const from = offset >>> 3;
        if (shift === 0) {
            frame.set(base.subarray(from, from + run), written);
        }
        else {
            let k = 0;
            for (; k + 4 <= run; k += 4)
                target.setInt32(written + k, shiftedWord(source, from + k, shift));
            for (; k < run; k++)
                frame[written + k] = shifted(base, from + k, shift);
        }
        written += run;
    }
    if (written !== size)
        throw new RangeError("Incomplete frame");
    return frame;
}
/** Reconstruct every message in order before dropping frames for display. */
export function createDecoder() {
    let previous;
    let sequence = 0;
    return {
        /** A null result requires a refresh. Malformed messages throw RangeError. */
        decode(bytes) {
            const view = viewOf(bytes);
            const next = view.getUint32(0);
            const flags = view.getUint32(4);
            const size = flags & ~(PATCH | UNSTUFFED | REMAPPED);
            checkSize(size);
            if (flags & REMAPPED && !(flags & UNSTUFFED))
                throw new RangeError("Invalid JPEG flags");
            let current;
            if (flags & PATCH) {
                if (bytes.length >= HEADER + size)
                    throw new RangeError("Oversized patch");
                if (!previous || next !== (sequence + 1) >>> 0) {
                    previous = undefined;
                    return null;
                }
                if (flags & UNSTUFFED) {
                    const base = scanOf(previous);
                    if (!base)
                        throw new RangeError("Invalid JPEG reference");
                    const mapped = flags & REMAPPED ? remap(base, bytes.subarray(HEADER)) : undefined;
                    if (flags & REMAPPED && !mapped)
                        throw new RangeError("Invalid JPEG tables");
                    current = { scan: apply(view, mapped?.scan ?? base, size, mapped?.prefix) };
                }
                else {
                    current = { image: apply(view, imageOf(previous), size) };
                }
            }
            else {
                if (flags & UNSTUFFED || bytes.length !== HEADER + size)
                    throw new RangeError("Invalid full frame");
                current = { image: new Uint8Array(bytes.subarray(HEADER)) };
            }
            // A restored JPEG already has its own buffer. Never expose the reference.
            const image = "image" in current ? current.image.slice() : imageOf(current);
            previous = current;
            sequence = next;
            return image;
        },
    };
}
// While the viewer is blocked, overwrite the waiting capture's storage.
// The previous view may be shorter than its buffer after a resize.
function copyForLater(frame, previous) {
    if (!previous || previous.buffer.byteLength < frame.length)
        return new Uint8Array(frame);
    const copy = new Uint8Array(previous.buffer, 0, frame.length);
    copy.set(frame);
    return copy;
}
/** A one-frame send window for hosts without their own backpressure. */
export function createSender(send) {
    const encoder = createEncoder();
    let waiting = false;
    let pending;
    return {
        push(frame) {
            if (waiting) {
                checkSize(frame.length);
                pending = copyForLater(frame, pending);
                return;
            }
            const packet = encoder.encode(frame);
            waiting = true;
            send(packet);
        },
        /** Reply exactly once per packet, over the same ordered connection. */
        reply(message) {
            if (!waiting)
                return;
            const next = pending;
            pending = undefined;
            if (message === "refresh")
                send(encoder.refresh(next));
            else if (next)
                send(encoder.encode(next));
            else
                waiting = false;
        },
    };
}
const START = 0x80000000;
const MIN_CHUNK = 4096;
const INITIAL_CHUNK = 32 * 1024;
const MAX_CHUNK = 256 * 1024;
const WINDOW = 5;
const MIN_CHUNK_MS = 6;
const MAX_IDLE_PROBES = 16;
/** Pipeline bounded chunks over an ordered connection with one reply per message. */
export function createStreamSender(send) {
    const flight = [];
    let pending;
    let packet;
    let offset = 0;
    let pumping = false;
    let outstanding = 0;
    let limit = INITIAL_CHUNK;
    let rtt = 0;
    let burst;
    let delayed;
    let lastReplyEnd = 0;
    const chunkTime = () => Math.max(MIN_CHUNK_MS, rtt / (WINDOW - 1));
    const encoder = createPacketEncoder(() => limit * MIN_CHUNK_MS / chunkTime());
    const similar = (a, b) => Math.abs(a - b) < b / 5;
    const late = (elapsed) => elapsed > Math.max(40, 2 * rtt);
    function canSend() {
        if (flight.length >= WINDOW || outstanding === 3)
            return false;
        if (packet && offset > 0)
            return true;
        // Keep a third regular image replaceable unless it fits in one write.
        const size = pending ? HEADER + pending.length : packet?.length ?? 0;
        return outstanding < 2 || size <= limit;
    }
    function measure({ bytes, duration }) {
        // A few kilobytes often arrive in the same read as the probe. Don't
        // let the scheduling of one small edit set the window for a scroll.
        if (bytes < INITIAL_CHUNK && bytes < limit)
            return;
        const estimate = bytes * chunkTime() / Math.max(0.1, duration - rtt);
        limit = Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, Math.round(estimate)));
    }
    function observeChunk(sent, now, gap) {
        if (burst?.left) {
            // Count only chunks that left before the first reply.
            burst.bytes += sent.length;
            burst.left--;
            if (burst.left && !sent.end)
                return;
            burst.left = 0;
            burst.duration = now - burst.start;
            measure(burst);
            return;
        }
        // A longer route can look like congestion throughout a transfer.
        // Look for closely spaced, unbatched replies with the same delay
        // in two rounds. The second chunk must leave after the first reply.
        const elapsed = now - sent.time;
        const independent = !delayed || sent.time >= delayed.time;
        if (independent && sent.length === sent.limit && late(elapsed) && gap > 0.2 && gap < elapsed / 12) {
            if (delayed && now - delayed.time < 2 * elapsed && similar(delayed.elapsed, elapsed)) {
                rtt = Math.min(delayed.elapsed, elapsed) - gap;
                limit = Math.min(MAX_CHUNK, 2 * limit);
                burst = undefined;
                delayed = undefined;
            }
            else {
                delayed = { time: now, elapsed };
            }
        }
        if (sent.limit !== limit || sent.length < MIN_CHUNK)
            return;
        burst = undefined;
        if (elapsed > rtt + Math.max(12, rtt * 0.6)) {
            limit = Math.max(MIN_CHUNK, Math.round(limit * 0.75));
        }
        else if (sent.length === limit && elapsed < rtt + Math.max(5, rtt * 0.2)) {
            limit = Math.min(MAX_CHUNK, Math.round(limit * 1.5));
        }
    }
    function pump() {
        if (pumping)
            return;
        pumping = true;
        try {
            while (canSend()) {
                // An overdue probe makes the old estimate suspect. Time one more
                // reply before committing another large image to this connection.
                if (pending && pending.length > INITIAL_CHUNK && !packet && flight.length >= 2 && rtt) {
                    if (flight.some((entry) => "confirm" in entry))
                        return;
                    const probe = flight.find((entry) => "samples" in entry);
                    const time = performance.now();
                    if (probe && late(time - probe.time)) {
                        flight.push({ time, confirm: probe });
                        send(new Uint8Array());
                        continue;
                    }
                }
                // An unsent refresh can always be replaced. Once a transfer starts,
                // switch only if a full replacement costs less than finishing it.
                if (pending && (!packet || offset === 0 || HEADER + pending.length < packet.length - offset)) {
                    packet = packet ? encoder.refresh(pending) : encoder.encode(pending);
                    pending = undefined;
                    offset = 0;
                }
                if (!packet)
                    return;
                // An idle probe may return before the next capture. Time the new
                // burst separately so that early reply doesn't extend the window.
                const idle = flight.length === 0 || (flight.length === 1 && "followUp" in flight[0]);
                if (idle && offset === 0 && packet.length >= MIN_CHUNK) {
                    const samples = WINDOW - flight.length - 1;
                    flight.push({ time: performance.now(), samples });
                    send(new Uint8Array());
                    if (pending)
                        continue;
                }
                const remaining = packet.length - offset;
                const length = Math.min(remaining, limit);
                // The first chunk contains the packet's sequence. Repeat it on
                // continuations so equally sized tails cannot cross frame boundaries.
                const header = offset ? 8 : 4;
                const chunk = new Uint8Array(header + length);
                new DataView(chunk.buffer).setUint32(0, remaining | (offset ? 0 : START));
                if (offset)
                    chunk.set(packet.subarray(0, 4), 4);
                chunk.set(packet.subarray(offset, offset + length), header);
                offset += length;
                let end;
                if (offset === packet.length) {
                    // One keystroke may change just a few hundred bytes of a large
                    // screenshot. Count small, single-write patches only against WINDOW.
                    const compact = offset === length && length <= INITIAL_CHUNK && (word(packet, 4) & PATCH) !== 0;
                    end = compact ? "compact" : "regular";
                    if (!compact)
                        outstanding++;
                    packet = undefined;
                }
                flight.push({ time: performance.now(), length, end, limit });
                send(chunk);
            }
        }
        finally {
            pumping = false;
        }
    }
    return {
        push(frame) {
            checkSize(frame.length);
            // A lone message can't be a probe with a frame behind it. Only
            // put owned storage in pending, even if send throws or calls push.
            if (!pumping && !packet && !pending && flight.length < 2) {
                packet = encoder.encode(frame);
                offset = 0;
            }
            else {
                pending = copyForLater(frame, pending);
            }
            pump();
        },
        reply(message) {
            const sent = flight.shift();
            if (!sent)
                return;
            const now = performance.now();
            // Local encoding and writes can separate replies in the same batch.
            // A synchronous reply inside send gives us no independent timing.
            const gap = pumping ? 0 : now - lastReplyEnd;
            const elapsed = now - sent.time;
            let probes;
            if ("samples" in sent) {
                // The first chunks can arrive with the probe, inflating its RTT.
                rtt = rtt ? Math.min(rtt, elapsed) : elapsed;
                sent.elapsed = elapsed;
                burst = { start: sent.time, duration: 0, bytes: 0, left: sent.samples };
            }
            else if ("confirm" in sent) {
                // Other images can finish the burst before this reply arrives.
                // Compare the two probes only if the second reply arrived separately.
                const first = sent.confirm.elapsed;
                if (first !== undefined && gap > 12 && late(elapsed) && similar(first, elapsed)) {
                    rtt = Math.min(elapsed, first);
                    limit = INITIAL_CHUNK;
                    delayed = undefined;
                    burst = undefined;
                }
            }
            else if ("followUp" in sent) {
                // A lower idle RTT lets us correct a batched measurement.
                const previous = rtt;
                rtt = elapsed;
                delayed = undefined;
                if (burst && !burst.left && elapsed < previous)
                    measure(burst);
                burst = undefined;
                probes = sent.followUp;
            }
            else {
                if (sent.end === "regular")
                    outstanding--;
                if (sent.end)
                    probes = 0;
                observeChunk(sent, now, gap);
            }
            if (message === "refresh") {
                packet = encoder.refresh(pending);
                pending = undefined;
                offset = 0;
            }
            pump();
            lastReplyEnd = performance.now();
            // On a high-latency connection, a brief pause can cost a new burst
            // several round trips. Keep sampling for a bounded number of replies.
            if (packet || pending || flight.length || elapsed < 80)
                return;
            if (probes === undefined || probes >= MAX_IDLE_PROBES)
                return;
            flight.push({ time: now, followUp: probes + 1 });
            send(new Uint8Array());
        },
    };
}
/** Decode every chunk in arrival order, including empty latency probes. */
export function createStreamDecoder() {
    const decoder = createDecoder();
    let packet;
    let offset = 0;
    let recovering = false;
    function finish(bytes) {
        const image = decoder.decode(bytes);
        if (image)
            recovering = false;
        else if (recovering)
            return;
        else
            recovering = true;
        return image;
    }
    return {
        /** Undefined means wait for more data. Null requests a new reference. */
        decode(chunk) {
            if (!chunk.length)
                return;
            const view = viewOf(chunk);
            const flags = view.getUint32(0);
            const remaining = flags & ~START;
            const first = (flags & START) !== 0;
            const header = first ? 4 : 8;
            const length = chunk.length - header;
            if (length < (first ? 4 : 1) || length > MAX_CHUNK || length > remaining || remaining > MAX_BYTES + HEADER) {
                throw new RangeError("Invalid chunk length");
            }
            if (first) {
                if (remaining <= HEADER)
                    throw new RangeError("Invalid packet length");
                offset = 0;
                packet = undefined;
                if (remaining === length)
                    return finish(chunk.subarray(header));
                packet = new Uint8Array(remaining);
            }
            else if (!packet || remaining !== packet.length - offset || view.getInt32(4) !== word(packet, 0)) {
                packet = undefined;
                if (recovering)
                    return;
                recovering = true;
                return null;
            }
            packet.set(chunk.subarray(header), offset);
            offset += length;
            if (offset < packet.length)
                return;
            const complete = packet;
            packet = undefined;
            return finish(complete);
        },
    };
}
