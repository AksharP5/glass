// Paired interleaved A/B: baseline (git HEAD dist) vs worktree dist.
// Usage: node bench/ab.mjs [scenario ...]   (default: all)
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";
if (!existsSync(new URL("./variants/baseline-head.js", import.meta.url))) {
  mkdirSync(new URL("./variants", import.meta.url), { recursive: true });
  writeFileSync(new URL("./variants/baseline-head.js", import.meta.url),
    execSync("git show HEAD:dist/index.js", { encoding: "utf8", maxBuffer: 1 << 24 }));
}
const names = process.argv.slice(2);
const base = await import(pathToFileURL(new URL("./variants/baseline-head.js", import.meta.url).pathname.replace(/^\//, "")).href);
const mine = await import(pathToFileURL(new URL("../dist/index.js", import.meta.url).pathname.replace(/^\//, "")).href);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

function seqRun(G, frames) {
  const enc = G.createEncoder(), dec = G.createDecoder();
  let t = process.hrtime.bigint();
  for (const f of frames) dec.decode(enc.encode(f));
  return Number(process.hrtime.bigint() - t) / 1e6;
}
function seqRunSplit(G, frames) {
  const enc = G.createEncoder(), dec = G.createDecoder();
  let te = 0, td = 0;
  for (const f of frames) {
    let t = process.hrtime.bigint(); const p = enc.encode(f); te += Number(process.hrtime.bigint() - t) / 1e6;
    t = process.hrtime.bigint(); dec.decode(p); td += Number(process.hrtime.bigint() - t) / 1e6;
  }
  return { te, td };
}

console.log("scenario      baseEnc  mineEnc  encRatio  baseDec  mineDec  decRatio  (median of 15 paired rounds, seq totals ms)");
for (const name of names.length ? names : Object.keys(corpus)) {
  const frames = corpus[name].map((f) => new Uint8Array(Buffer.from(f, "base64")));
  for (let i = 0; i < 3; i++) { seqRunSplit(base, frames); seqRunSplit(mine, frames); }
  const pairs = [];
  for (let r = 0; r < 15; r++) {
    const a = seqRunSplit(base, frames), b = seqRunSplit(mine, frames);
    pairs.push([a, b]);
  }
  const be = med(pairs.map((p) => p[0].te)), me = med(pairs.map((p) => p[1].te));
  const bd = med(pairs.map((p) => p[0].td)), md = med(pairs.map((p) => p[1].td));
  const encWin = pairs.filter((p) => p[1].te < p[0].te).length;
  const decWin = pairs.filter((p) => p[1].td < p[0].td).length;
  console.log(`${name.padEnd(12)} ${be.toFixed(2).padStart(8)} ${me.toFixed(2).padStart(8)}  ${(me / be).toFixed(2)}x    ${bd.toFixed(2).padStart(7)} ${md.toFixed(2).padStart(7)}  ${(md / bd).toFixed(2)}x   wins enc ${encWin}/15 dec ${decWin}/15`);
}

// ---- isolated remap frames: prime encoder with frame i-1, time encode of frame i ----
console.log("\nisolated single-frame encode (prev primed, median of 60):");
const cases = [["typing", 1], ["typing", 2], ["typing", 11], ["keystrokes", 10], ["scroll16", 2], ["scroll16", 4], ["animation", 3], ["typing", 5]];
for (const [name, idx] of cases) {
  const frames = corpus[name].map((f) => new Uint8Array(Buffer.from(f, "base64")));
  const row = [];
  for (const G of [base, mine]) {
    const times = [];
    for (let r = 0; r < 60; r++) {
      const enc = G.createEncoder(); enc.encode(frames[idx - 1]);
      const t = process.hrtime.bigint(); enc.encode(frames[idx]); times.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    row.push(med(times));
  }
  console.log(`${name}[${idx}] base=${row[0].toFixed(2)}ms mine=${row[1].toFixed(2)}ms ratio=${(row[1] / row[0]).toFixed(2)}x`);
}
