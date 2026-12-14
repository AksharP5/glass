import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createStreamDecoder, createStreamSender } from "../dist/index.js";

function connection() {
  const messages = [];
  const sender = createStreamSender((message) => messages.push(message));
  const decoder = createStreamDecoder();
  function drain() {
    const frames = [];
    while (messages.length) {
      const frame = decoder.decode(messages.shift());
      sender.reply(frame === null ? "refresh" : "ack");
      if (frame) frames.push(frame);
    }
    return frames;
  }
  return { messages, sender, decoder, drain };
}

test("a smaller replacement can overtake a partial image and become the next reference", () => {
  const { messages, sender, drain } = connection();
  const first = randomBytes(256 * 1024);
  sender.push(first);
  const sent = messages.reduce((sum, message) => sum + message.length, 0);
  assert.ok(sent > 0 && sent < first.length);
  const replacement = new Uint8Array(randomBytes(8192));
  sender.push(replacement);
  assert.deepEqual(drain(), [replacement]);
  replacement[42] ^= 1;
  sender.push(replacement);
  assert.deepEqual(drain(), [replacement]);
});

test("a third image can go out immediately without queueing a large obsolete transfer", () => {
  const { messages, sender, drain } = connection();
  const images = [1, 2, 3].map(value => Uint8Array.of(value));
  sender.push(images[0]);
  sender.push(images[1]);
  sender.push(randomBytes(128 * 1024));
  assert.equal(messages.length, 2);
  sender.push(images[2]);
  assert.equal(messages.length, 3);
  assert.deepEqual(drain(), images);
});

test("small edits can fill the send window even when the original image is large", () => {
  const { messages, sender, drain } = connection();
  const image = new Uint8Array(randomBytes(96 * 1024));
  sender.push(image);
  drain();
  for (let i = 1; i <= 8; i++) {
    image[0] = i;
    sender.push(image);
  }
  assert.equal(messages.length, 5);
  assert.deepEqual(drain().map((frame) => frame[0]), [1, 2, 3, 4, 5, 8]);
});

test("a stalled receiver bounds outstanding work and resumes with the newest capture", () => {
  const { messages, sender, drain } = connection();
  const image = new Uint8Array(randomBytes(192 * 1024));
  const original = image.slice();
  sender.push(image);
  for (let i = 0; i < 50; i++) {
    image[i] ^= 1;
    sender.push(image);
  }
  const latest = image.slice();
  image.fill(0);
  assert.ok(messages.length <= 5);
  assert.deepEqual(drain(), [original, latest]);
});

test("missing chunks trigger recovery even if the source has stopped", () => {
  const { messages, sender, decoder, drain } = connection();
  const image = new Uint8Array(randomBytes(256 * 1024));
  sender.push(image);
  while (!messages[0].length) {
    assert.equal(decoder.decode(messages.shift()), undefined);
    sender.reply("ack");
  }
  assert.equal(decoder.decode(messages.shift()), undefined);
  sender.reply("ack");
  messages.shift();
  sender.reply("ack");
  assert.equal(decoder.decode(messages.shift()), null);
  sender.reply("refresh");
  const frames = drain();
  assert.deepEqual(frames, [image]);
});

test("rejects impossible chunk lengths before allocating the declared packet", () => {
  const { decoder } = connection();
  assert.throws(() => decoder.decode(Uint8Array.of(1, 2)), RangeError);
  const oversized = Uint8Array.of(0x80, 0x80, 0, 9, 0, 0, 0, 1);
  assert.throws(() => decoder.decode(oversized), RangeError);
  const overrun = new Uint8Array(14);
  overrun.set([0x80, 0, 0, 9]);
  assert.throws(() => decoder.decode(overrun), RangeError);
});

test("a missing frame boundary cannot splice equal-sized images together", () => {
  const { messages, sender, decoder } = connection();
  sender.push(new Uint8Array(60_000).fill(1));
  sender.push(new Uint8Array(60_000).fill(2));
  const data = messages.filter((chunk) => chunk.length);
  assert.equal(decoder.decode(data[0]), undefined);
  assert.equal(decoder.decode(data.at(-1)), null);
});

test("slow replies trigger at most two idle probes without delaying a new image", async () => {
  const { sender, decoder, messages } = connection();
  const image = Uint8Array.of(1, 2, 3);
  sender.push(image);
  assert.deepEqual(decoder.decode(messages.shift()), image);
  await setTimeout(100);
  sender.reply("ack");
  assert.equal(messages.shift()?.length, 0);

  image[2] = 5;
  sender.push(image);
  assert.deepEqual(decoder.decode(messages.shift()), image);
  sender.reply("ack");

  for (let i = 0; i < 2; i++) {
    await setTimeout(100);
    sender.reply("ack");
    assert.equal(messages.shift()?.length, 0);
  }
  await setTimeout(100);
  sender.reply("ack");
  assert.equal(messages.length, 0);
});
