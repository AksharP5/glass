import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createDecoder, createEncoder, createSender } from "@aksharp5/glass";

function frame(seed, outputLength = 8192) {
  return new Uint8Array(createHash("shake256", { outputLength }).update(seed).digest());
}

test("reuses unchanged bits even when an edit shifts every byte", () => {
  const source = frame("initial");
  const bits = Array.from(source, (byte) => byte.toString(2).padStart(8, "0")).join("");
  for (let shift = 0; shift < 8; shift++) {
    const encoder = createEncoder();
    const decoder = createDecoder();
    decoder.decode(encoder.encode(source));
    const shifted = bits.slice(shift).match(/.{8}/g);
    const image = Uint8Array.from(shifted, (byte) => parseInt(byte, 2));
    const packet = encoder.encode(image);
    assert.ok(packet.length < image.length / 4);
    assert.deepEqual(decoder.decode(packet), image);
  }
});

test("unrelated images pass through with bounded overhead and become references", () => {
  const encoder = createEncoder();
  const decoder = createDecoder();
  decoder.decode(encoder.encode(frame("one")));
  const next = frame("two");
  const packet = encoder.encode(next);
  assert.ok(packet.length <= next.length + 8);
  assert.deepEqual(createDecoder().decode(packet), next);
  assert.deepEqual(decoder.decode(packet), next);
  const cropped = next.subarray(23, 6500);
  const update = encoder.encode(cropped);
  assert.ok(update.length < cropped.length);
  assert.deepEqual(decoder.decode(update), cropped);
});

test("a dropped packet or new viewer can recover while capture is idle", () => {
  const encoder = createEncoder();
  const decoder = createDecoder();
  const image = frame("page");
  decoder.decode(encoder.encode(image));
  image[200] ^= 1;
  encoder.encode(image);
  image[201] ^= 1;
  const update = encoder.encode(image);
  assert.equal(decoder.decode(update), null);
  const joined = createDecoder();
  assert.equal(joined.decode(update), null);
  const full = encoder.refresh();
  assert.deepEqual(joined.decode(full), image);
  assert.deepEqual(decoder.decode(full), image);
  image[202] ^= 1;
  assert.deepEqual(decoder.decode(encoder.encode(image)), image);
});

test("reused capture buffers, sliced packets and detached output cannot change the reference", () => {
  const encoder = createEncoder();
  const decoder = createDecoder();
  const original = frame("recycled");
  const scratch = Buffer.from(original);
  const first = encoder.encode(scratch);
  scratch.fill(0);
  const decoded = decoder.decode(first);
  structuredClone(decoded, { transfer: [decoded.buffer] });
  first.fill(0);
  original.fill(1, 300, 345);
  const packet = encoder.encode(original);
  assert.ok(packet.length < original.length);
  const padded = Buffer.concat([Buffer.alloc(5), packet]);
  assert.deepEqual(decoder.decode(padded.subarray(5)), original);
});

test("rejects truncated packets, oversized frames and out-of-bounds references", () => {
  const encoder = createEncoder();
  const decoder = createDecoder();
  const input = frame("bounds");
  const full = encoder.encode(input);
  assert.throws(() => decoder.decode(full.subarray(0, -1)), RangeError);
  assert.throws(() => encoder.encode(new Uint8Array(8 * 1024 * 1024 + 1)), RangeError);
  decoder.decode(full);
  const update = encoder.encode(input);
  assert.throws(() => decoder.decode(update.subarray(0, -1)), RangeError);
  const invalid = update.slice();
  new DataView(invalid.buffer).setUint32(12, input.length * 8);
  assert.throws(() => decoder.decode(invalid), RangeError);
  assert.deepEqual(decoder.decode(update), input);
});

