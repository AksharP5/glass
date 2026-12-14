import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createStreamDecoder, createStreamSender } from "@aksharp5/glass";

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
  // A shorter capture must not carry over the end of the previous one.
  const cropped = image.subarray(8, 160 * 1024);
  const latest = cropped.slice();
  sender.push(cropped);
  image.fill(0);
  assert.ok(messages.length <= 5);
  const received = drain();
  assert.deepEqual(received.map((frame) => frame.length), [original.length, latest.length]);
  assert.deepEqual(received, [original, latest]);
});

test("a failed send cannot turn the caller's next capture into scratch space", () => {
  let writes = 0;
  const sender = createStreamSender((chunk) => {
    if (!chunk.length) return;
    if (++writes === 1) throw new Error("send failed");
    if (writes === 2) sender.push(Uint8Array.of(9));
  });
  assert.throws(() => sender.push(new Uint8Array(100_000)), /send failed/);
  const storage = new Uint8Array(100_001).fill(7);
  sender.push(storage.subarray(1));
  assert.ok(storage.every(byte => byte === 7));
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

test("an idle reply cannot commit the last chunk of an obsolete image early", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { sender, decoder, messages, drain } = connection();
  sender.push(Uint8Array.of(0));
  decoder.decode(messages.shift());
  now += 150;
  sender.reply("ack");

  // Five chunks. The idle probe returns before the next capture is ready.
  sender.push(new Uint8Array(160 * 1024 - 8));
  assert.equal(messages.length, 5);
  assert.equal(decoder.decode(messages.shift()), undefined);
  now += 100;
  sender.reply("ack");
  const latest = Uint8Array.of(7);
  sender.push(latest);
  const frames = drain();
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], latest);
});

test("a slow link stays active through a short pause, then goes quiet", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { sender, decoder, messages } = connection();
  const image = Uint8Array.of(1, 2, 3);
  sender.push(image);
  assert.deepEqual(decoder.decode(messages.shift()), image);
  now += 150;
  sender.reply("ack");
  assert.equal(messages.shift()?.length, 0);

  image[2] = 5;
  sender.push(image);
  assert.deepEqual(decoder.decode(messages.shift()), image);
  sender.reply("ack");

  for (let i = 0; i < 16; i++) {
    now += 150;
    sender.reply("ack");
    assert.equal(messages.shift()?.length, 0);
  }
  now += 150;
  sender.reply("ack");
  assert.equal(messages.length, 0);

  sender.push(image);
  assert.deepEqual(decoder.decode(messages.shift()), image);
  now += 5;
  sender.reply("ack");
  assert.equal(messages.length, 0);
});

// Only latency changes. Keep the link at 10 MB/s and deliver replies
// in order, including messages sent from inside the reply callback.
function longerRoute(t, initialSize = 100_000) {
  let now = 0;
  let arrival = 0;
  let rtt = 2;
  t.mock.method(performance, "now", () => now);
  const queue = [];
  const frames = [];
  const decoder = createStreamDecoder();
  const sender = createStreamSender((chunk) => {
    arrival = Math.max(now + rtt, arrival) + chunk.length / 10_000;
    queue.push({ chunk, arrival });
  });
  function advance(ms) {
    const end = now + ms;
    while (queue.length && queue[0].arrival <= end) {
      const entry = queue.shift();
      now = entry.arrival;
      const frame = decoder.decode(entry.chunk);
      if (frame) frames.push(frame);
      sender.reply("ack");
    }
    now = end;
  }
  sender.push(new Uint8Array(initialSize));
  advance(50);
  assert.equal(frames.shift().length, initialSize);
  rtt = 170;
  return { sender, advance, frames };
}

test("a long transfer recovers from a longer round trip without an idle probe", (t) => {
  const { sender, advance, frames } = longerRoute(t);
  const image = new Uint8Array(1_000_000).fill(1);
  sender.push(image);
  advance(1700);
  assert.deepEqual(frames.map((frame) => frame.length), [image.length]);
  assert.deepEqual(frames[0], image);
});

test("a late probe leaves old captures replaceable without stalling the next burst", (t) => {
  const { sender, advance, frames } = longerRoute(t);
  for (const value of [1, 3, 7]) {
    sender.push(new Uint8Array(48_000).fill(value));
    advance(50);
  }
  advance(80);
  sender.push(new Uint8Array(48_000).fill(15));
  advance(360);
  assert.deepEqual(frames.map((frame) => frame[0]), [1, 7, 15]);
});

test("a second edit cannot erase a pending round-trip measurement", (t) => {
  const { sender, advance, frames } = longerRoute(t, 10_000);
  const image = randomBytes(20_480);
  sender.push(image);
  advance(10);
  image.fill(0, 0, 6144);
  sender.push(image);
  advance(40);
  sender.push(new Uint8Array(48_000).fill(1));
  advance(171); // The confirmation returns after one round trip.
  const last = new Uint8Array(300_000).fill(7);
  sender.push(last);
  advance(450);
  assert.equal(frames.at(-1).length, last.length);
  assert.deepEqual(frames.at(-1), last);
});

