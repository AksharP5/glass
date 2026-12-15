// Primitive microbenchmarks (Node/V8). Each op: warmup + 9 rounds, median ns/op.
// Run: node bench/micro.mjs [label]
import { readFileSync } from "node:fs";
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const frame = new Uint8Array(Buffer.from(corpus.typing[1], "base64"));
const base = frame.slice(); const target = frame.slice();
const N = 1 << 20; // iterations over cyclic positions

function bench(name, fn, iters = N) {
  let sink = 0;
  for (let w = 0; w < 3; w++) sink += fn(20000);
  const rounds = [];
  for (let r = 0; r < 9; r++) {
    const t = process.hrtime.bigint();
    sink += fn(iters);
    rounds.push(Number(process.hrtime.bigint() - t) / iters); // ns per iter unit
  }
  rounds.sort((a, b) => a - b);
  console.log(`${name.padEnd(46)} median ${(rounds[4]).toFixed(2)} ns/unit  min ${rounds[0].toFixed(2)}`);
  return sink;
}
const mask = frame.length - 8;

// 1. DataView getInt32 loop (current patch()) vs manual word read vs word() helper (current remap)
{
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  bench("DataView.getInt32", (n) => { let s = 0; for (let i = 0; i < n; i++) s += dv.getInt32((i * 7919) % mask); return s; });
  bench("manual word (d[i]<<24|..)", (n) => { let s = 0; const d = frame; for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; s += (d[j] << 24) | (d[j + 1] << 16) | (d[j + 2] << 8) | d[j + 3]; } return s; });
  const word = (data, i) => (data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3];
  bench("word() helper call", (n) => { let s = 0; for (let i = 0; i < n; i++) s += word(frame, (i * 7919) % mask); return s; });
}
// 2. shiftedWord via DataView (current) vs manual inline
{
  const dv = new DataView(base.buffer);
  bench("shiftedWord DataView s=3", (n) => {
    let s = 0;
    for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; const bits = dv.getInt32(j); s += (bits << 3) | (dv.getUint8(j + 4) >>> 5); }
    return s;
  });
  bench("shiftedWord manual s=3", (n) => {
    let s = 0; const d = base;
    for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; s += (((d[j] << 24) | (d[j + 1] << 16) | (d[j + 2] << 8) | d[j + 3]) << 3) | (d[j + 4] >>> 5); }
    return s;
  });
  bench("shiftedWord manual s=0 (word only)", (n) => {
    let s = 0; const d = base;
    for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; s += (d[j] << 24) | (d[j + 1] << 16) | (d[j + 2] << 8) | d[j + 3]; }
    return s;
  });
}
// 3. apply() shifted copy: DataView setInt32(shiftedWord) vs manual byte stores
{
  const src = new DataView(base.buffer); const out = new Uint8Array(1 << 20); const odv = new DataView(out.buffer);
  bench("apply-shift: DV get+getUint8+setInt32/4B", (n) => {
    let s = 0;
    for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; const w = (src.getInt32(j) << 3) | (src.getUint8(j + 4) >>> 5); odv.setInt32(j & 0xfffff, w); s += out[j & 255]; }
    return s;
  });
  bench("apply-shift: manual word->bytes/4B", (n) => {
    let s = 0; const d = base;
    for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; const w = (((d[j] << 24) | (d[j + 1] << 16) | (d[j + 2] << 8) | d[j + 3]) << 3) | (d[j + 4] >>> 5); const o = j & 0xfffff; out[o] = w >>> 24; out[o + 1] = w >>> 16; out[o + 2] = w >>> 8; out[o + 3] = w; s += out[o]; }
    return s;
  });
}
// 4. hash+lookup (patch main scan inner): DataView+imul vs manual+imul
{
  const table = new Int32Array(65536).fill(7); const dv = new DataView(target.buffer);
  bench("scan-iter: DV.getInt32+imul+table[]", (n) => { let s = 0; for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; s += table[Math.imul(dv.getInt32(j), 0x9e3779b1) >>> 16]; } return s; });
  bench("scan-iter: manual word+imul+table[]", (n) => { let s = 0; const d = target; for (let i = 0; i < n; i++) { const j = (i * 7919) % mask; s += table[Math.imul((d[j] << 24) | (d[j + 1] << 16) | (d[j + 2] << 8) | d[j + 3], 0x9e3779b1) >>> 16]; } return s; });
}
// 5. allocations: zero-fill cost + slice, table fill
{
  bench("new Uint8Array(270KB) alloc", (n) => { let s = 0; for (let i = 0; i < n; i++) { const a = new Uint8Array(270_000); s += a.length; } return s; }, 20000);
  bench("new Uint8Array(290KB)+set memcpy", (n) => { let s = 0; for (let i = 0; i < n; i++) { const a = new Uint8Array(290_000); a.set(frame.subarray(0, 290_000)); s += a[7]; } return s; }, 20000);
  const t32 = new Int32Array(65536);
  bench("Int32Array(65536).fill(-1)", (n) => { let s = 0; for (let i = 0; i < n; i++) { t32.fill(-1); s += t32[3]; } return s; }, 20000);
  bench("new Int32Array(65536) zero", (n) => { let s = 0; for (let i = 0; i < n; i++) { const a = new Int32Array(65536); s += a[3]; } return s; }, 20000);
}
// 6. indexOf(255) scan cost per FF (transformScan)
{
  bench("indexOf(255) hops over 300KB frame", (n) => { let s = 0; for (let i = 0; i < n; i++) { let j = -1; let c = 0; const lim = frame.length; let from = 0; while (c < 40) { j = frame.indexOf(255, from); if (j < 0 || j >= lim) break; from = j + 1; c++; } s += c; } return s; }, 20000);
}
