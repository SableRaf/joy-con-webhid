# Joy-Con (R) IR camera WebHID spike

## What this is

A standalone proof-of-concept that reads the right Joy-Con's infrared camera
over WebHID and draws frames to a canvas. It's a JavaScript port of the Rust IR
pipeline already in this monorepo (`joy-infrared` + `crates/joycon*`).

**Partially tested against hardware (2026-07-07).** The bring-up handshake runs
and the camera streams. The original "~1s periodic stall" mystery is SOLVED:
IR image transfer over Bluetooth is hard-paced at **one 300-byte fragment per
~15ms connection interval** (jc_toolkit is paced identically), so 160x120
(64 fragments) can never beat ~1fps — use 40x30 (~16.7fps ceiling) for live
streaming. The remaining open issue is resync thrash after BT hiccups; a 1:1
port of jc_toolkit's fragment state machine is in place awaiting verification.
See "Hardware bring-up log" below before touching this. Note: the reference
implementation is now **jc_toolkit's jctool.cpp**, not the Rust crates — the
Rust turned out to diverge from hardware in places (fw-version offset, ack
trailer byte).

## Files

- `ir.js` — all logic (`JoyConIR` class). Uses raw `navigator.hid` directly,
  **not** the built library, because IR needs exclusive control of MCU /
  input-report mode that the library's normal init (`enableStandardFullMode`,
  etc.) would conflict with. No build step required.
- `ir.html` — UI: connect button, resolution picker, canvas, log pane.
- `index.html` — links to `ir.html`.

Run: `cd joy-con-webhid && npm run server`, open `/ir.html`. Chromium only;
Joy-Con (R) (`0x2007`) must be BT-paired at the OS level first.

## Protocol, and where each piece came from

Everything is plain HID output/input reports (maps cleanly to WebHID
`sendReport` + `inputreport` events — no feature reports).

**Bring-up sequence** (`JoyConIR.enableIR`, mirrors `hid.rs::enable_ir`):

1. Subcmd `0x03` → set input report mode `0x31` (StandardFullMCU). Per
   CTCaer's subcmd notes: `0x31` = "NFC/IR mode, pushes large packets @60Hz",
   and the report carries **all-zero IR data until a `0x11` output report with
   subcmd `03 00/01/02/03` is sent** — i.e. the MCU-data request kicks it.
2. Subcmd `0x22` → MCU state **Resume** (`0x01`). Args per CTCaer: `0x00`
   Suspend, `0x01` Resume, `0x02` Resume-for-update. (Earlier notes/code
   mislabeled `0x01` as "Standby" — behavior was always correct, only the name.)
3. Subcmd `0x21` (SetMCUConf) → MCU cmd `0x21`/sub `0x00` → MCU mode IR
4. Request `0x11` (GetMCUStatus, id `0x01`) → read firmware version (must be
   echoed into the IR config commands)
5. SetMCUConf → MCU cmd `0x23`/sub `0x01` → IR sensor reset
6. SetMCUConf → MCU cmd `0x23`/sub `0x04` → write registers (resolution
   `page0:0x2e`, finish `page0:0x07`)
7. SetMCUConf → MCU cmd `0x23`/sub `0x01` → mode ImageTransfer (`0x07`) with
   fragment count

**Packet layouts** (byte offsets derived from the `check_*_layout` tests in
`crates/joycon-sys`):

- Output `0x01`: `[counter][8 rumble][subcmdId][body…]`
- MCU conf body: `[cmdId][subId][35-byte payload][crc8]`, CRC seed = MCU subId
- Output `0x11` (MCURequest): `[counter][8 rumble][reqId][36-byte body][crc8]
  [0xff]`, CRC seed index 0; CRC and the trailing `0xff` byte only for IR-data
  requests (acks/resends). The trailer comes from jc_toolkit (`buf[48] = 0xFF`)
  and from joycon-sys's `MCURequestCRC::_padding_0xff` — which the Rust *sets*
  but then truncates off the wire (`byte_size()` returns 48, cutting the last
  byte). The original port copied that truncation; see bring-up log.