test("an idle probe and a compact edit cannot hide an overdue burst", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { sender, messages, decoder, drain } = connection();
  const image = new Uint8Array(randomBytes(64 * 1024));
  sender.push(image);
  now = 100;
  for (const chunk of messages.splice(0)) {
    decoder.decode(chunk);
    sender.reply("ack");
  }
  image.fill(1, 0, 8192);
  sender.push(image);
  now += 240;
  sender.push(new Uint8Array(48_000));
  sender.push(Uint8Array.of(7));
  assert.deepEqual(drain().map((frame) => frame.length), [image.length, 1]);
});

test("local write time does not turn a batch of replies into a faster connection", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const nested of [false, true]) {
    now = 0;
    let replies = 0;
    const messages = [];
    const sender = createStreamSender((chunk) => {
      messages.push(chunk);
      now += 0.5;
      if (nested && replies) reply();
    });
    function reply() {
      replies--;
      sender.reply("ack");
    }
    function batch(delay) {
      now += delay;
      replies = messages.length;
      messages.length = 0;
      while (replies) reply();
      return messages.reduce((total, chunk) => total + chunk.length, 0);
    }

    sender.push(new Uint8Array(1_000_000));
    // Acknowledge the initial probe separately from its payload.
    messages.shift();
    now = 5;
    sender.reply("ack");
    batch(25);
    const first = batch(105);
    batch(105);
    const next = batch(105);
    assert.ok(next > 0 && next < first);
  }
});

test("a batched first reply doesn't let stale frames fill a slow link", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { sender, decoder, messages, drain } = connection();

  // The first probe arrives with the entire image. An unloaded probe
  // then shows that only 60 ms of that delay came from the round trip.
  sender.push(new Uint8Array(108_000));
  now += 350;
  for (const chunk of messages.splice(0)) {
    decoder.decode(chunk);
    sender.reply("ack");
  }
  now += 60;
  assert.equal(messages.shift().length, 0);
  sender.reply("ack");

  sender.push(new Uint8Array(109_000).fill(1));
  sender.push(new Uint8Array(110_000).fill(2));
  sender.push(Uint8Array.of(3));
  assert.deepEqual(drain().map((frame) => frame[0]), [3]);
});

test("a small image arriving with its probe cannot commit the next large transfer", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { sender, messages, decoder, drain } = connection();
  sender.push(new Uint8Array(8192));
  now = 100;
  for (const chunk of messages.splice(0)) {
    decoder.decode(chunk);
    sender.reply("ack");
  }
  sender.push(new Uint8Array(128 * 1024).fill(1));
  sender.push(Uint8Array.of(2));
  assert.deepEqual(drain().map((frame) => frame[0]), [2]);
});

test("a late fourth chunk doesn't slow down the next transfer", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { sender, decoder, messages } = connection();
  function acknowledge(at) {
    now = at;
    decoder.decode(messages.shift());
    sender.reply("ack");
  }
  sender.push(Uint8Array.of(0));
  acknowledge(100);
  now = 110;
  sender.push(new Uint8Array(100 * 1024));
  // The idle probe and the new probe leave room for three chunks.
  // The fourth waits for the first reply before it leaves the sender.
  for (const at of [200, 210, 213, 216, 219, 301]) acknowledge(at);
  sender.push(new Uint8Array(256 * 1024).fill(1));
  // A fast link can deliver the next image without another round trip.
  assert.equal(messages.map(decoder.decode).at(-1)?.length, 256 * 1024);
});

test("an unsent refresh uses the newest capture even if it is larger", () => {
  const { sender, messages, drain } = connection();
  const image = new Uint8Array(randomBytes(4096));
  sender.push(image);
  drain();
  image[0] ^= 1;
  sender.push(image);
  for (const value of [1, 2, 3]) sender.push(Uint8Array.of(value));
  sender.push(new Uint8Array(380_000));
  const fresh = createStreamDecoder();
  assert.equal(fresh.decode(messages.shift()), null);
  sender.reply("refresh");
  sender.push(new Uint8Array(410_000));
  assert.deepEqual(drain().map((frame) => frame.length), [1, 1, 1, 410_000]);
});

test("synchronous replies send a waiting image before idle probes", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const decoder = createStreamDecoder();
  const seen = [];
  const sender = createStreamSender((chunk) => {
    const frame = decoder.decode(chunk);
    seen.push(frame?.[0]);
    if (frame?.[0] === 1) {
      sender.push(Uint8Array.of(2));
      now += 100;
    }
    sender.reply("ack");
  });
  sender.push(Uint8Array.of(1));
  assert.deepEqual(seen, [1, 2]);
});
