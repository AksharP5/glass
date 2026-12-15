// Per-frame detail: packet size, flags, enc/dec ms for one sequence pass.
// Usage: node bench/detail.mjs [--dist path] [scenario ...]
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
const args = process.argv.slice(2);
const di = args.indexOf("--dist");
const dist = di >= 0 ? args[di + 1] : fileURLToPath(new URL("../dist/index.js", import.meta.url));
const names = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--dist");
const { createEncoder, createDecoder } = await import(pathToFileURL(dist).href);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const FLAG = (n) => (n & 0x80000000 ? "P" : ".") + (n & 0x40000000 ? "U" : ".") + (n & 0x20000000 ? "R" : ".");
for (const name of names.length ? names : ["typing"]) {
  const frames = corpus[name].map((f) => new Uint8Array(Buffer.from(f, "base64")));
  // warmup
  { const e = createEncoder(), d = createDecoder(); for (const f of frames) d.decode(e.encode(f)); }
  const enc = createEncoder(), dec = createDecoder();
  console.log(`\n== ${name} (avg ${Math.round(frames.reduce((a, f) => a + f.length, 0) / frames.length / 1024)}KB) ==`);
  console.log("idx frameKB pktKB flags(Patch/Unstuff/Remap) encMs decMs ratio");
  frames.forEach((f, i) => {
    let t = process.hrtime.bigint(); const pkt = enc.encode(f); const te = Number(process.hrtime.bigint() - t) / 1e6;
    const flags = new DataView(pkt.buffer, pkt.byteOffset).getUint32(4);
    t = process.hrtime.bigint(); const out = dec.decode(pkt); const td = Number(process.hrtime.bigint() - t) / 1e6;
    if (!out || out.length !== f.length || !out.every((b, j) => b === f[j])) throw new Error("CORRUPT");
    console.log(`${i} ${fmt(f.length)} ${fmt(pkt.length)} ${FLAG(flags)} ${te.toFixed(2)} ${td.toFixed(2)} ${(pkt.length / f.length).toFixed(3)}`);
  });
}
function fmt(n) { return (n / 1024).toFixed(1); }
