import { readFileSync } from "node:fs";
const p = JSON.parse(readFileSync(process.argv[2], "utf8"));
const nodes = new Map(p.nodes.map((n) => [n.id, n]));
const self = new Map();
for (const id of p.samples) self.set(id, (self.get(id) || 0) + 1);
const agg = new Map(); const lineAgg = new Map();
for (const [id, c] of self) {
  const f = nodes.get(id).callFrame;
  const file = f.url.split("/").pop().split("\\").pop();
  const k = `${f.functionName || "(anon)"} @${file}:${f.lineNumber + 1}`;
  agg.set(k, (agg.get(k) || 0) + c);
  if (nodes.get(id).positionTicks) for (const t of nodes.get(id).positionTicks) {
    const lk = `${file}:${t.line} (${f.functionName || "anon"})`; // position-tick lines are already 1-based
    lineAgg.set(lk, (lineAgg.get(lk) || 0) + t.ticks);
  }
}
console.log("== self time by function (samples @1ms) ==");
[...agg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([k, c]) => console.log(String(c).padStart(6), k));
console.log("\n== hottest lines ==");
[...lineAgg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([k, c]) => console.log(String(c).padStart(6), k));
console.log("\ntotal samples", p.samples.length);
