// Usage: node --cpu-prof bench/prof-run.mjs <dist> <scenario> <reps>
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [dist, name, repsStr] = process.argv.slice(2);
const G = await import(pathToFileURL(new URL(dist, "file://" + process.cwd() + "/").pathname.replace(/^\//, "")).href);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const frames = corpus[name].map((f) => new Uint8Array(Buffer.from(f, "base64")));
const reps = Number(repsStr || 30);
for (let r = 0; r < reps; r++) {
  const enc = G.createEncoder(), dec = G.createDecoder();
  for (const f of frames) dec.decode(enc.encode(f));
}
console.log("done", name, reps);
