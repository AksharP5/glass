# Performance investigation (perf branch, not main)

Glass streams JPEG screencast frames over an ordered connection. The encoder
delta-compresses each frame against the previous one **at bit level**: it
unstuffs the JPEG scan (FF00 → FF), indexes 4-byte windows of the previous
scan at all eight bit shifts in a 64K-entry hash table, and emits
literal/copy runs (≥16 bytes) for the parts that match. When a small edit
changes the optimised Huffman codes, a `remap` pass re-transcodes the
previous scan symbol-by-symbol with the new codes so matches survive.
`createStreamSender` chunks packets adaptively (probe-based RTT/BDP
estimation, window of 5, idle probes) so slow links stay fed without
queueing stale frames; the decoder reconstructs every packet in order and
must never alias its retained reference with buffers it returns.

Three properties dominate the cost model:

- `remap` is a serial bit transcode (~19 ns/symbol, ~9–25 ms for a 300 KB
  scan) paid by **both** encoder and decoder, per attempt.
- `transformScan` (unstuff/restuff) touches every frame on both sides.
- Memcpy-class copies are ~3 GB/s and never the bottleneck; JS-level
  per-symbol/per-byte loops are.

## Method

- Corpus: 77 real Chromium-encoded JPEG frames (1100×720, q85 unless noted)
  across typing/keystrokes (small edits), odd/16-px scroll, animation,
  scene cuts, photo, static, q60/q95 (`bench/gen-corpus.mjs`, regenerable;
  the 24 MB corpus itself is gitignored).
- Primary metric: **paired interleaved A/B** (`bench/ab.mjs`, 15 rounds,
  fresh encoder/decoder per round, median of sequence totals) plus
  isolated-function paired microbenchmarks (`bench/fn-lab.mjs`) and CPU
  profiles (`bench/prof-run.mjs`). Chrome V8 numbers from
  `bench/browser-bench.mjs` (in-page, 11–25 rounds). Separate-process
  runs on this machine drifted ±30%, so they are reported only as
  secondary evidence.
- Correctness gates for every kept change: `npm test` (30 tests),
  byte-identical packet comparison vs `HEAD:dist` where the change is
  not a policy change, and cross-decode (old↔new) over the whole corpus
  (`bench/interop.mjs`).

## Kept changes

| Change | Evidence |
|---|---|
| `transformScan`: copy escape-free spans between `indexOf(255)` hops with native `set` (byte loop only for spans < 16 B); restore counts escapes with native hops | full-corpus remove **0.71×**, restore 1.00× (paired, 77 frames); packets byte-identical |
| `remap`: keep read/write Huffman table pair in locals, refreshed only at block-end / DC→AC transitions (exact original coefficient/block semantics) instead of recomputing the table index per symbol | isolated **0.85–0.92×** on all remap pairs; mapped scans byte-identical |
| Packet encoder remap budget: `createEncoder` default budget is now `clamp(frameLen/16, 4 KiB, 16 KiB)` instead of 0 — don't transcode both sides to save a few KiB. Stream sender still passes its link-derived budget, so slow-link behaviour is unchanged | typing/keystroke frames whose plain patch was 8.5–9.4 KB cost ~25 ms encode + ~20 ms decode to save ~7 KB; now skipped (see results). Only 3 of 77 corpus packets differ |

### Results (packet API, paired medians)

Node (`bench/ab.mjs`, final build):

| Scenario | Encode base→new | Decode base→new | Wire |
|---|---|---|---|
| typing (12×296 KB) | 83.8→47.1 ms (**0.56×**, 15/15 wins) | 77.6→38.6 ms (**0.50×**, 15/15) | 321,870→335,537 B (+4.2% rel.; first frame is 296 KB of both) |
| keystrokes | 53.8→31.2 ms (**0.58×**) | 50.3→27.5 ms (**0.55×**) | +7,301 B on one frame |
| scroll16 | 56.4→49.6 ms (0.88×) | 48.3→43.7 ms (0.90×) | identical |
| animation | parity | 0.87× | identical |
| scrollOdd / sceneCut / static / photo / q95 | parity within run-to-run noise (totals ≤13 ms/seq) | parity | identical |

Chrome V8 (`bench/browser-bench.mjs`): typing encode 0.65× / decode 0.66×,
keystrokes 0.49× / 0.58×, scroll16 0.78× / 0.90×, wire identical except the
same typing/keystroke frames. Isolated floor-affected frames: encode
25.1→3.6 ms, 28.1→2.4 ms, 20.3→3.6 ms. CPU profile (typing, 40 reps):
Glass self-time 97.2→57.5 ms/rep; `remap` 59.9→18.5 ms/rep.

Stream mode: the budget callback is link-derived (`limit·6ms/chunkTime`),
so remap decisions there are unchanged; stream decoding of the corpus is
verified frame-identical in `bench/interop.mjs`. Wire format is untouched
and old/new ends cross-decode in both directions.

## Rejected experiments (measured, reverted)

| Idea | Result | Why |
|---|---|---|
| Rolling-window bit reader in `remap` | profile 2164 vs 2184 samples | V8 already inlines `word()`; L1-hot re-reads are cheap, added branches ate the gain |
| Inline `shifted()`/shift-0 fast paths in `patch` | paired 0.91–1.10×, ≈1.00× avg | neutral — reverted per "neutral is a revert" |
| Manual byte stores in `apply` shifted runs | **1.35× slower** | DataView `setInt32` wins in V8 |
| Manual LE pixel reads + Map rotation in `scroll.ts` | **1.12× slower** paired | `DataView.getUint32` fast path wins |
| 262144-entry index table (hash ≫14) | identical wire, equal/worse CPU | collisions weren't the wire bottleneck |
| Index stride ×2 / ×4 | identical wire (+0.1pt), no CPU gain | sparser index → more failed candidates |
| Patch probe gate 2→1 hits, or removed | scrollOdd wire stays **100%**; probe-removed costs 17 ms/frame | odd-scroll JPEG reuse is limited by DC/Huffman divergence breaking runs <16 B, not by the gate — the raw-pixel `createScrollPadding` path remains the answer there |
| DataView→manual word reads in `patch`/`apply` | within noise (20–45 ns/op both ways) | no reliable primitive-level win on V8 |

## Known limits / next steps

- `remap` attempts that *are* kept (plain patch > floor) still cost
  ~9–25 ms encode + similar decode at 300 KB. A cheaper benefit predictor
  (transcode a prefix of the scan, probe-match it, then commit) could cut
  rejected-attempt cost, at the price of complexity; the budget floor
  already removes the worst cases for the packet API, and the stream
  sender's link budget covers the streaming path.
- Odd-pixel scrolling of pre-encoded JPEGs gets ~0% reuse (see above);
  fixing that needs coefficient-domain matching (remap-style DC handling),
  not more bit-level searching.
- Stream chunking copies each payload twice (packet→chunk, chunk→packet
  reassembly). Measured memcpy cost is ~0.09 ms per 290 KB — ~2% of frame
  CPU — so format-preserving zero-copy was not worth the interop risk.
