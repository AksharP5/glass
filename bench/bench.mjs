// Benchmark harness (Node >=22). Usage:
//   node bench/bench.mjs [--dist <path-to-dist/index.js>] [--rounds N] [--only name1,name2]
// Methodology: JIT warmup rounds, then N measured rounds; per-frame hrtime around
// encode() and decode() separately; reports median + p95 across runs, wire bytes,
// and verify-once correctness (byte-identical roundtrip). Same harness runs against
// baseline and improved dist for A/B (use --dist).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const distPath = opt("--dist", fileURLToPath(new URL("../dist/index.js", import.meta.url)));
const rounds = Number(opt("--rounds", 9));
const only = opt("--only", null)?.split(",").filter(Boolean);

const glass = await import(pathToFileURL(distPath).href);
const { createEncoder, createDecoder, createStreamSender, createStreamDecoder } = glass;

const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const framesOf = (name) => corpus[name].map((f) => new Uint8Array(Buffer.from(f, "base64")));

function stats(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const med = s[Math.floor(s.length / 2)];
  const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
  return { median: med, p95, min: s[0] };
}
const fmt = (x) => x.toFixed(3);

function runPacket(frames) {
  const enc = createEncoder(), dec = createDecoder();
  let wire = 0;
  const encT = [], decT = [];
  for (const f of frames) {
    let t = process.hrtime.bigint();
    const pkt = enc.encode(f);
    encT.push(Number(process.hrtime.bigint() - t) / 1e6);
    wire += pkt.length;
    t = process.hrtime.bigint();
    const out = dec.decode(pkt);
    decT.push(Number(process.hrtime.bigint() - t) / 1e6);
    if (!out || out.length !== f.length) throw new Error("length mismatch");
  }
  return { wire, encT, decT };
}

function runStream(frames) {
  // Synchronous loopback: every chunk decoded + replied inline (as in tests).
  const dec = createStreamDecoder();
  let wire = 0, checked = 0, framesOut = 0;
  const sender = createStreamSender((chunk) => {
    wire += chunk.length;
    const frame = dec.decode(chunk);
    sender.reply(frame === null ? "refresh" : "ack");
    if (frame) framesOut++;
  });
  const t0 = process.hrtime.bigint();
  for (const f of frames) sender.push(f);
  const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return { wire, framesOut, totalMs };
}

function verify(name, frames) {
  const enc = createEncoder(), dec = createDecoder();
  for (const f of frames) {
    const out = dec.decode(enc.encode(f));
    if (!out || out.length !== f.length || !out.every((b, i) => b === f[i])) throw new Error(`CORRUPT ${name}`);
  }
}

const results = {};
for (const name of Object.keys(corpus)) {
  if (only && !only.includes(name)) continue;
  const frames = framesOf(name);
  verify(name, frames);
  const raw = frames.reduce((a, f) => a + f.length, 0);

  // warmup
  for (let i = 0; i < 3; i++) runPacket(frames);
  const encRounds = [], decRounds = [], wires = [];
  const perEnc = [], perDec = [];
  for (let r = 0; r < rounds; r++) {
    const { wire, encT, decT } = runPacket(frames);
    wires.push(wire);
    encRounds.push(encT.reduce((a, b) => a + b, 0));
    decRounds.push(decT.reduce((a, b) => a + b, 0));
    perEnc.push(...encT); perDec.push(...decT);
  }
  runStream(frames); runStream(frames);
  const streamRounds = [], streamWires = [];
  for (let r = 0; r < rounds; r++) { const s = runStream(frames); streamRounds.push(s.totalMs); streamWires.push(s.wire); }

  const e = stats(encRounds), d = stats(decRounds), st = stats(streamRounds);
  const pe = stats(perEnc), pd = stats(perDec);
  results[name] = {
    frames: frames.length, avgFrameKB: Math.round(raw / frames.length / 1024),
    wirePacketMedian: Math.round(stats(wires).median), wireStreamMedian: Math.round(stats(streamWires).median),
    ratioPacket: +(stats(wires).median / raw).toFixed(4),
    encodeMsMedianPerSeq: +e.median.toFixed(3), encodeMsPerFrameMedian: +pe.median.toFixed(3), encodeMsPerFrameP95: +pe.p95.toFixed(3),
    decodeMsMedianPerSeq: +d.median.toFixed(3), decodeMsPerFrameMedian: +pd.median.toFixed(3), decodeMsPerFrameP95: +pd.p95.toFixed(3),
    streamMsMedianPerSeq: +st.median.toFixed(3),
    encodeMBs: +(raw / 1e6 / (e.median / 1e3)).toFixed(1),
    decodeMBs: +(raw / 1e6 / (d.median / 1e3)).toFixed(1),
  };
  console.log(`${name.padEnd(12)} avg=${String(results[name].avgFrameKB).padStart(4)}KB wire=${(results[name].ratioPacket * 100).toFixed(1).padStart(5)}% enc/frame=${fmt(pe.median)}ms(p95 ${fmt(pe.p95)}) dec/frame=${fmt(pd.median)}ms(p95 ${fmt(pd.p95)}) stream/seq=${fmt(st.median)}ms`);
}

// ---- scroll padding micro-bench (separate entry point) ----
let scrollMod = null;
try { scrollMod = await import(pathToFileURL(join(dirname(distPath), "scroll.js")).href); } catch { console.log("(scroll module not found next to dist, skipped)"); }
if (scrollMod && typeof scrollMod.createScrollPadding === "function") {
  const { createScrollPadding } = scrollMod;
  const W = 1100, H = 720;
  const data = new Uint8ClampedArray(W * H * 4);
  const seq = [];
  for (let s = 0; s < 30; s++) {
    for (let y = 40; y < H; y++) data.fill((y + s * 7) % 256, 4 * y * W, 4 * y * W + W * 4);
    seq.push(data.slice());
  }
  const t0 = process.hrtime.bigint();
  const pad = createScrollPadding();
  let last = 0;
  for (const d of seq) last = pad({ data: d, width: W, height: H });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  results.__scroll = { msPerFrame30: +ms.toFixed(3), lastPad: last };
  console.log(`scroll-padding  1100x720 x30 frames total=${ms.toFixed(2)}ms (${(ms / 30).toFixed(3)}ms/frame)`);
} else if (scrollMod) {
  console.log("(no createScrollPadding export next to dist, scroll bench skipped)");
}

console.log("\n===JSON===");
console.log(JSON.stringify({ dist: distPath, rounds, results }, null, 1));
