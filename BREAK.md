# Break scenarios — adversarial findings on the original implementation

Scope: the original implementation at `main` (`fdaf0c8`, dist extracted to
`bench/variants/baseline-head.js`). Sections `roundtrip`, `transport` and
`directed` ran against both the original and the current perf-branch build;
`mutate` and the perf-cliff cases ran against the original only (the scroll
cases import the current `dist/scroll.js`, which is identical on `main`).
Classification notes say when behaviour differs.
Harness: `bench/break-hunt.mjs` (deterministic, seeded; sections
`roundtrip|mutate|transport|directed|perf`, ~3 min total). Corpus: the same
77-frame Chromium-JPEG corpus as `PERF.md`.

**Headline:** no correctness break was found for spec-compliant use (honest
encoder + reliable ordered transport + viewer that always replies). All
breaks below need a hostile/corrupting peer, a lossy transport, or
particular real-world JPEG content. They cluster into integrity (no
checksum), liveness under message loss, and content-triggered perf cliffs.

## Findings

### B1 — Silent corruption: no integrity check (integrity, HIGH for untrusted peers)
4000 single-mutation packet trials (bit flips, byte sets, truncations,
header-field rewrites, run-stream corruption), decoder primed to the correct
state: **1994 (49.9%) silently returned a wrong image**, 1625 threw
`RangeError`, 254 returned `null` (refresh path), 127 decoded correctly
(mutations in don't-care fields), **0 threw any other exception type**.
Structural mutations (mode 4, bytes in the run stream incl. run headers):
667 wrong-silent vs 154 rejected (~81% silent). Literal-data flips are
silent ~82% of the time. The format has no checksum/authentication
(README states sequence numbers "do not authenticate data"), so any
in-bounds mutation to literal/copy-offset bytes corrupts the painted frame
undetected. On the documented transport (reliable, ordered, honest peer)
this is unreachable; with an untrusted or corrupting middlebox it is fatal.

### B2 — One duplicated packet destroys the decoder reference (liveness, MEDIUM)
Packet API: decoding the same patch packet twice returns `null` for the
duplicate **and wipes the retained reference**, so the next legitimate patch
also returns `null`. Recovery requires a full `refresh()` (both sender APIs
do this correctly when the viewer replies `refresh`). Any duplication or
reordering below the stream layer (custom transports, relays, bugs) turns
into a full-frame resync. Never produces wrong pixels — fails safe.

### B3 — Lost chunks/replies deadlock the stream sender (liveness, MEDIUM)
`createStreamSender` has no timeout or retransmission. With zero replies it
emits exactly 5 chunks (the window) and then stalls silently, however many
frames are pushed. Loss of the first window of chunks in transit: sender
emits 5 chunks total, then nothing, ever. Transport-tamper run (35%
drop/duplicate/corrupt): 11/16 frames painted, **0 wrong frames**, but after
tampering stopped the latest frames were never painted (last painted =
index 12/15) — phantom flight entries fill the window and neither side can
self-recover. The documented contract (reliable ordered connection, close
on stalled peer) plus the example's 10 s watchdog mitigate this; reconnect
with a fresh pair (per README) is the library-level recovery.

### B4 — Restart-interval JPEGs: ~13× wire blowup (perf, MEDIUM)
Inserting `FFD0` restart markers into the scan makes `transformScan` abort
(FF not followed by 00), forcing raw-domain patching where stuffed FF00
pairs break bit-level matches. Typing sequence packets: 29,623 / 30,597 /
15,921 B with RST vs 2,297 / 2,145 / 958 B clean (original build). Roundtrip
stays byte-exact. Chromium screencast doesn't emit RST markers, but
libjpeg/hardware encoders configured with a restart interval do.

### B5 — Progressive / multi-scan JPEGs: same cliff (perf, MEDIUM)
Inserting a second SOS segment mid-scan likewise aborts the unstuff
transform: packets 29,516 / 29,892 B vs 2,297 / 2,145 B clean. Correct
roundtrip; ~13× wire.

### B6 — Large headers (EXIF) disable remap (perf, LOW–MEDIUM)
`jpegTables` aborts when any header segment ends past byte 2048. With a
3000-byte APP1 segment prepended, the remapped flag is never set and the
packet is 10.4 KB vs 2.3 KB remapped (plain patch). Screencast frames have
tiny headers; camera/gallery JPEGs with EXIF hit this.

### B7 — Remap-attempt storm (perf/liveness, MEDIUM)
Frames whose Huffman tables flip every frame *while coefficients also
change* (remap can never win) cost **1.29 ms vs 0.08 ms encode (~16×)**
at ~14 KB/frame in a synthetic alternating-DHT sequence with identical
coefficient plans in both arms — identical wire bytes (72.4 KB), roundtrip exact. Scale this to 300 KB frames:
~15–30 ms encode per frame of pure waste, every frame. The packet-API
budget floor (`PERF.md`) does **not** prevent it, because a failed plain
patch sets `length = full frame` which exceeds any floor; the stream
sender's link budget mitigates only on fast links. A prefix-transcode
benefit probe (see PERF.md next steps) is the fix direction.

### B8 — Peer-declared 8 MiB allocation from a 68-byte chunk (resource, LOW–MEDIUM)
One stream chunk whose header declares an 8 MiB packet forces an 8 MiB+
allocation before any payload validates beyond the length check
(measured +8 MB external memory). Repeated START chunks cause allocation
churn. Bounded (never exceeds the 8 MiB cap), but an untrusted peer can
force max-size allocations at 68 bytes/message.

### B9 — Decoder accepts sub-minimum copy runs (robustness, LOW)
The encoder never emits runs < 16 bytes, but `apply()` has no minimum-run
check: a crafted patch with 100× 1-byte copy runs decodes fine. Impact is
bounded by the oversized-patch guard (packet must stay < header+size) and
the 8 MiB packet cap — worst case ~1M run iterations per packet, linear
in packet size. A strict decoder could reject runs < 16 except possibly
the final run.

### B10 — Continuing after a failed send desyncs frame identity (LOW)
If the `send` callback throws mid-packet and the integrator keeps feeding
frames instead of closing (against the README contract), the stream
continues with **0 wrong frames painted** but painted frames no longer
track the pushed sequence (7 painted of 8 pushed, latest never painted in
the test). Fail-safe on pixels, broken on liveness/identity.

### B11 — Example viewer can paint a stale bitmap (cosmetic, demo only)
`example/viewer.html` awaits `createImageBitmap` and draws the result even
if a newer frame became `pending` meanwhile. Library-unaffected.

## Verified robust (negative results)

- **Roundtrip fuzz:** 1500 seeded frame pairs × both implementations, zero
  failures — generators include pure-random bytes, dense-FF scans (30%
  0xFF), bit-shifted copies, RST injection, sizes 1…513 around thresholds,
  and mutated corpus frames.
- **Mutation fuzz exception hygiene:** 0/4000 trials threw a non-RangeError;
  no hangs or crashes.
- **Transport tampering:** never paints a wrong frame (0 wrong in tamper run;
  recovery via refresh works whenever the window isn't exhausted — B3).
- **Sequence wrap:** packets crafted at seq `0xFFFFFFFE → 0xFFFFFFFF → 0`
  chain correctly.
- **Exotic JPEG structure:** synthetic frames with permuted SOS table
  selectors and with sampling that contradicts `jpegTables`' comp-1-only
  block count both roundtrip byte-exact (remap safely falls back; encoder
  and decoder derive identical tables from the same header bytes).
- **Scroll padding edges:** 1×1, width < 24, blank frames, `byteOffset`
  views (values identical to offset-0), invalid/huge dimensions →
  `RangeError`, no hangs.
- **Spurious replies:** `reply()` with empty flight/window is a no-op;
  `refresh` with nothing in flight sends nothing (in-protocol refresh —
  always answering a received message — recovers correctly).
- **CPU amplification is linear:** probe-passing-but-unmatchable frames
  cost ~5–18 ms encode at 300 KB vs ~2 ms for a scene cut; dense-FF
  (25%) 367 KB frames encode in ~6 ms. No superlinear blowup found.

## Reproduce

```sh
node bench/gen-corpus.mjs        # if bench/corpus/ is absent
node bench/break-hunt.mjs roundtrip   # 1500 pairs x2 impls
node bench/break-hunt.mjs mutate      # 4000 packet mutations (original)
node bench/break-hunt.mjs transport directed perf
npm test                              # 30/30 on both builds
```
