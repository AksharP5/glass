// In-page (Chrome V8) paired A/B of baseline vs worktree dist.
// Usage: node bench/browser-bench.mjs [scenario ...]
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { chromium } from "playwright-core";
const BASE = new URL("./variants/baseline-head.js", import.meta.url);
try {
  mkdirSync(new URL("./variants", import.meta.url), { recursive: true });
  writeFileSync(BASE, execSync("git show fdaf0c891a5ea3e245a081026e6d57fcc35cdd72:dist/index.js", { encoding: "utf8", maxBuffer: 1 << 24 }));
} catch (e) { if (!existsSync(BASE)) throw e; }

const exe = process.env.CHROMIUM || undefined; // playwright default when unset
const names = process.argv.slice(2);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const scenarios = names.length ? names : Object.keys(corpus);
const srcBase = readFileSync(new URL("./variants/baseline-head.js", import.meta.url), "utf8");
const srcMine = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
const framesB64 = {}; for (const n of scenarios) framesB64[n] = corpus[n];

const browser = await chromium.launch({ executablePath: exe, args: ["--mute-audio"] });
const page = await browser.newPage();
await page.goto("about:blank");
const results = await page.evaluate(async ([srcB, srcM, framesB64]) => {
  const load = async (src) => import(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
  const B = await load(srcB), M = await load(srcM);
  const dec64 = (s) => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const run = (G, frames) => {
    const enc = G.createEncoder(), dec = G.createDecoder();
    let te = 0, td = 0, wire = 0;
    for (const f of frames) {
      let t = performance.now(); const p = enc.encode(f); te += performance.now() - t; wire += p.length;
      t = performance.now(); dec.decode(p); td += performance.now() - t;
    }
    return { te, td, wire };
  };
  const out = {};
  for (const [name, list] of Object.entries(framesB64)) {
    const frames = list.map(dec64);
    // verify
    for (const G of [B, M]) { const e = G.createEncoder(), d = G.createDecoder(); for (const f of frames) { const o = d.decode(e.encode(f)); if (!o || o.length !== f.length || !o.every((v, i) => v === f[i])) throw new Error("CORRUPT " + name); } }
    for (let w = 0; w < 3; w++) { run(B, frames); run(M, frames); }
    const pb = [], pm = [];
    let wireB = 0, wireM = 0;
    for (let r = 0; r < 11; r++) {
      const a = run(B, frames); pb.push(a); wireB = a.wire;
      const b = run(M, frames); pm.push(b); wireM = b.wire;
    }
    out[name] = {
      baseEnc: +med(pb.map((x) => x.te)).toFixed(2), mineEnc: +med(pm.map((x) => x.te)).toFixed(2),
      baseDec: +med(pb.map((x) => x.td)).toFixed(2), mineDec: +med(pm.map((x) => x.td)).toFixed(2),
      wireBase: wireB, wireMine: wireM,
    };
  }
  return out;
}, [srcBase, srcMine, framesB64]);

console.log("Chrome/V8 paired A/B (median seq totals ms, 11 rounds):");
console.log("scenario      baseEnc mineEnc ratio   baseDec mineDec ratio   wireBase wireMine Δwire");
for (const [name, r] of Object.entries(results)) {
  console.log(`${name.padEnd(12)} ${String(r.baseEnc).padStart(7)} ${String(r.mineEnc).padStart(7)} ${(r.mineEnc / r.baseEnc).toFixed(2)}    ${String(r.baseDec).padStart(7)} ${String(r.mineDec).padStart(7)} ${(r.mineDec / r.baseDec).toFixed(2)}   ${r.wireBase} ${r.wireMine} ${r.wireMine - r.wireBase >= 0 ? "+" : ""}${r.wireMine - r.wireBase}`);
}
await browser.close();
