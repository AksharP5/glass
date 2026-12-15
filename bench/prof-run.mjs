// Usage: node --cpu-prof bench/prof-run.mjs <dist> <scenario> <reps>
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [dist, name, repsStr] = process.argv.slice(2);
const G = await import(pathToFileURL(resolve(dist)).href);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const frames = corpus[name].map((f) => new Uint8Array(Buffer.from(f, "base64")));
const reps = Number(repsStr || 30);
for (let r = 0; r < reps; r++) {
  const enc = G.createEncoder(), dec = G.createDecoder();
  for (const f of frames) {
    const out = dec.decode(enc.encode(f));
    if (!out || out.length !== f.length) throw new Error("decode length mismatch in " + name);
  }
}
console.log("done", name, reps);