- Input `0x31`: per CTCaer's `bluetooth_hid_notes.md` the NFC/IR MCU data block
  is raw bytes 49–361; WebHID strips the report id, so it starts at **DataView
  48**. Within our reads: MCU report id @48, IR `frag_number` @51, 300-byte
  `img_fragment` @58. (These are the authoritative offsets — the old "Rust
  offset − 1" framing happened to land here but isn't the source of truth.)

**CRC-8** (CCITT poly 0x07): table copied verbatim from `mcu/mod.rs`. Validated
against the Rust known-answer test — `set_registers([finish])` produces `156` in
both. This is the strongest evidence the framing is byte-correct.

**Streaming loop** (`_onInputReport`, mirrors `image.rs::handle`): each `0x31`
report carrying an IRData fragment (MCU id `0x03`) is stored in a 300-byte slot
indexed by `frag_number`, then ACKed via `0x11` so the MCU sends the next
fragment. On the last fragment (`resolution.maxFrag`) the slots are concatenated
into a grayscale buffer and rendered.

## Hardware bring-up log (2026-07-07) — UNSOLVED

Tested against a real Joy-Con (R). **The core problem is not fixed.** This
section is a handover; treat the causal claims as *hypotheses*, not facts — we
may be reasoning from wrong assumptions entirely.

### The symptom

Frames arrive in bursts of ~10 fast frames (~15ms each, ~66 fps) followed by a
single ~1000ms stall, roughly once every ~10 frames. Perceptually: the preview
updates a bunch, then freezes for ~1s, repeat. In the most recent runs it
degraded further to **every** frame taking ~1000ms (steady 1 fps) — it's not
clear what flips it between the two regimes.

### What is CONFIRMED (measured, not inferred)

- ~~The camera itself is fast: individual good frames complete in ~15ms~~
  **RETRACTED — this was a phantom measurement.** Before duplicate-fragment
  detection existed, every repeat of the final fragment re-triggered the
  frame-complete path, so a burst of dup-63 reports read as "10 frames at
  ~15ms each". With dedup + per-frame report counters (attempt 2 diagnostics),
  the true rate is **one fragment per ~15ms BT connection interval, always**
  (160x120: 73-75 reports over ~1.2s per frame; 40x30 best case: 4 frags in
  59-60ms = 16.7fps). No log has ever shown the device exceeding one fragment
  per interval.
- **The transfer rate is protocol-bound, not a bug.** jc_toolkit (source
  fetched and read, `get_raw_ir_image` in jctool.cpp) is paced the same way,
  and its comments name a fallback "high latency mode (30ms per data
  fragment)" that you avoid by replying to every report — implying the normal
  mode is the ~15ms/fragment we observe. Ceilings per resolution over BT:
  40x30 ≈ 16.7fps, 80x60 ≈ 4.2fps, 160x120 ≈ 1fps, 320x240 ≈ 0.26fps.
  **Want framerate → use 40x30**, or use the MCU's processed modes
  (clustering/moments, not implemented here).
