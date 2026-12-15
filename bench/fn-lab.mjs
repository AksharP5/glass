// Extract internal functions (transformScan/remap/patch/apply) from a dist
// build into an importable lab module for isolated paired microbenchmarks.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function lab(distPath, outPath) {
  const src = readFileSync(distPath, "utf8");
  const cut = src.indexOf("export function createDecoder");
  if (cut < 0) throw new Error("marker missing in " + distPath);
  const body = src.slice(0, cut) + "\nexport { transformScan, remap, patch, apply };\n";
  writeFileSync(outPath, body);
}
lab(new URL("./variants/baseline-head.js", import.meta.url).pathname.replace(/^\//, ""), new URL("./variants/lab-base.mjs", import.meta.url));
lab(new URL("../dist/index.js", import.meta.url).pathname.replace(/^\//, ""), new URL("./variants/lab-mine.mjs", import.meta.url));

const base = await import(pathToFileURL(new URL("./variants/lab-base.mjs", import.meta.url).pathname.replace(/^\//, "")).href);
const mine = await import(pathToFileURL(new URL("./variants/lab-mine.mjs", import.meta.url).pathname.replace(/^\//, "")).href);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const frames = Object.values(corpus).flat().map((f) => new Uint8Array(Buffer.from(f, "base64")));
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

function paired(name, setup, reps = 15, inner = 30) {
  const times = { base: [], mine: [] };
  for (let r = 0; r < reps; r++) {
    for (const [label, G] of [["base", base], ["mine", mine], ["mine", mine], ["base", base]]) {
      const ctx = setup();
      const fn = ctx[G === base ? "baseFn" : "mineFn"];
      const t = process.hrtime.bigint();
      let sink = 0;
      for (let i = 0; i < inner; i++) sink += fn(ctx.arg) ? 1 : 0;
      times[label].push(Number(process.hrtime.bigint() - t) / 1e6 / inner);
      if (label === "base" && r === 0) ctx.check(fn);
      void sink;
    }
  }
  const b = med(times.base), m = med(times.mine);
  console.log(`${name.padEnd(38)} base=${b.toFixed(3)}ms mine=${m.toFixed(3)}ms ratio=${(m / b).toFixed(2)}x  (per call, median of ${reps} paired rounds)`);
  return { b, m };
}

// transformScan remove over all corpus frames (cycled)
paired("transformScan remove (all frames)", () => {
  let i = 0;
  const next = () => frames[i++ % frames.length];
  return {
    arg: null,
    baseFn: () => base.transformScan(next(), "remove"),
    mineFn: () => mine.transformScan(next(), "remove"),
    check(G) { const a = base.transformScan(frames[3], "remove"), b = mine.transformScan(frames[3], "remove"); if (!a.every((v, j) => v === b[j]) || a.length !== b.length) throw new Error("remove mismatch"); },
  };
}, 15, 20);

// transformScan restore (input = removed scan of a frame)
paired("transformScan restore (all frames)", () => {
  let i = 0;
  const next = () => { const s = base.transformScan(frames[i++ % frames.length], "remove"); return s ?? frames[0]; };
  return {
    arg: null,
    baseFn: () => base.transformScan(next(), "restore"),
    mineFn: () => mine.transformScan(next(), "restore"),
    check() { const s = base.transformScan(frames[3], "remove"); const a = base.transformScan(s, "restore"), b = mine.transformScan(s, "restore"); if (!a.every((v, j) => v === b[j])) throw new Error("restore mismatch"); },
  };
}, 15, 20);

// remap on typing pairs that trigger it
{
  const typing = corpus.typing.map((f) => new Uint8Array(Buffer.from(f, "base64")));
  const scans = typing.map((f) => mine.transformScan(f, "remove"));
  for (const [a, bIdx] of [[0, 1], [1, 2], [10, 11]]) {
    const A = scans[a], B = scans[bIdx];
    const rB = base.remap(A, B), rM = mine.remap(A, B);
    const same = (!rB && !rM) || (rB && rM && rB.scan.every((v, j) => v === rM.scan[j]) && rB.prefix === rM.prefix);
    console.log(`remap typing ${a}->${bIdx}: outputs ${same ? "IDENTICAL" : "DIFFER"} (base ${rB?.scan.length}B mine ${rM?.scan.length}B)`);
    paired(`remap typing ${a}->${bIdx}`, () => ({
      arg: null,
      baseFn: () => base.remap(A, B),
      mineFn: () => mine.remap(A, B),
      check() {},
    }), 15, 30);
  }
}
// patch() paired on representative scan pairs
{
  const tableB = new Int32Array(65536), tableM = new Int32Array(65536);
  const cases = [];
  for (const name of ["typing", "scroll16", "animation"]) {
    const fr = corpus[name].map((f) => new Uint8Array(Buffer.from(f, "base64")));
    const scans = fr.map((f) => mine.transformScan(f, "remove"));
    for (let i = 1; i < Math.min(4, scans.length); i++) if (scans[i - 1] && scans[i]) cases.push([`${name} ${i - 1}->${i}`, scans[i - 1], scans[i]]);
  }
  for (const [label, A, B] of cases) {
    const rB = base.patch(A, B, new Int32Array(65536)), rM = mine.patch(A, B, new Int32Array(65536));
    const same = (!rB && !rM) || (rB && rM && rB.every((v, j) => v === rM[j]));
    console.log(`patch ${label}: outputs ${same ? "IDENTICAL" : "DIFFER"} (base ${rB?.length}B mine ${rM?.length}B)`);
    paired(`patch ${label}`, () => ({ arg: null, baseFn: () => base.patch(A, B, tableB), mineFn: () => mine.patch(A, B, tableM), check() {} }), 11, 40);
  }
}
// apply() paired on a real plain-patch packet (typing frame 3)
{
  const typing = corpus.typing.map((f) => new Uint8Array(Buffer.from(f, "base64")));
  const enc = base.createEncoder();
  let pkt, prevScan, size;
  typing.forEach((f, i) => { const p = enc.encode(f); if (i === 3) { pkt = p; } });
  prevScan = base.transformScan(typing[2], "remove");
  size = base.transformScan(typing[3], "remove").length;
  const view = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
  const oB = base.apply(view, prevScan, size, 0), oM = mine.apply(view, prevScan, size, 0);
  console.log(`apply typing3: outputs ${oB.every((v, j) => v === oM[j]) && oB.length === oM.length ? "IDENTICAL" : "DIFFER"}`);
  paired("apply typing3 (shifted runs)", () => ({ arg: null, baseFn: () => base.apply(view, prevScan, size, 0), mineFn: () => mine.apply(view, prevScan, size, 0), check() {} }), 15, 60);
}
// remap on animation pair
{
  const anim = corpus.animation.map((f) => new Uint8Array(Buffer.from(f, "base64")));
  const scans = anim.map((f) => mine.transformScan(f, "remove"));
  const A = scans[0], B = scans[1];
  const rB = base.remap(A, B), rM = mine.remap(A, B);
  console.log(`remap animation 0->1: ${JSON.stringify({ same: !!(rB && rM && rB.scan.every((v, j) => v === rM.scan[j])), base: rB?.scan.length, mine: rM?.scan.length })}`);
  paired("remap animation 0->1", () => ({ arg: null, baseFn: () => base.remap(A, B), mineFn: () => mine.remap(A, B), check() {} }), 15, 30);
}