test("a stalled viewer gets only the most recent waiting frame, including on refresh", () => {
  const packets = [];
  const sender = createSender((packet) => packets.push(packet));
  const decoder = createDecoder();
  const image = frame("live");
  sender.push(image);
  for (let i = 1; i <= 20; i++) {
    image[i] = i;
    sender.push(image);
  }
  const latest = image.slice();
  image.fill(0);
  assert.equal(packets.length, 1);
  assert.deepEqual(decoder.decode(packets[0]), frame("live"));
  sender.reply("ack");
  assert.deepEqual(decoder.decode(packets[1]), latest);
  latest[70] ^= 1;
  sender.push(latest);
  sender.reply("refresh");
  assert.deepEqual(createDecoder().decode(packets[2]), latest);
  sender.reply("ack");
  assert.equal(packets.length, 3);
});

test("reuses shifted JPEG data across escapes and preserves marker bytes", () => {
  // A single bit changes the locations of hundreds of FF 00 pairs.
  const data = frame("escaped");
  for (let i = 0; i < data.length; i += 21) data[i] = 255;
  function jpeg(bytes) {
    const escaped = Array.from(bytes).flatMap((byte) => byte === 255 ? [255, 0] : [byte]);
    return Uint8Array.of(255, 216, 255, 218, ...escaped, 255, 217);
  }
  const encoder = createEncoder();
  const decoder = createDecoder();
  decoder.decode(encoder.encode(jpeg(data)));
  const shifted = jpeg(data.map((byte, i) => (byte << 1) | (data[i + 1] >>> 7)));
  const packet = encoder.encode(shifted);
  assert.ok(packet.length < shifted.length / 8);
  const output = decoder.decode(packet);
  assert.deepEqual(output, shifted);
  output.fill(0);

  const restart = shifted.slice();
  restart.set([255, 208], 500);
  assert.deepEqual(decoder.decode(encoder.encode(restart)), restart);
  assert.deepEqual(decoder.decode(encoder.encode(shifted)), shifted);
  assert.deepEqual(createDecoder().decode(encoder.refresh()), shifted);
});

test("reuses JPEG data when the encoder changes the luminance Huffman codes", () => {
  // In this 512x512 JPEG, each block has three signed AC coefficients.
  // Swapping the code assignments changes the scan but not the picture.
  const signs = frame("coefficients").subarray(0, 4096);
  function jpeg(swap) {
    const zero = swap ? "01" : "00";
    const one = swap ? "00" : "01";
    let bits = "";
    for (const byte of signs) {
      bits += zero;
      for (let i = 0; i < 3; i++) bits += one + ((byte >> i) & 1);
      bits += zero + "0000";
    }
    const scan = bits.match(/.{8}/g).map((byte) => parseInt(byte, 2));
    const luma = [0, 2, ...new Uint8Array(14), ...(swap ? [1, 0] : [0, 1])];
    const chroma = [1, ...new Uint8Array(16)];
    return Uint8Array.of(
      255, 216,
      255, 219, 0, 67, 0, ...new Uint8Array(64).fill(12),
      255, 192, 0, 17, 8, 2, 0, 2, 0, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0,
      255, 196, 0, 21, 0, ...luma,
      255, 196, 0, 21, 16, ...luma,
      255, 196, 0, 20, 1, ...chroma,
      255, 196, 0, 20, 17, ...chroma,
      255, 218, 0, 12, 3, 1, 0, 2, 17, 3, 17, 0, 63, 0, ...scan, 255, 217,
    );
  }

  const encoder = createEncoder();
  const decoder = createDecoder();
  decoder.decode(encoder.encode(jpeg(false)));
  const next = jpeg(true);
  const update = encoder.encode(next);
  assert.ok(update.length < next.length / 4);
  assert.throws(() => decoder.decode(update.subarray(0, 96)), RangeError);
  assert.deepEqual(decoder.decode(update), next);
});

test("a small edit to a multi-megabyte capture still reuses the surrounding data", () => {
  const encoder = createEncoder();
  const decoder = createDecoder();
  const image = frame("moving reference", 3 * 1024 * 1024);
  decoder.decode(encoder.encode(image));
  image[80] ^= 1;
  const update = encoder.encode(image);
  assert.ok(update.length < image.length / 100);
  assert.deepEqual(decoder.decode(update), image);
});