- Output reports drain fast (sendReport avg ~1-2ms, max ~15ms): there is no
  OS-side output throttle, so ack backpressure (attempt 2's theory) was wrong.
- **Firmware version offset was wrong** and is now fixed. Real status bytes on
  hardware: `status[48..60] = 01 00 00 00 06 00 1a 05 00 ...`. The fw version is
  `major = byte[52] = 0x06 (6)`, `minor = byte[54] = 0x1a (26)`, `state =
  byte[55] = 0x05 (IR)`. The old code read U16LE at 51/53, which hit padding and
  produced the nonsense `1536.6656`. Now reads `6.26`.
- **The "extra leading byte" mystery is RESOLVED** (was: single-byte reads at
  52/54 don't match "Rust offset − 1"). CTCaer's `bluetooth_hid_notes.md`
  0x31-report table is authoritative: the NFC/IR MCU data block occupies raw
  bytes **49–361** (max 313 bytes). WebHID strips the report id → the block
  starts at **DataView 48**, which is exactly where we read `mcuId`
  (getUint8(48)). There is NO phantom leading byte — the fw fields (mcuId @+0,
  major @+4, minor @+6 within the block) are just the MCU-status struct's own
  internal layout, which differs from the Rust struct the old code mirrored.
  Everything is now consistent with the documented table; nothing left to
  re-derive here.
  - Also confirmed by the same doc: output `0x01` layout (counter @1, rumble
    @2–9, subcmdID @10, body @11+) matches `_sendSubcommand`; and the `0x21`
    subcmd-reply ACK is raw byte 13 / **DataView 12** (MSB=ACK/NACK,
    `& 0x7F`=data type; byte 14 = echoed subcmd). That's the ack we should be
    checking on SetMCUConf but don't yet (see leads).

### Fix attempt 1 (2026-07-07): missing 0xff ack trailer — NOT sufficient

**The IR ack packets were one byte short.** jc_toolkit — the widely-used,
known-good IR capture tool — ends every 0x11 IR-data request with
`buf[47] = crc; buf[48] = 0xFF;` (49 bytes incl. report id, i.e. 48-byte
payload). joycon-sys models that byte (`MCURequestCRC::_padding_0xff`, set to
`0xff` for GetSensorData/GetState) **but truncates it off the write**:
`OutputReport::byte_size()` returns 48 for `RequestMCUData`, cutting the last
byte. So the Rust pipeline never actually sent it either — "mirrors the Rust"
was never the right bar; jc_toolkit is. The OS pads the short report with
`0x00`, so the MCU saw `0x00` where known-good tooling sends `0xff`.

Applied (48-byte payload, `data[47] = 0xff` on IR-data requests) and **tested
on hardware: the stalls persisted** (steady ~1050–1260ms frames with brief
60–106ms frames). Kept anyway since it matches jc_toolkit. The `0xff`
(EmptyAwaitingCmd) handler was also reverted from the unverified `ir_ack(0)`
experiment back to `ir_ack(prevFragmentId)` (matches image.rs / jc_toolkit).

### Fix attempt 2 (2026-07-07, applied, awaiting hardware test): ack backpressure

The post-fix-1 numbers decode cleanly: 1050–1260ms per 160x120 frame is
64 fragments × ~16.5ms = **exactly one fragment per 60Hz input-report tick**,
while the 60ms frames (~1ms/fragment) prove the device can burst many reports
per BT connection event. So the slow regime is the device pacing itself on
something of ours, and the prime suspect is output-report backpressure: the OS
drains roughly ONE output report per BT connection interval (~15ms), but the
old code fired a separate async `sendReport` ack for EVERY fragment. Any burst
therefore built a ~15ms-per-entry queue of stale acks; the device ends up
either waiting behind the queue or receiving acks for long-gone fragments
(which may also explain the EmptyAwaitingCmd reports and dup fragments).

Applied a serialized, coalescing sender + dup detection + per-frame report
counters. **Tested: theory disproven** (send avg was 1-2ms — no throttle), but
the diagnostics were decisive: they exposed the phantom fast frames and the
true one-fragment-per-interval pacing (see CONFIRMED above). Coalescing also
turned out to be actively harmful — after macOS BT hiccups (~1.7s, send max
~24ms) it dropped 38+ queued acks (`coalesced=38`), and the stream then
thrashed for seconds (stable `frags=22 dups=9` cycles for 4-fragment 40x30
frames, ~2.9fps instead of 16.7).

### Fix attempt 3 (2026-07-07, applied, awaiting hardware test): jc_toolkit parity

With the 60Hz-ceiling understood, the remaining REAL framerate bug is the
resync thrash after drops (the `frags=22 dups=9` storms at 40x30). Ported the
fragment state machine 1:1 from jc_toolkit `get_raw_ir_image` (source in
scratchpad; also mirrored at github.com/CTCaer/jc_toolkit, jctool.cpp:1395):

- **Strict 1:1 replies**: every 0x31 report — in-order, dup, out-of-seq,
  Empty (0x00), EmptyAwaitingCmd (0xff) — gets exactly one output report,
  via a FIFO queue with one sendReport in flight (no coalescing). Per
  jc_toolkit, failing to reply to empties triggers the 30ms/frag latency mode.
- **In-order tracking is modulo** (`frag === (prev + 1) % (maxFrag + 1)`),
  replacing the reset-prev-to-0-at-frame-end hack from image.rs.
- **Missed-fragment requests carry the NEXT expected id** (`prev + 1`), are
  sent at most once per gap (missed_packet flag), and are **never sent at
  40x30** (jc_toolkit special-cases `ir_max_frag_no == 0x03`). Our old code
  requested `frag - 1` on every gap and `prev + 1` on every Empty — likely a
  driver of the replay storms.
- **Initial ack-0 kick** right after enabling ImageTransfer.
- **Buffer update time register** (page 0, reg 0x04): 0x2d at 40x30, 0x32
  otherwise (jc_toolkit values; freshness of first fragment, not throughput).
- Frame-complete only fires on the in-order final fragment.

Diagnostics now log `frags/dups/sends/qmax` per slow frame (>100ms) and every
60th frame. Expected result at 40x30: steady ~16.7fps (60ms frames, frags=4,
dups=0), quick recovery after BT hiccups. 160x120 will still be ~1fps — that
is the Bluetooth ceiling, not a bug.

### What is HYPOTHESIS (plausible, unproven, possibly wrong)

- **The firmware fix did NOT fix the stalls.** With `6.26` correctly echoed into
  the IR config commands, the 1s stalls persisted. So the wrong fw value (while
  a real bug) was *not* the cause of the slow frames. Do not assume the config
  echo is the issue.
- **`EmptyAwaitingCmd` (MCU id 0xff) was suspected** because in one run every
  stall was immediately preceded by an `EmptyAwaitingCmd; re-ack N` log line.
  The handler was changed from `ir_ack(prevFragmentId)` (what image.rs does) to
  `ir_ack(0)`. This did NOT resolve the stalls, and a later run stalled with
  almost no `EmptyAwaitingCmd` reports at all — so this correlation may be
  spurious. The `ir_ack(0)` experiment has since been reverted to
  `ir_ack(prevFragmentId)` (see "Current best lead" above): if the acks were
  malformed (missing 0xff trailer), EmptyAwaitingCmd was likely a *symptom* of
  the device rejecting them, not something to work around.
- **`Empty` (0x00) handling** resends `prevFragmentId + 1`; at a frame boundary
  `prevFragmentId` is reset to 0, so this asks for fragment 1 before fragment 0.
  Suspected as a possible desync source but never confirmed.
- **Unexpected reports** `id 0x23` and `id 0x0b` at offset 48 appear once each at
  stream start, then stop (`[46..56] = 00 00 23 00 ...`). Assumed to be harmless
  config-completion echoes (0x23 = ConfigureIR) misread as MCU report ids,
  because our code treats byte[48] of every 0x31 report as an MCU report id even
  during the config handshake. Unconfirmed whether this matters.

### Leads the next dev should chase (updated after attempts 1-3)

Most original leads are RESOLVED: the "~1000ms stall" was 64 fragments ×
15ms/fragment lockstep (not a timeout); resolution testing confirmed the
per-fragment pacing; the IR-data offsets (frag @51, img @58) are implicitly
confirmed by working image decode at multiple resolutions. Remaining:

- **Verify attempt 3 fixes the 40x30 resync storms** (stable `frags=22 dups=9`
  cycles after BT hiccups). If they persist, log the actual fragment-id
  sequence during a storm to see what the device is replaying and compare
  against jc_toolkit's branches.
- **The steady ~9 dups/frame at 160x120** looks like a clock-beat (device
  ~16.6ms fragment tick vs ~15ms BT connection interval slips one repeat every
  ~150ms), i.e. probably not fixable host-side — but confirm it survives
  attempt 3 unchanged before concluding.
- **If more fps is genuinely needed**: implement the MCU's processed IR modes
  (moment/clustering — what Nintendo games use for tracking) instead of full
  image transfer, or accept 40x30.

### Diagnostics currently in the code (remove once solved)

- `BUILD_TIME` + startup `ir.js compiled N ago` line — catches browser cache
  serving stale JS (this bit us repeatedly; `http-server` caches by default, so
  `demo` server script now passes `-c-1`). Bump `BUILD_TIME` on every edit.
- Raw `status[48..60]` hexdump on MCU status reports.
- `⏱ slow frame` log for any frame >50ms.
- Sampled `· unexpected id` log (first 6) with context bytes.

## Processed IR modes (clustering / DPD) — the path past the BT ceiling

Full image transfer is hard-ceilinged by Bluetooth (one 300-byte fragment per
~15ms connection interval → ~1fps at 160x120; see bring-up log). The MCU's
**processed** IR modes sidestep this: the sensor does blob detection on-device
and returns a compact list of clusters in a *single* report per frame, so the
tracker runs at the full ~60Hz input-report tick. This is what Nintendo games
use for pointing/tracking, and it's the real answer to "I want framerate."

**NOT YET IMPLEMENTED here.** Formats below are reverse-engineered by `arpruss`
in CTCaer/jc_toolkit issue #99
(https://github.com/CTCaer/jc_toolkit/issues/99); CTCaer (the tool's author)
could not confirm them from his own notes. Treat as a strong hypothesis to
**verify against hardware**, on unstated firmware. Offsets below are in
**raw-report coordinates (report id included)** — subtract 1 for the WebHID
DataView, which strips the report id. Note the cluster data starts at raw 61 =
**DataView offset 60**, NOT the `58` the image path uses.

Lead for the input-report submode: CTCaer's subcmd `0x03` arg table lists
`0x03` = "Active polling mode for IR camera data. **For specific IR modes**",
distinct from the `0x00` used for image transfer. So the clustering/DPD kick
may want subcmd `0x03` arg `0x03` (or `0x02`) rather than `0x00` — try it when
implementing.

**Clustering mode (`0x06`)** — set via the IR-mode register (page 0, `0x2e`
region / mode selection) instead of ImageTransfer (`0x07`). Report layout:

- raw `[51]` = mode byte (`0x06` = clustering), `[52]` = fragment number
- raw `[59]` ≈ noise level (guessed)
- raw `[61]` onward (DataView `[60]`): a sequence of **16-byte clusters**, each
  8 little-endian `uint16`:
  1. average brightness
  2. number of pixels in cluster
  3. center-of-mass X, in units of **1/64 pixel**
  4. center-of-mass Y, in units of **1/64 pixel**
  5. x start
  6. x end
  7. y start
  8. y end

**DPD mode** — same 16-byte cluster format and start offset, **but an extra
padding byte is inserted after every third cluster** (stride 49 across each
group of 3, not 48). i.e. cluster 0 @61, 1 @77, 2 @93, 3 @110 (=61+49), 4 @126,
5 @142, 6 @159 (=61+98), … `arpruss` only ever observed `0x00` in the pad byte;
it may sometimes carry data.

**Sensitivity / threshold registers** (also from issue #99, trial-and-error):

- **Register `0x121`** (page 1, reg `0x21`) controls the pointing-mode
  threshold: `0` = most sensitive, `7` = least sensitive.
- Other clustering/pointing sensitivity registers were not pinned down; CTCaer
  points at his register maps for leads:
  https://github.com/CTCaer/Nintendo_Switch_Reverse_Engineering/blob/ir-nfc/mcu_ir_registers_map.md
  (also `mcu_ir_notes.md`, `mcu_ir_nfc_notes.md` in the same `ir-nfc` branch).

Watch out (from the same thread): register writes need endianness right on the
register numbers, and you should **check the `0x21` ack** for each SetMCUConf
(ack byte = `0x80 | subcmd reply`, subcmd echoed) and resend on mismatch —
tiny USB-BT adapters drop these under weak signal.

## Other known gaps / next steps

- **Orientation**: the Rust does `rotate90` after `from_raw`; the spike renders
  raw, so the image will look rotated. One-line fix once confirmed.
- **Rendering** is now incremental: each fragment's 300-pixel band is written
  into a retained full-frame `ImageData` and blitted, so the preview fills in
  live rather than appearing all at once. (Earlier we tried per-fragment full
  rebuilds — flickery "scan" — and frame-complete-only redraws — buffered/laggy.)
- **Exposure/gain/LED registers** aren't exposed in the UI yet — the
  register-write path supports them; helpers exist in `ir_register.rs` as a
  reference for values.
- No cleanup on disconnect beyond `disable()` (sends MCU Suspend).
