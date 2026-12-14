// Each ordered message begins with a sequence number and the reconstructed
// byte count. The high bit of the count marks a patch against sequence - 1.
const HEADER = 8;
const PATCH = 0x80000000;
const MAX_BYTES = 8 * 1024 * 1024;
const MIN_RUN = 16;

function checkSize(size: number) {
  if (size === 0 || size > MAX_BYTES) throw new RangeError("Invalid frame size");
}

function word(data: Uint8Array, i: number) {
  return (data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3];
}

function hash(value: number) {
  return Math.imul(value, 0x9e3779b1) >>> 16;
}

function shifted(data: Uint8Array, i: number, shift: number) {
  return (((data[i] << 8) | data[i + 1]) >>> (8 - shift)) & 255;
}

function patch(base: Uint8Array, frame: Uint8Array, table: Int32Array) {
  // A small edit in a variable-length code can move every following bit.
  // Index all eight alignments at sparse anchors, then verify every match.
  table.fill(-1);
  for (let i = 0; i + 5 <= base.length; i += 32) {
    let bits = word(base, i);
    for (let shift = 0; shift < 8; shift++) {
      table[hash(bits)] = i * 8 + shift;
      bits = (bits << 1) | ((base[i + 4] >>> (7 - shift)) & 1);
    }
  }

  // Unrelated frames rarely share even two of these windows. Avoid a
  // full scan and a temporary output buffer during sustained motion.
  let hits = 0;
  for (let sample = 0; sample < 12 && hits < 2; sample++) {
    const at = Math.floor(((sample + 0.5) * (frame.length - 64)) / 12);
    for (let j = at; j < at + 48; j++) {
      const offset = table[hash(word(frame, j))];
      if (offset < 0) continue;
      const i = offset >>> 3;
      const shift = offset & 7;
      if (frame[j] === shifted(base, i, shift) && frame[j + 1] === shifted(base, i + 1, shift)) {
        hits++;
        break;
      }
    }
  }
  if (hits < 2) return;

  const budget = Math.floor(frame.length * 0.9);
  const out = new Uint8Array(HEADER + budget);
  const view = new DataView(out.buffer);
  let pos = HEADER;
  let start = 0;

  // Negative lengths introduce raw bytes. Positive lengths copy from a bit offset.
  function literal(end: number) {
    if (end === start) return;
    view.setInt32(pos, start - end);
    out.set(frame.subarray(start, end), pos + 4);
    pos += 4 + end - start;
  }

  for (let j = 0; j + MIN_RUN <= frame.length;) {
    const offset = table[hash(word(frame, j))];
    if (offset < 0) {
      j++;
      continue;
    }
    const shift = offset & 7;
    let i = offset >>> 3;
    const limit = Math.min(frame.length - j, base.length - i - (shift ? 1 : 0));
    let length = 0;
    while (length < limit && frame[j + length] === shifted(base, i + length, shift)) length++;
    if (length < MIN_RUN) {
      j++;
      continue;
    }

    const end = j + length;
    while (j > start && i > 0 && frame[j - 1] === shifted(base, i - 1, shift)) {
      j--;
      i--;
    }
    if (pos + 12 + j - start > out.length) return;
    literal(j);
    view.setInt32(pos, end - j);
    view.setUint32(pos + 4, i * 8 + shift);
    pos += 8;
    j = start = end;
  }

  if (pos + 4 + frame.length - start > out.length) return;
  literal(frame.length);
  return out.slice(0, pos);
}

/** One encoder per ordered stream. Only encode frames selected for transmission. */
export function createEncoder() {
  const table = new Int32Array(65536);
  let previous: Uint8Array | undefined;
  let sequence = 0;

  function packet(frame: Uint8Array, delta?: Uint8Array<ArrayBuffer>) {
    const bytes = delta ?? new Uint8Array(HEADER + frame.length);
    const view = new DataView(bytes.buffer);
    sequence = (sequence + 1) >>> 0;
    view.setUint32(0, sequence);
    view.setUint32(4, frame.length | (delta ? PATCH : 0));
    if (!delta) bytes.set(frame, HEADER);
    return bytes;
  }

  return {
    encode(frame: Uint8Array) {
      checkSize(frame.length);
      const delta = previous && frame.length >= 512 ? patch(previous, frame, table) : undefined;
      previous = new Uint8Array(frame);
      return packet(frame, delta);
    },
    /** Send this reply when a decoder loses its reference, even if capture is idle. */
    refresh(frame?: Uint8Array) {
      if (frame) {
        checkSize(frame.length);
        previous = new Uint8Array(frame);
      }
      if (!previous) throw new Error("No frame to refresh");
      return packet(previous);
    },
  };
}

function apply(view: DataView, base: Uint8Array, size: number) {
  const frame = new Uint8Array(size);
  let written = 0;
  for (let pos = HEADER; pos < view.byteLength;) {
    const run = view.getInt32(pos);
    pos += 4;
    if (!run || written + Math.abs(run) > size) throw new RangeError("Invalid run length");
    if (run < 0) {
      if (pos - run > view.byteLength) throw new RangeError("Truncated literal");
      frame.set(new Uint8Array(view.buffer, view.byteOffset + pos, -run), written);
      pos -= run;
      written -= run;
      continue;
    }
    const offset = view.getUint32(pos);
    pos += 4;
    if (offset + run * 8 > base.length * 8) throw new RangeError("Invalid reference");
    const shift = offset & 7;
    const from = offset >>> 3;
    if (shift === 0) {
      frame.set(base.subarray(from, from + run), written);
    } else {
      for (let k = 0; k < run; k++) frame[written + k] = shifted(base, from + k, shift);
    }
    written += run;
  }
  if (written !== size) throw new RangeError("Incomplete frame");
  return frame;
}

/** Reconstruct every message in order before dropping frames for display. */
export function createDecoder() {
  let previous: Uint8Array | undefined;
  let sequence = 0;
  return {
    /** A null result requires a refresh. Malformed messages throw RangeError. */
    decode(bytes: Uint8Array) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const next = view.getUint32(0);
      const flags = view.getUint32(4);
      const size = flags & ~PATCH;
      checkSize(size);
      if (flags & PATCH) {
        if (bytes.length >= HEADER + size) throw new RangeError("Oversized patch");
        if (!previous || next !== (sequence + 1) >>> 0) {
          previous = undefined;
          return null;
        }
        previous = apply(view, previous, size);
      } else {
        if (bytes.length !== HEADER + size) throw new RangeError("Invalid full frame");
        previous = new Uint8Array(bytes.subarray(HEADER));
      }
      sequence = next;
      return new Uint8Array(previous);
    },
  };
}

/** A one-frame send window for hosts without their own backpressure. */
export function createSender(send: (packet: Uint8Array<ArrayBuffer>) => void) {
  const encoder = createEncoder();
  let waiting = false;
  let pending: Uint8Array | undefined;

  return {
    push(frame: Uint8Array) {
      if (waiting) {
        checkSize(frame.length);
        pending = new Uint8Array(frame);
        return;
      }
      const packet = encoder.encode(frame);
      waiting = true;
      send(packet);
    },
    /** Reply exactly once per packet, over the same ordered connection. */
    reply(message: "ack" | "refresh") {
      if (!waiting) return;
      const next = pending;
      pending = undefined;
      if (message === "refresh") send(encoder.refresh(next));
      else if (next) send(encoder.encode(next));
      else waiting = false;
    },
  };
}
