// Break-hunt: adversarial scenarios against the ORIGINAL implementation
// (bench/variants/baseline-head.js = git HEAD dist) and, for classification,
// the current worktree dist. Deterministic (seeded PRNG).
// Usage: node bench/break-hunt.mjs [section ...]   sections: roundtrip mutate transport directed perf
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";

if (!existsSync(new URL("./variants/baseline-head.js", import.meta.url))) {
  mkdirSync(new URL("./variants", import.meta.url), { recursive: true });
  writeFileSync(new URL("./variants/baseline-head.js", import.meta.url),
    execSync("git show main:dist/index.js", { encoding: "utf8", maxBuffer: 1 << 24 }));
}
const ORIG = await import(pathToFileURL(new URL("./variants/baseline-head.js", import.meta.url).pathname.replace(/^\//, "")).href);
const CUR = await import(pathToFileURL(new URL("../dist/index.js", import.meta.url).pathname.replace(/^\//, "")).href);
const corpus = JSON.parse(readFileSync(new URL("./corpus/corpus.json", import.meta.url), "utf8"));
const F = (name) => corpus[name].map((s) => new Uint8Array(Buffer.from(s, "base64")));

// seeded PRNG
let seed = 0xC0FFEE;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const ri = (n) => Math.floor(rnd() * n);
const eq = (a, b) => !!a && a.length === b.length && a.every((v, i) => v === b[i]);
const SOS = Uint8Array.of(255, 218, 0, 12, 3, 1, 0, 2, 17, 3, 17, 0, 63, 0);
function jpegWrap(scan) {
  const out = new Uint8Array(2 + SOS.length + scan.length + 2);
  out.set([255, 216], 0); out.set(SOS, 2); out.set(scan, 2 + SOS.length);
  out.set([255, 217], out.length - 2);
  return out;
}
function stuff(scan) { // escape FF as FF00 like a real encoder
  const out = [];
  for (const b of scan) { out.push(b); if (b === 255) out.push(0); }
  return Uint8Array.from(out);
}
const results = {};
function report(section, data) { results[section] = data; console.log(`\n== ${section} ==`); console.log(JSON.stringify(data, null, 1)); }

function roundtripFuzz2(G, iters) {
  let enc = G.createEncoder(), dec = G.createDecoder();
  let ok = 0; const fails = [];
  const corrupt = (f, k = 1) => { const c = f.slice(); for (let i = 0; i < k; i++) c[ri(c.length)] ^= 1 << ri(8); return c; };
  for (let it = 0; it < iters; it++) {
    const kind = ri(7);
    let a, b;
    if (kind === 0) { const n = 1 + ri(2000); a = Uint8Array.from({ length: n }, () => ri(256)); b = corrupt(a, 1 + ri(20)); }
    else if (kind === 1) { const n = 512 + ri(4000); a = jpegWrap(stuff(Uint8Array.from({ length: n }, () => ri(256)))); b = corrupt(a, 1 + ri(30)); }
    else if (kind === 2) { const n = 512 + ri(4000); a = jpegWrap(stuff(Uint8Array.from({ length: n }, () => rnd() < 0.3 ? 255 : ri(256)))); b = corrupt(a, 1 + ri(30)); }
    else if (kind === 3) {
      const n = 1024 + ri(3000); const s = Uint8Array.from({ length: n }, () => ri(256));
      a = jpegWrap(stuff(s));
      const sh = 1 + ri(7); const shifted = new Uint8Array(n);
      for (let i = 0; i < n; i++) { let v = 0; for (let j = 0; j < 8; j++) { const p = i * 8 + j + sh; v = (v << 1) | (p < n * 8 ? (s[p >> 3] >> (7 - (p & 7))) & 1 : 0); } shifted[i] = v; }
      b = jpegWrap(stuff(shifted));
    }
    else if (kind === 4) { const names = Object.keys(corpus); const arr = F(names[ri(names.length)]); a = arr[ri(arr.length)]; b = corrupt(a, 1 + ri(200)); }
    else if (kind === 5) {
      const n = [1, 2, 3, 7, 8, 9, 15, 16, 17, 100, 511, 512, 513, 1024][ri(14)];
      a = Uint8Array.from({ length: n }, () => ri(256)); b = corrupt(a, 1);
    } else {
      const n = 1024 + ri(2000); a = jpegWrap(stuff(Uint8Array.from({ length: n }, () => ri(256))));
      b = a.slice(); const at = 100 + ri(500); if (at + 1 < b.length) b.set([255, 208], at);
    }
    try {
      const o1 = dec.decode(enc.encode(a));
      const o2 = dec.decode(enc.encode(b));
      if (!eq(o1, a)) fails.push({ it, kind, stage: "first mismatch" });
      else if (!eq(o2, b)) fails.push({ it, kind, stage: "second mismatch" });
      else ok++;
    } catch (e) {
      fails.push({ it, kind, stage: "throw", msg: `${e.constructor.name}: ${e.message}`.slice(0, 140) });
      enc = G.createEncoder(); dec = G.createDecoder();
      try { if (!eq(dec.decode(enc.encode(a)), a)) fails.push({ it, stage: "resync mismatch" }); } catch (e2) { fails.push({ it, stage: "resync throw", msg: String(e2).slice(0, 100) }); }
    }
  }
  return { ok, failCount: fails.length, fails: fails.slice(0, 15) };
}

// ---------------------------------------------------------------- mutate packets
function mutationFuzz(G, label) {
  // Build a packet sequence (full, plain patches, remapped patches) from typing+scroll16+animation
  const seqs = [];
  for (const name of ["typing", "scroll16", "animation"]) {
    const enc = G.createEncoder(); const frames = F(name);
    seqs.push({ name, frames, packets: frames.map((f) => enc.encode(f)) });
  }
  const counts = { throwRange: 0, throwOther: 0, correct: 0, wrongSilent: 0, null: 0, otherCrash: 0 };
  const byMode = {};
  const wrongExamples = [], otherExamples = [];
  let trials = 0;
  for (let t = 0; t < 4000; t++) {
    const seq = seqs[ri(seqs.length)];
    const idx = ri(seq.packets.length);
    const pkt = seq.packets[idx];
    let mut = pkt.slice();
    const mode = ri(5);
    let desc = "";
    if (mode === 0) { const at = ri(mut.length); mut[at] ^= 1 << ri(8); desc = `bitflip@${at}`; }
    else if (mode === 1) { const at = ri(mut.length); mut[at] = ri(256); desc = `byte@${at}=${mut[at]}`; }
    else if (mode === 2) { const n = Math.floor(mut.length * rnd()); desc = `truncate@${n}`; mut = mut.subarray(0, n); }
    else if (mode === 3) { const dv = new DataView(mut.buffer); if (mut.length >= 8) { const field = ri(2); if (field === 0) dv.setUint32(0, ri(0xffffffff)); else dv.setUint32(4, ri(0xffffffff)); desc = `headerfield${field}`; } }
    else { const at = 8 + ri(Math.max(1, mut.length - 8)); mut[at] ^= 0xff; desc = `runbyte@${at}`; }
    // fresh decoder primed with packets before idx (honest), then mutated packet
    const dec = G.createDecoder();
    try { for (let i = 0; i < idx; i++) dec.decode(seqs[ri(seqs.length)] === seq ? seq.packets[i] : seq.packets[i]); }
    catch { continue; }
    trials++;
    try {
      const out = dec.decode(mut);
      const outcome = out === null ? "null" : eq(out, seq.frames[idx]) ? "correct" : "wrongSilent";
      counts[outcome]++;
      byMode[`${mode}:${outcome}`] = (byMode[`${mode}:${outcome}`] || 0) + 1;
      if (outcome === "wrongSilent" && wrongExamples.length < 12) wrongExamples.push({ trial: t, seq: seq.name, idx, mode, desc, pktLen: pkt.length, firstDiffAt: (() => { for (let i = 0; i < Math.min(out.length, seq.frames[idx].length); i++) if (out[i] !== seq.frames[idx][i]) return i; return -1; })(), outLen: out.length, wantLen: seq.frames[idx].length });
    } catch (e) {
      if (e instanceof RangeError) { counts.throwRange++; byMode[`${mode}:throwRange`] = (byMode[`${mode}:throwRange`] || 0) + 1; }
      else { counts.throwOther++; byMode[`${mode}:throwOther`] = (byMode[`${mode}:throwOther`] || 0) + 1; if (otherExamples.length < 8) otherExamples.push({ trial: t, seq: seq.name, idx, mode, desc, err: `${e.constructor.name}: ${e.message}`.slice(0, 120) }); }
    }
  }
  return { label, trials, counts, byMode, wrongExamples, otherExamples };
}

// ---------------------------------------------------------------- transport tamper
function transportTamper(G, label) {
  const frames = F("typing").concat(F("scroll16").slice(0, 4));
  const queue = [];
  const dec = G.createStreamDecoder();
  const painted = [];
  let wrong = 0, nulls = 0, refreshes = 0, delivered = 0;
  const sender = G.createStreamSender((chunk) => queue.push(chunk));
  let tamperBudget = 40;
  function deliverOne({ allowTamper = true } = {}) {
    if (!queue.length) return false;
    let chunk = queue.shift();
    delivered++;
    if (allowTamper && tamperBudget > 0 && chunk.length && rnd() < 0.35) {
      tamperBudget--;
      const op = ri(3);
      if (op === 0) { return true; } // drop chunk entirely (viewer never replies: lost message)
      if (op === 1) { queue.unshift(chunk); } // duplicate: deliver again later (extra copy)
      if (op === 2) { const c = chunk.slice(); if (c.length > 5) c[4] ^= 1 << ri(8); chunk = c; } // corrupt header byte
    }
    let frame, err = null;
    try { frame = dec.decode(chunk); } catch (e) { err = e; }
    if (err) { /* viewer would close in real life; count and continue with refresh path via sender reply ack */ sender.reply("ack"); return true; }
    if (frame === null) { nulls++; refreshes++; sender.reply("refresh"); }
    else sender.reply("ack");
    if (frame) {
      painted.push(frame);
      if (!frames.some((f) => eq(f, frame))) wrong++;
    }
    return true;
  }
  for (const f of frames) {
    sender.push(f);
    let guard = 0;
    while (queue.length && guard++ < 500) deliverOne();
  }
  // recovery phase without tampering
  let guard = 0;
  while (queue.length && guard++ < 2000) deliverOne({ allowTamper: false });
  const lastPainted = painted.length ? frames.findIndex((f) => eq(f, painted[painted.length - 1])) : -1;
  return { label, sent: frames.length, painted: painted.length, wrongFrames: wrong, nullReplies: nulls, refreshesSent: refreshes, lastPaintedIndex: lastPainted, recoveredLatest: lastPainted === frames.length - 1 || painted.some((p) => eq(p, frames[frames.length - 1])) };
}

// ---------------------------------------------------------------- directed
function directed(G, label) {
  const out = { label, cases: {} };
  const T = (name, fn) => { try { out.cases[name] = fn(); } catch (e) { out.cases[name] = { throw: `${e.constructor.name}: ${e.message}`.slice(0, 140) }; } };

  T("duplicate-patch-poisons-reference", () => {
    const enc = G.createEncoder(), dec = G.createDecoder();
    const frames = F("typing");
    const p1 = enc.encode(frames[0]), p2 = enc.encode(frames[1]), p3 = enc.encode(frames[2]);
    const a = dec.decode(p1), b = dec.decode(p2);
    const dup = dec.decode(p2); // same packet again
    const c = dec.decode(p3);   // next legitimate patch after duplicate
    const healed = (() => { const r = dec.decode(enc.refresh(frames[2])); return eq(r, frames[2]); })();
    return { firstOk: eq(a, frames[0]) && eq(b, frames[1]), duplicateResult: dup === null ? "null" : dup === undefined ? "undefined" : "IMAGE", nextPatchAfterDup: c === null ? "null" : "IMAGE", refreshHeals: healed };
  });

  T("sequence-wrap-craft", () => {
    const enc = G.createEncoder(); const frames = F("keystrokes");
    const pkts = [enc.encode(frames[2]), enc.encode(frames[3]), enc.encode(frames[4])]; // seq 1,2,3 - make 3 plain-ish patches by priming
    const enc2 = G.createEncoder(), dec = G.createDecoder();
    const seq = [];
    for (let i = 0; i < 5; i++) seq.push(enc2.encode(frames[i]));
    const remapSeq = (p, s) => { const c = p.slice(); new DataView(c.buffer).setUint32(0, s); return c; };
    const ok1 = eq(dec.decode(remapSeq(seq[0], 0xfffffffe)), frames[0]);
    const ok2 = eq(dec.decode(remapSeq(seq[1], 0xffffffff)), frames[1]);
    const ok3 = eq(dec.decode(remapSeq(seq[2], 0)), frames[2]);
    return { wrapOk: ok1 && ok2 && ok3 };
  });

  T("rst-marker-frame", () => {
    const f0 = F("photo")[0];
    const withRst = f0.slice();
    // insert FFD0 markers into scan region (corrupt as JPEG, but glass must roundtrip byte-exact)
    for (let at = 2000; at < withRst.length - 100; at += 30000) withRst.set([255, 208], at);
    const enc = G.createEncoder(), dec = G.createDecoder();
    dec.decode(enc.encode(f0));
    const t = process.hrtime.bigint(); const p = enc.encode(withRst); const ms = Number(process.hrtime.bigint() - t) / 1e6;
    const o = dec.decode(p);
    const enc2 = G.createEncoder(), dec2 = G.createDecoder(); dec2.decode(enc2.encode(f0));
    const pClean = enc2.encode(F("photo")[2]);
    return { roundtrip: eq(o, withRst), packetKB: +(p.length / 1024).toFixed(1), cleanPacketKB: +(pClean.length / 1024).toFixed(1), encodeMs: +ms.toFixed(2) };
  });

  T("exif-header-remap-unavailable", () => {
    // Insert a 3000-byte APP1 segment after SOI of typing frames: jpegTables aborts (>2048).
    const frames = F("typing");
    const exif = (f) => { const app = new Uint8Array(3004); app.set([255, 225, 11, 180]); for (let i = 4; i < app.length; i++) app[i] = 65 + (i % 20); const out = new Uint8Array(f.length + app.length); out.set(f.subarray(0, 2)); out.set(app, 2); out.set(f.subarray(2), 2 + app.length); return out; };
    const e0 = exif(frames[0]), e1 = exif(frames[1]);
    const enc = G.createEncoder(), dec = G.createDecoder();
    dec.decode(enc.encode(e0));
    const p = enc.encode(e1);
    const flags = new DataView(p.buffer, p.byteOffset).getUint32(4);
    return { roundtrip: eq(dec.decode(p), e1), remappedFlag: !!(flags & 0x20000000), packetKB: +(p.length / 1024).toFixed(1) };
  });

  T("tiny-frames-sizes", () => {
    const enc = G.createEncoder(), dec = G.createDecoder();
    const res = [];
    for (const n of [1, 2, 7, 8, 16, 511, 512, 513]) {
      const f = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      const g = f.slice(); if (n > 3) g[2] ^= 0xff;
      const ok = eq(dec.decode(enc.encode(f)), f) && eq(dec.decode(enc.encode(g)), g);
      res.push(`${n}:${ok ? "ok" : "BAD"}`);
    }
    return { res: res.join(" ") };
  });

  T("send-throws-mid-packet-then-continue", () => {
    // Spec says close connection on failed writes; this shows what happens if integrator continues anyway.
    const frames = F("typing");
    const dec = G.createStreamDecoder();
    const painted = [];
    let writes = 0;
    const sender = G.createStreamSender((chunk) => {
      writes++;
      if (writes === 3) throw new Error("simulated write failure");
      const fr = dec.decode(chunk);
      sender.reply(fr === null ? "refresh" : "ack");
      if (fr) painted.push(fr);
    });
    let threwAt = -1;
    for (let i = 0; i < 4; i++) { try { sender.push(frames[i]); } catch { threwAt = i; } }
    // integrator ignores the failure and keeps feeding frames/replies:
    for (let i = 4; i < 8; i++) { try { sender.push(frames[i]); } catch {} }
    const wrong = painted.filter((p) => !frames.some((f) => eq(f, p))).length;
    const lastOk = painted.length && eq(painted[painted.length - 1], frames[6]);
    return { threwAtFrame: threwAt, painted: painted.length, wrongPainted: wrong, recoveredToRecent: lastOk };
  });

  T("refresh-with-empty-flight", () => {
    let sent = 0;
    const sender = G.createStreamSender(() => sent++);
    sender.reply("refresh"); sender.reply("ack");
    sender.push(Uint8Array.of(9, 9, 9));
    const afterPush = sent;
    sender.reply("refresh"); // flight has the small packet; refresh should produce a full packet
    return { sentAfterSpuriousReplies: sent, sentAfterPush: afterPush };
  });

  // Synthetic baseline JPEGs with exotic-but-parseable structure, to probe
  // remap's fixed assumptions (DHT order, SOS selectors, comp-1 sampling).
  const buildExotic = ({ sampling, selectors, swapAC0 = false, plan, trueBlocks }) => {
    const canonical = (counts, symbols) => {
      const map = new Map(); let code = 0, k = 0;
      for (let len = 1; len <= 16; len++) { for (let i = 0; i < counts[len - 1]; i++) map.set(symbols[k++], code.toString(2).padStart(len, "0")); code = (code + counts[len - 1]) << 1; }
      return map;
    };
    // DHT order: [DC0 id0, AC0 id16, DC1 id1, AC1 id17]
    const dht = [
      { id: 0, counts: [2, ...new Array(15).fill(0)], symbols: [0, 1] },
      { id: 16, counts: [2, ...new Array(15).fill(0)], symbols: swapAC0 ? [1, 0] : [0, 1] },
      { id: 1, counts: [1, 1, 1, ...new Array(13).fill(0)], symbols: [0, 1, 2] },
      { id: 17, counts: [1, 1, 1, ...new Array(13).fill(0)], symbols: [0, 1, 0x11] },
    ];
    const books = dht.map((t) => canonical(t.counts, t.symbols));
    const bookFor = (compIdx, dc) => { const sel = selectors[compIdx]; const id = dc ? sel[0] : sel[1]; return books[id === 0 ? (dc ? 0 : 1) : (dc ? 2 : 3)]; };
    let bits = "";
    for (const blk of plan) {
      bits += bookFor(blk.comp, true).get(blk.dc) + (blk.dc ? "1" : "");
      if (blk.ac) bits += bookFor(blk.comp, false).get(0x01) + "1";
      bits += bookFor(blk.comp, false).get(0x00);
    }
    while (bits.length % 8) bits += "1";
    const scanRaw = new Uint8Array(bits.length / 8);
    for (let i = 0; i < scanRaw.length; i++) scanRaw[i] = parseInt(bits.substr(i * 8, 8), 2);
    const scan = stuff(scanRaw);
    const seg = (marker, payload) => { const out = new Uint8Array(2 + 2 + payload.length); out.set([255, marker, (payload.length + 2) >> 8, (payload.length + 2) & 255]); out.set(payload, 4); return out; };
    const sof = seg(0xc0, Uint8Array.of(8, 1, 0, 1, 0, 3, 1, sampling[0], 0, 2, sampling[1], 1, 3, sampling[2], 1));
    const dhts = dht.map((t) => seg(0xc4, Uint8Array.of(t.id, ...t.counts, ...t.symbols)));
    const sosPayload = [3];
    selectors.forEach((s, i) => sosPayload.push(i + 1, (s[0] << 4) | s[1]));
    sosPayload.push(0, 63, 0);
    const sos = seg(0xda, Uint8Array.from(sosPayload));
    const parts = [Uint8Array.of(255, 216), sof, ...dhts, sos, scan, Uint8Array.of(255, 217)];
    const total = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(total); let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    void trueBlocks;
    return out;
  };
  const makePlan = (mcus, blocksPerMcuLayout) => {
    // blocksPerMcuLayout: e.g. [4,1,1] luma,cb,cr counts per MCU (true layout)
    const plan = [];
    for (let m = 0; m < mcus; m++) blocksPerMcuLayout.forEach((cnt, comp) => { for (let i = 0; i < cnt; i++) plan.push({ comp, dc: ri(2), ac: rnd() < 0.7 }); });
    return plan;
  };
  T("exotic-swap-selectors", () => {
    seed = 1234;
    const plan = makePlan(1024, [4, 1, 1]);
    const std = { sampling: [0x22, 0x11, 0x11], selectors: [[0, 0], [1, 1], [1, 1]] };
    const a = buildExotic({ ...std, plan });
    const b = buildExotic({ sampling: [0x22, 0x11, 0x11], selectors: [[1, 1], [0, 0], [0, 0]], swapAC0: true, plan });
    const enc = G.createEncoder(), dec = G.createDecoder();
    const okA = eq(dec.decode(enc.encode(a)), a);
    const p = enc.encode(b);
    const flags = new DataView(p.buffer, p.byteOffset).getUint32(4);
    const okB = eq(dec.decode(p), b);
    return { frameKB: +(a.length / 1024).toFixed(1), okA, okB, packetKB: +(p.length / 1024).toFixed(1), remappedFlag: !!(flags & 0x20000000) };
  });
  T("exotic-sampling-mismatch", () => {
    seed = 777;
    const planStd = makePlan(256, [4, 1, 1]);
    const a = buildExotic({ sampling: [0x22, 0x11, 0x11], selectors: [[0, 0], [1, 1], [1, 1]], plan: planStd });
    const planEx = makePlan(256, [4, 4, 4]); // true 4:4:4-ish layout; jpegTables assumes blocks=4 from comp1
    const b = buildExotic({ sampling: [0x22, 0x22, 0x22], selectors: [[0, 0], [1, 1], [1, 1]], swapAC0: true, plan: planEx });
    const enc = G.createEncoder(), dec = G.createDecoder();
    const okA = eq(dec.decode(enc.encode(a)), a);
    const p = enc.encode(b);
    const flags = new DataView(p.buffer, p.byteOffset).getUint32(4);
    const okB = eq(dec.decode(p), b);
    return { frameKB: +(a.length / 1024).toFixed(1), bKB: +(b.length / 1024).toFixed(1), okA, okB, packetKB: +(p.length / 1024).toFixed(1), remappedFlag: !!(flags & 0x20000000) };
  });
  T("progressive-second-sos", () => {
    const frames = F("typing").slice(0, 3);
    const inject = (f) => { const at = 100000; const segBytes = Uint8Array.of(255, 218, 0, 12, 3, 1, 0, 2, 17, 3, 17, 0, 63, 0); const out = new Uint8Array(f.length + segBytes.length); out.set(f.subarray(0, at)); out.set(segBytes, at); out.set(f.subarray(at), at + segBytes.length); return out; };
    const run = (list) => { const enc = G.createEncoder(), dec = G.createDecoder(); const sizes = []; let ok = true; for (const f of list) { const p = enc.encode(f); ok = ok && eq(dec.decode(p), f); sizes.push(p.length); } return { ok, sizes }; };
    const clean = run(frames), prog = run(frames.map(inject));
    return { cleanPackets: clean.sizes, progressivePackets: prog.sizes, roundtripOk: clean.ok && prog.ok };
  });

  T("remap-attempt-storm", () => {
    seed = 4242;
    const mkFrames = (altDHT) => {
      const out = [];
      for (let i = 0; i < 12; i++) {
        const plan = makePlan(2048, [4, 1, 1]);
        out.push(buildExotic({ sampling: [0x22, 0x11, 0x11], selectors: [[0, 0], [1, 1], [1, 1]], swapAC0: altDHT ? (i % 2 === 1) : false, plan }));
      }
      return out;
    };
    const run = (frames) => {
      const enc = G.createEncoder(), dec = G.createDecoder();
      dec.decode(enc.encode(frames[0]));
      const times = []; let wire = 0;
      for (let i = 1; i < frames.length; i++) {
        const t = process.hrtime.bigint(); const p = enc.encode(frames[i]); times.push(Number(process.hrtime.bigint() - t) / 1e6);
        wire += p.length;
        if (!eq(dec.decode(p), frames[i])) return { ok: false, times, wire };
      }
      times.sort((a, b) => a - b);
      return { ok: true, medianMs: +times[Math.floor(times.length / 2)].toFixed(2), wireKB: +(wire / 1024).toFixed(1) };
    };
    return { alternatingDHT: run(mkFrames(true)), constantDHT: run(mkFrames(false)) };
  });

  T("lost-first-chunks-stall", () => {
    // Simulate loss of the first window of chunks in transit (never delivered, never replied).
    const frames = F("typing");
    const sentChunks = [];
    const sender = G.createStreamSender((c) => sentChunks.push(c));
    sender.push(new Uint8Array(400000).fill(3));
    const afterFirstPush = sentChunks.length;
    // all chunks so far are "lost": just drop them and push more frames
    for (let i = 0; i < 5; i++) sender.push(frames[i]);
    const afterMorePushes = sentChunks.length;
    return { chunksAfterFirstPush: afterFirstPush, chunksAfterMorePushes: afterMorePushes, stalled: afterMorePushes === afterFirstPush, note: "no replies ever arrive for lost chunks; window stays full" };
  });

  T("lost-replies-stall", () => {
    // Chunks delivered to a viewer that never replies (e.g. frozen tab).
    const frames = F("typing");
    let delivered = 0;
    const sender = G.createStreamSender(() => delivered++);
    for (let i = 0; i < 6; i++) sender.push(frames[i]);
    return { chunksEmittedWithZeroReplies: delivered, note: "sender stops at window bound; no timeout, no error" };
  });

  T("rst-sequence-vs-clean", () => {
    const frames = F("typing").slice(0, 4);
    const withRst = (f) => { const c = f.slice(); for (let at = 5000; at < c.length - 100; at += 40000) c.set([255, 208], at); return c; };
    const run = (list) => { const enc = G.createEncoder(), dec = G.createDecoder(); const sizes = []; let ok = true; for (const f of list) { const p = enc.encode(f); ok = ok && eq(dec.decode(p), f); sizes.push(p.length); } return { ok, sizes }; };
    const clean = run(frames), rst = run(frames.map(withRst));
    return { cleanPackets: clean.sizes, rstPackets: rst.sizes, roundtripOk: clean.ok && rst.ok };
  });

  T("decoder-accepts-tiny-copy-runs", () => {
    // Manually crafted patch: 1-byte copy runs (encoder never emits <16).
    const base = Uint8Array.from({ length: 4096 }, (_, i) => ri(256));
    const enc = G.createEncoder(), dec = G.createDecoder();
    dec.decode(enc.encode(base));
    const size = 4096;
    const runs = 100; // 1-byte copy runs (encoder never emits <16), then one long run to stay under the oversized-patch guard
    const pkt = new Uint8Array(8 + runs * 8 + 8);
    const dv = new DataView(pkt.buffer);
    dv.setUint32(0, 2); dv.setUint32(4, 0x80000000 | size);
    let pos = 8;
    for (let i = 0; i < runs; i++) { dv.setInt32(pos, 1); dv.setUint32(pos + 4, i * 8); pos += 8; }
    dv.setInt32(pos, size - runs); dv.setUint32(pos + 4, runs * 8); pos += 8;
    const t = process.hrtime.bigint(); const out = dec.decode(pkt); const ms = Number(process.hrtime.bigint() - t) / 1e6;
    return { accepted: !!out, outLen: out?.length, decodeMs: +ms.toFixed(3), note: "apply() has no minimum-run check; packet-level oversized guard still bounds total work" };
  });
  return out;
}

// ---------------------------------------------------------------- perf cliffs
function perfCliffs(G, label) {
  const T = (name, fn) => { try { return { [name]: fn() }; } catch (e) { return { [name]: `throw ${e.constructor.name}: ${e.message}`.slice(0, 120) }; } };
  const out = { label };
  Object.assign(out, T("probe-pass-unmatchable-encode", () => {
    const frames = F("typing");
    // target: typing[1] with scan blocks shuffled - probe windows may hit, main scan thrashes
    const a = frames[0], b = frames[1].slice();
    const BLOCK = 4096;
    const blocks = [];
    for (let i = 300; i + BLOCK < b.length; i += BLOCK) blocks.push(b.subarray(i, i + BLOCK).slice());
    for (let i = 0; i < blocks.length; i++) { const j = ri(blocks.length); const tmp = blocks[i]; blocks[i] = blocks[j]; blocks[j] = tmp; }
    blocks.forEach((blk, i) => b.set(blk, 300 + i * BLOCK));
    const enc = G.createEncoder(); enc.encode(a);
    const reps = 7; const times = [];
    for (let r = 0; r < reps; r++) { const e2 = G.createEncoder(); e2.encode(a); const t = process.hrtime.bigint(); e2.encode(b); times.push(Number(process.hrtime.bigint() - t) / 1e6); }
    times.sort((x, y) => x - y);
    // compare: true unrelated frame (scene cut)
    const other = F("sceneCut")[2];
    const t2 = []; for (let r = 0; r < reps; r++) { const e3 = G.createEncoder(); e3.encode(a); const t = process.hrtime.bigint(); e3.encode(other); t2.push(Number(process.hrtime.bigint() - t) / 1e6); }
    t2.sort((x, y) => x - y);
    return { shuffledMs: +times[3].toFixed(2), unrelatedMs: +t2[3].toFixed(2) };
  }));
  Object.assign(out, T("dense-FF-transform-encode", () => {
    const scan = Uint8Array.from({ length: 300000 }, () => (rnd() < 0.25 ? 255 : ri(256)));
    const a = jpegWrap(stuff(Uint8Array.from({ length: 300000 }, () => ri(256))));
    const b = jpegWrap(stuff(scan));
    const enc = G.createEncoder(); enc.encode(a);
    const t = process.hrtime.bigint(); const p = enc.encode(b); const ms = Number(process.hrtime.bigint() - t) / 1e6;
    return { frameKB: +(b.length / 1024).toFixed(0), packetKB: +(p.length / 1024).toFixed(0), encodeMs: +ms.toFixed(2) };
  }));
  Object.assign(out, T("stream-first-chunk-8mib-alloc", () => {
    const dec = G.createStreamDecoder();
    const chunk = new Uint8Array(4 + 64);
    new DataView(chunk.buffer).setUint32(0, 0x80000000 | (8 * 1024 * 1024 + 8));
    const before = process.memoryUsage().external;
    const r = dec.decode(chunk);
    const after = process.memoryUsage().external;
    return { result: r === undefined ? "waiting (packet buffer allocated)" : String(r), externalDeltaMB: +((after - before) / 1048576).toFixed(2), note: "one 68-byte chunk forces an 8 MiB packet allocation" };
  }));
  return out;
}

// scroll padding directed
function scrollDirected() {
  const out = {};
  const cases = {};
  const url = pathToFileURL(new URL("../dist/scroll.js", import.meta.url).pathname.replace(/^\//, "")).href;
  return (async () => {
    const S = await import(url);
    const run = (name, fn) => { try { cases[name] = fn(); } catch (e) { cases[name] = `throw ${e.constructor.name}: ${e.message}`.slice(0, 120); } };
    run("1x1", () => { const p = S.createScrollPadding(); return p({ width: 1, height: 1, data: new Uint8ClampedArray(4) }); });
    run("width<24", () => { const p = S.createScrollPadding(); p({ width: 3, height: 4, data: new Uint8ClampedArray(48) }); return p({ width: 3, height: 4, data: new Uint8ClampedArray(48).fill(7) }); });
    run("byteOffset-view", () => { const p = S.createScrollPadding(); const buf = new Uint8ClampedArray(10000); const view = buf.subarray(8, 8 + 40 * 10 * 4); view.fill(9); return p({ width: 40, height: 10, data: view }); });
    run("all-blank-repeat", () => { const p = S.createScrollPadding(); const d = new Uint8ClampedArray(100 * 50 * 4); const a = p({ width: 100, height: 50, data: d }); const b = p({ width: 100, height: 50, data: d }); return [a, b]; });
    run("byteOffset-values-equal", () => {
      const W = 100, H = 60;
      const mk = (scroll) => { const d = new Uint8ClampedArray(W * H * 4); for (let y = 0; y < H; y++) d.fill((y * 3 + scroll * 7) % 256, y * W * 4, y * W * 4 + W * 4); return d; };
      const seq = [0, 37, 74, 20].map(mk);
      const p1 = S.createScrollPadding(), p2 = S.createScrollPadding();
      const big = new Uint8ClampedArray(100003);
      const outs1 = seq.map((d) => p1({ width: W, height: H, data: d }));
      const outs2 = seq.map((d) => { const v = big.subarray(13, 13 + d.length); v.set(d); return p2({ width: W, height: H, data: v }); });
      return { equal: outs1.every((v, i) => v === outs2[i]), outs: outs1 };
    });
    run("invalid-dims", () => { const p = S.createScrollPadding(); try { p({ width: 0, height: 10, data: new Uint8ClampedArray(0) }); return "NO THROW"; } catch (e) { return e.constructor.name; } });
    run("huge-dims-small-data", () => { const p = S.createScrollPadding(); try { p({ width: 1 << 20, height: 1 << 20, data: new Uint8ClampedArray(16) }); return "NO THROW"; } catch (e) { return e.constructor.name; } });
    out.cases = cases;
    return out;
  })();
}

const sections = process.argv.slice(2);
const want = (s) => !sections.length || sections.includes(s);

if (want("roundtrip")) {
  seed = 0xC0FFEE; report("roundtrip-ORIGINAL", roundtripFuzz2(ORIG, 1500));
  seed = 0xC0FFEE; report("roundtrip-CURRENT", roundtripFuzz2(CUR, 1500));
}
if (want("mutate")) {
  seed = 0xBADC0DE; report("mutate-ORIGINAL", mutationFuzz(ORIG, "original"));
}
if (want("transport")) {
  seed = 0xFEED; report("transport-ORIGINAL", transportTamper(ORIG, "original"));
  seed = 0xFEED; report("transport-CURRENT", transportTamper(CUR, "current"));
}
if (want("directed")) {
  report("directed-ORIGINAL", directed(ORIG, "original"));
  report("directed-CURRENT", directed(CUR, "current"));
}
if (want("perf")) {
  report("perf-ORIGINAL", perfCliffs(ORIG, "original"));
  report("scroll", await scrollDirected());
}
console.log("\nDONE");
