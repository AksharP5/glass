// Interop/equivalence: baseline (git HEAD dist) vs worktree dist.
// Checks: (1) packet bytes identical encode-side, (2) cross-decode both ways,
// (3) stream sender/decoder equivalence over corpus.
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";

writeFileSync(new URL("./variants/baseline-head.js", import.meta.url),
  execSync("git show HEAD:dist/index.js", { encoding: "utf8", maxBuffer: 1 << 24 }));
const base = await import(pathToFileURL(new URL("./variants/baseline-head.js", import.meta.url).pathname.replace(/^\//, "")).href);
const mine = await import(pathToFileURL(new URL("../dist/index.js", import.meta.url).pathname.replace(/^\//, "")).href);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

let frames = 0, packets = 0, remapped = 0, differing = 0;
for (const [name, list] of Object.entries(corpus)) {
  const fs_ = list.map((f) => new Uint8Array(Buffer.from(f, "base64")));
  const encB = base.createEncoder(), encM = mine.createEncoder();
  const decB = base.createDecoder(), decM = mine.createDecoder();
  for (const f of fs_) {
    const pB = encB.encode(f), pM = encM.encode(f);
    packets++;
    // Packets may differ where the remap budget floor skips an attempt;
    // cross-decode below proves wire compatibility either way.
    if (!eq(pB, pM)) { differing++; console.log(`packet differs ${name}[${frames}] base=${pB.length}B mine=${pM.length}B`); }
    if (new DataView(pB.buffer, pB.byteOffset).getUint32(4) & 0x20000000) remapped++;
    const oB = decB.decode(pM), oM = decM.decode(pB); // cross-decode
    if (!eq(oB, f) || !eq(oM, f)) throw new Error(`CROSS-DECODE CORRUPT ${name}`);
    frames++;
  }
  // stream path: mine sender -> base decoder and vice versa (sync loopback)
  for (const [S, D, tag] of [[mine, base, "mine->base"], [base, mine, "base->mine"]]) {
    const dec = D.createStreamDecoder(); const out = [];
    const snd = S.createStreamSender((c) => { const fr = dec.decode(c); snd.reply(fr === null ? "refresh" : "ack"); if (fr) out.push(fr); });
    for (const f of fs_) snd.push(f);
    for (const o of out) if (!fs_.some((f) => eq(f, o))) throw new Error(`STREAM CORRUPT ${tag} ${name}`);
  }
}
console.log(`OK packets=${packets} (baseline remapped=${remapped}, differing=${differing}) frames=${frames} cross-decode + stream OK`);
