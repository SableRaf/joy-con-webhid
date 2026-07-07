// ---------------------------------------------------------------------------
// Joy-Con (R) IR camera spike — minimal WebHID reader
// ---------------------------------------------------------------------------
//
// This is a standalone proof-of-concept that mirrors the IR bring-up sequence
// implemented in the Rust `joycon` crate of this repo:
//
//   - crates/joycon/src/hid.rs        (enable_ir / MCU handshake)
//   - crates/joycon/src/image.rs      (fragment reassembly + ACK loop)
//   - crates/joycon-sys/src/mcu/*.rs  (packet layouts + CRC-8)
//
// It only depends on the raw WebHID API (navigator.hid), NOT on the built
// joy-con-webhid library, because the IR camera needs exclusive control of the
// MCU / input-report mode that the library's normal init would fight with.
//
// STATUS: untested against hardware. Only the Joy-Con (R) (productId 0x2007)
// has an IR camera. Chromium-only (WebHID). Requires the Joy-Con to already be
// paired over Bluetooth at the OS level.
// ---------------------------------------------------------------------------

const log = (...args) => {
  console.log(...args);
  const el = document.querySelector('#log');
  el.textContent += args.join(' ') + '\n';
  el.scrollTop = el.scrollHeight;
};

// Bump this whenever ir.js is edited. Logged at startup as "compiled N ago" so
// a stale (browser-cached) copy is obvious — if it says hours ago, hard-reload.
const BUILD_TIME = '2026-07-07T22:05:00Z';

const humanAge = (iso) => {
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  const units = [
    ['day', 86400],
    ['hour', 3600],
    ['min', 60],
    ['sec', 1],
  ];
  for (const [name, size] of units) {
    if (secs >= size || name === 'sec') {
      const n = Math.floor(secs / size);
      return `${n} ${name}${n === 1 ? '' : 's'} ago`;
    }
  }
};

log(`ir.js compiled ${humanAge(BUILD_TIME)} (${BUILD_TIME})`);

// ---------------------------------------------------------------------------
// CRC-8 (CCITT, poly 0x07) lookup table.
// Copied verbatim from crates/joycon-sys/src/mcu/mod.rs (MCU_CRC8_TABLE).
// ---------------------------------------------------------------------------
// prettier-ignore
const CRC8_TABLE = [
  0x00, 0x07, 0x0E, 0x09, 0x1C, 0x1B, 0x12, 0x15, 0x38, 0x3F, 0x36, 0x31, 0x24, 0x23, 0x2A, 0x2D,
  0x70, 0x77, 0x7E, 0x79, 0x6C, 0x6B, 0x62, 0x65, 0x48, 0x4F, 0x46, 0x41, 0x54, 0x53, 0x5A, 0x5D,
  0xE0, 0xE7, 0xEE, 0xE9, 0xFC, 0xFB, 0xF2, 0xF5, 0xD8, 0xDF, 0xD6, 0xD1, 0xC4, 0xC3, 0xCA, 0xCD,
  0x90, 0x97, 0x9E, 0x99, 0x8C, 0x8B, 0x82, 0x85, 0xA8, 0xAF, 0xA6, 0xA1, 0xB4, 0xB3, 0xBA, 0xBD,
  0xC7, 0xC0, 0xC9, 0xCE, 0xDB, 0xDC, 0xD5, 0xD2, 0xFF, 0xF8, 0xF1, 0xF6, 0xE3, 0xE4, 0xED, 0xEA,
  0xB7, 0xB0, 0xB9, 0xBE, 0xAB, 0xAC, 0xA5, 0xA2, 0x8F, 0x88, 0x81, 0x86, 0x93, 0x94, 0x9D, 0x9A,
  0x27, 0x20, 0x29, 0x2E, 0x3B, 0x3C, 0x35, 0x32, 0x1F, 0x18, 0x11, 0x16, 0x03, 0x04, 0x0D, 0x0A,
  0x57, 0x50, 0x59, 0x5E, 0x4B, 0x4C, 0x45, 0x42, 0x6F, 0x68, 0x61, 0x66, 0x73, 0x74, 0x7D, 0x7A,
  0x89, 0x8E, 0x87, 0x80, 0x95, 0x92, 0x9B, 0x9C, 0xB1, 0xB6, 0xBF, 0xB8, 0xAD, 0xAA, 0xA3, 0xA4,
  0xF9, 0xFE, 0xF7, 0xF0, 0xE5, 0xE2, 0xEB, 0xEC, 0xC1, 0xC6, 0xCF, 0xC8, 0xDD, 0xDA, 0xD3, 0xD4,
  0x69, 0x6E, 0x67, 0x60, 0x75, 0x72, 0x7B, 0x7C, 0x51, 0x56, 0x5F, 0x58, 0x4D, 0x4A, 0x43, 0x44,
  0x19, 0x1E, 0x17, 0x10, 0x05, 0x02, 0x0B, 0x0C, 0x21, 0x26, 0x2F, 0x28, 0x3D, 0x3A, 0x33, 0x34,
  0x4E, 0x49, 0x40, 0x47, 0x52, 0x55, 0x5C, 0x5B, 0x76, 0x71, 0x78, 0x7F, 0x6A, 0x6D, 0x64, 0x63,
  0x3E, 0x39, 0x30, 0x37, 0x22, 0x25, 0x2C, 0x2B, 0x06, 0x01, 0x08, 0x0F, 0x1A, 0x1D, 0x14, 0x13,
  0xAE, 0xA9, 0xA0, 0xA7, 0xB2, 0xB5, 0xBC, 0xBB, 0x96, 0x91, 0x98, 0x9F, 0x8A, 0x8D, 0x84, 0x83,
  0xDE, 0xD9, 0xD0, 0xD7, 0xC2, 0xC5, 0xCC, 0xCB, 0xE6, 0xE1, 0xE8, 0xEF, 0xFA, 0xFD, 0xF4, 0xF3,
];

// crc = TABLE[seedIndex]; then folded over `bytes` (mcu/mod.rs::compute_crc8).
const mcuCrc8 = (seedIndex, bytes) => {
  let crc = CRC8_TABLE[seedIndex];
  for (const b of bytes) {
    crc = CRC8_TABLE[(crc ^ b) & 0xff];
  }
  return crc;
};

// Resolution register values + max fragment id (mcu/ir_register.rs::Resolution).
const RESOLUTIONS = {
  '320x240': { reg: 0x00, maxFrag: 0xff, width: 320, height: 240 },
  '160x120': { reg: 0x50, maxFrag: 0x3f, width: 160, height: 120 },
  '80x60': { reg: 0x64, maxFrag: 0x0f, width: 80, height: 60 },
  '40x30': { reg: 0x69, maxFrag: 0x03, width: 40, height: 30 },
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

class JoyConIR {
  constructor(device) {
    this.device = device;
    this.packetCounter = 0;
    this.resolution = RESOLUTIONS['160x120'];
    // One 300-byte slot per possible fragment id (image.rs buffer).
    this.fragments = Array.from({ length: 256 }, () => new Uint8Array(300));
    this.fwVersion = { major: 0, minor: 0 };
    this.streaming = false;
    this.prevFragmentId = 0; // last fragment id seen (image.rs prev_fragment_id)
    this.onFragment = null; // callback(fragment[300], fragId, resolution) — per band
    this.onFrame = null; // callback() — once per completed frame
    this._mcuWaiters = [];
    this._boundInput = this._onInputReport.bind(this);
    // Serialized FIFO send queue (see _pumpSends).
    this._sendQueue = [];
    this._sendBusy = false;
    // Missed-fragment bookkeeping (jc_toolkit get_raw_ir_image).
    this._missedPacket = false;
    this._missedPacketNo = -1;
    this._diag = this._freshDiag();
  }

  _freshDiag() {
    return { frags: 0, dups: 0, sends: 0, qmax: 0, sendMs: 0, maxSendMs: 0 };
  }

  async open() {
    if (!this.device.opened) {
      await this.device.open();
    }
    this.device.addEventListener('inputreport', this._boundInput);
  }

  // -- low level writers -----------------------------------------------------

  _nextCounter() {
    const c = this.packetCounter;
    this.packetCounter = (this.packetCounter + 1) & 0x0f;
    return c;
  }

  // Output report 0x01: rumble + subcommand (output/report.rs RumbleAndSubcmd).
  // Layout of the data payload (report id 0x01 handled by sendReport):
  //   [0]   packet counter
  //   [1-8] neutral rumble
  //   [9]   subcommand id
  //   [10-] subcommand body
  async _sendSubcommand(subcmdId, body = []) {
    const data = new Uint8Array(48);
    data[0] = this._nextCounter();
    data.set([0x00, 0x01, 0x40, 0x40, 0x00, 0x01, 0x40, 0x40], 1); // neutral rumble
    data[9] = subcmdId;
    data.set(body, 10);
    await this.device.sendReport(0x01, data);
  }

  // MCU configuration command, carried inside subcommand 0x21 (SetMCUConf).
  // MCUCommand = cmd_id, subcmd_id, 35-byte payload, crc  (mcu/mod.rs).
  //   data[9]  = 0x21 (SetMCUConf)
  //   data[10] = mcu cmd id      (0x21 ConfigureMCU / 0x23 ConfigureIR)
  //   data[11] = mcu subcmd id   (0 SetMCUMode / 1 SetIRMode / 4 WriteIRRegisters)
  //   data[12..47] = 35-byte payload
  //   data[47] = crc8 over payload, seeded with the mcu subcmd id
  async _sendMcuConf(mcuCmdId, mcuSubId, payload) {
    const body = new Uint8Array(38); // subcmd body region (data[9..47])
    body[0] = mcuCmdId;
    body[1] = mcuSubId;
    const payloadRegion = new Uint8Array(35);
    payloadRegion.set(payload, 0);
    body.set(payloadRegion, 2);
    body[37] = mcuCrc8(mcuSubId, payloadRegion);
    await this._sendSubcommand(0x21, body);
  }

  // MCU data request, output report 0x11 (RequestMCUData / MCURequest).
  //   data[9]      = mcu request id (1 GetMCUStatus, 3 GetIRData)
  //   data[10..45] = 36-byte request body (union)
  //   data[46]     = crc8 over the 36-byte body (only for IR data requests)
  //   data[47]     = 0xff trailer for IR sensor-data requests (acks/resends)
  //
  // The 0xff trailer matters: jc_toolkit (known-good) sends it on every IR ack
  // (`buf[48] = 0xFF`), and joycon-sys models it (MCURequestCRC::_padding_0xff)
  // but truncates it off the write via byte_size() == 48 — a Rust bug this port
  // originally copied. Without it the OS zero-pads the report and the device
  // sees 0x00 in a byte known-good tooling sets to 0xff.
  async _sendMcuRequest(mcuReqId, body = [], withCrc = false) {
    const data = new Uint8Array(48);
    data[0] = this._nextCounter();
    data.set([0x00, 0x01, 0x40, 0x40, 0x00, 0x01, 0x40, 0x40], 1);
    data[9] = mcuReqId;
    const region = new Uint8Array(36);
    region.set(body, 0);
    data.set(region, 10);
    if (withCrc) {
      data[46] = mcuCrc8(0, region);
      data[47] = 0xff;
    }
    await this.device.sendReport(0x11, data);
  }

  // -- serialized 1:1 ack sender ----------------------------------------------
  //
  // ACK / missed-packet request bodies are GetIRData requests (id 3) with an
  // IRAckRequestPacket:
  //   region[0] = IRRequestId::GetSensorData (0)
  //   region[1] = packet_missing (0/1)
  //   region[2] = missed_packet_id (jc_toolkit: the NEXT expected fragment)
  //   region[3] = ack_packet_id
  //
  // jc_toolkit replies to EVERY 0x31 report — fragments, dups, empties — with
  // exactly one output report; per its comments, failing to ack empties makes
  // the MCU fall back to "high latency mode (30ms per data fragment)". WebHID
  // sendReport is async, so we keep the 1:1 discipline via a FIFO queue with
  // at most one send in flight (measured drain is ~1-2ms per send, far faster
  // than the ~15ms/fragment arrival rate, so the queue stays near-empty).

  _queueAck(fragId) {
    this._queueSend([0x00, 0x00, 0x00, fragId]);
  }

  // "Missed packet" request. Per jc_toolkit: you send what the NEXT fragment
  // number will be (prev + 1), not the id of the fragment that was missed.
  _queueMissed(nextFragId) {
    this._queueSend([0x00, 0x01, nextFragId, 0x00]);
  }

  _queueSend(body) {
    this._sendQueue.push(body);
    this._diag.qmax = Math.max(this._diag.qmax, this._sendQueue.length);
    this._pumpSends();
  }

  async _pumpSends() {
    if (this._sendBusy) {
      return;
    }
    this._sendBusy = true;
    try {
      while (this._sendQueue.length) {
        const body = this._sendQueue.shift();
        const t0 = performance.now();
        try {
          await this._sendMcuRequest(0x03, body, true);
        } catch (err) {
          log('  ! sendReport failed:', err.message);
          break;
        }
        const dt = performance.now() - t0;
        this._diag.sends++;
        this._diag.sendMs += dt;
        this._diag.maxSendMs = Math.max(this._diag.maxSendMs, dt);
      }
    } finally {
      this._sendBusy = false;
    }
  }

  // -- MCU status waiter -----------------------------------------------------

  // Resolve once an MCU report matching `predicate(mcuId, dataView)` arrives.
  _waitForMcu(predicate, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      this._mcuWaiters.push(waiter);
      setTimeout(() => {
        const i = this._mcuWaiters.indexOf(waiter);
        if (i >= 0) {
          this._mcuWaiters.splice(i, 1);
          reject(new Error('timeout waiting for MCU report'));
        }
      }, timeoutMs);
    });
  }

  // -- bring-up sequence (hid.rs::enable_ir) ---------------------------------

  async enableIR(resolutionKey = '160x120') {
    this.resolution = RESOLUTIONS[resolutionKey];
    this.prevFragmentId = 0;
    this._sendQueue = [];
    this._missedPacket = false;
    this._missedPacketNo = -1;
    this._frameStartT = null;
    this._frameLogCount = 0;
    this._diag = this._freshDiag();

    log('› set input report mode 0x31 (StandardFullMCU)');
    await this._sendSubcommand(0x03, [0x31]);
    await delay(100);

    // Subcmd 0x22 arg: 0x00=Suspend, 0x01=Resume, 0x02=Resume-for-update
    // (CTCaer bluetooth_hid_subcommands_notes). We want Resume here; the old
    // "Standby" label was wrong (disable() sends 0x00=Suspend, correctly).
    log('› set MCU state Resume');
    await this._sendSubcommand(0x22, [0x01]);
    await delay(200);

    log('› set MCU mode IR');
    await this._sendMcuConf(0x21, 0x00, [0x05]); // ConfigureMCU / SetMCUMode / IR
    await delay(200);

    log('› query MCU status for firmware version');
    await this._pollMcuStatus();
    log(
      `  firmware ${this.fwVersion.major}.${this.fwVersion.minor}` +
        ' (echoed back to configure IR)'
    );

    const fw = [
      this.fwVersion.major & 0xff,
      (this.fwVersion.major >> 8) & 0xff,
      this.fwVersion.minor & 0xff,
      (this.fwVersion.minor >> 8) & 0xff,
    ];

    log('› IR sensor reset (ConfigureIR / SetIRMode = IRSensorReset)');
    await this._sendMcuConf(0x23, 0x01, [0x00, 0x00, ...fw]);
    await delay(200);

    log(`› write registers: resolution ${resolutionKey} + buffer update + finish`);
    // Registers: [page, offset, value] (ir_register.rs Address table)
    //   resolution    -> page 0, offset 0x2e
    //   buffer update -> page 0, offset 0x04 (jc_toolkit: default 0x32; 0x2d
    //                    for 40x30 so the first fragment has the fresh frame)
    //   finish        -> page 0, offset 0x07, value 1 (must be last — without
    //                    it the register changes have no effect)
    const bufUpdateTime = this.resolution.reg === 0x69 ? 0x2d : 0x32;
    await this._sendMcuConf(0x23, 0x04, [
      0x03, // number of registers
      0x00, 0x2e, this.resolution.reg,
      0x00, 0x04, bufUpdateTime,
      0x00, 0x07, 0x01,
    ]);
    await delay(200);

    log('› enable image transfer (ConfigureIR / SetIRMode = ImageTransfer)');
    await this._sendMcuConf(0x23, 0x01, [
      0x07, // MCUIRMode::ImageTransfer
      this.resolution.maxFrag, // number of fragments per frame
      ...fw,
    ]);

    this.streaming = true;
    // First ack (jc_toolkit sends ack 0 right after enabling image transfer
    // to kick the stream without waiting for the device to push).
    this._queueAck(0);
    log('✓ IR streaming started');
  }

  async _pollMcuStatus(attempts = 10) {
    for (let i = 0; i < attempts; i++) {
      await this._sendMcuRequest(0x01); // GetMCUStatus (no crc, like the Rust)
      try {
        await this._waitForMcu((id) => id === 0x01, 300);
        return;
      } catch {
        // retry
      }
    }
    log('  (no MCU status received — continuing with fw 0.0)');
  }

  // -- input report handling (jc_toolkit get_raw_ir_image) -------------------

  _storeFragment(d, frag) {
    const out = this.fragments[frag];
    for (let i = 0; i < 300; i++) {
      out[i] = d.getUint8(58 + i);
    }
    // Draw this fragment's band into the retained canvas immediately, so the
    // image updates live as bands stream in — no waiting for a full frame.
    if (this.onFragment) {
      this.onFragment(out, frag, this.resolution);
    }
  }

  _frameComplete() {
    // --- timing diagnostic (temporary): per-frame stats. frags/dups are
    // input reports seen; sends/qmax show how the ack queue behaved; send
    // latency tells us how fast output reports actually drain. ---
    const now = performance.now();
    const g = this._diag;
    this._frameLogCount++;
    if (
      this._frameStartT != null &&
      (now - this._frameStartT > 100 || this._frameLogCount % 60 === 0)
    ) {
      const dt = now - this._frameStartT;
      const avgSend = g.sends ? (g.sendMs / g.sends).toFixed(1) : '-';
      log(
        `  ⏱ frame ${dt.toFixed(0)}ms (${(1000 / dt).toFixed(1)} fps) ` +
          `frags=${g.frags} dups=${g.dups} sends=${g.sends} ` +
          `qmax=${g.qmax} send avg=${avgSend}ms max=${g.maxSendMs.toFixed(1)}ms`
      );
    }
    this._frameStartT = now;
    this._diag = this._freshDiag();
    if (this.onFrame) {
      this.onFrame();
    }
  }

  _onInputReport(event) {
    if (event.reportId !== 0x31) {
      return;
    }
    const d = event.data; // DataView, report id already stripped
    const mcuId = d.getUint8(48); // MCUReport.id

    // Notify any status waiters.
    if (this._mcuWaiters.length) {
      for (let i = this._mcuWaiters.length - 1; i >= 0; i--) {
        if (this._mcuWaiters[i].predicate(mcuId, d)) {
          const w = this._mcuWaiters.splice(i, 1)[0];
          w.resolve(d);
        }
      }
    }

    if (mcuId === 0x01) {
      // MCUStatus. Confirmed layout on hardware:
      //   status[48..60] = 01 00 00 00 06 00 1a 05 00 ...
      //   [48]      MCU report id (0x01)
      //   [49,50]   _unknown
      //   [51]      0x00 padding
      //   [52]      fw_major_version  -> 0x06 = 6
      //   [53]      0x00 padding
      //   [54]      fw_minor_version  -> 0x1a = 26
      //   [55]      state (MCUMode; 0x05 = IR)
      // The versions are single bytes here (major @52, minor @54), NOT the
      // U16LE-at-51/53 the naive Rust-offset math suggested — that read the
      // padding byte and produced 1536/6656.
      this.fwVersion.major = d.getUint8(52);
      this.fwVersion.minor = d.getUint8(54);
      return;
    }

    if (mcuId === 0x03 && this.streaming) {
      // IRData: frag_number @51, img_fragment (300 bytes) @58.
      // Fragment state machine ported from jc_toolkit get_raw_ir_image().
      const frag = d.getUint8(51);
      const maxFrag = this.resolution.maxFrag;
      const prev = this.prevFragmentId;
      this._diag.frags++;

      if (frag === (prev + 1) % (maxFrag + 1)) {
        // In-order fragment: ack it, store it, render it.
        this.prevFragmentId = frag;
        this._queueAck(frag);
        this._storeFragment(d, frag);
        if (frag === maxFrag) {
          this._frameComplete();
        }
      } else if (frag !== 0 || prev !== 0) {
        if (frag === prev) {
          // Repeat of the last fragment (our ack was late/lost): re-ack,
          // don't re-store, don't count a frame.
          this._diag.dups++;
          this._queueAck(frag);
          this._missedPacket = false;
        } else if (this._missedPacketNo !== frag && !this._missedPacket) {
          if (maxFrag !== 0x03) {
            // Missed fragment(s): request a resend (once — guarded by
            // _missedPacket), still store + advance past the one we got.
            this._queueMissed(prev + 1);
            this._storeFragment(d, frag);
            this.prevFragmentId = frag;
            this._missedPacketNo = frag - 1;
            this._missedPacket = true;
          } else {
            // 40x30: jc_toolkit explicitly never requests missed fragments
            // at this resolution — just ack and move on.
            this._queueAck(frag);
            this._storeFragment(d, frag);
            this.prevFragmentId = frag;
          }
        } else if (this._missedPacketNo === frag) {
          // The fragment we requested arrived.
          this._queueAck(frag);
          this._storeFragment(d, frag);
          this.prevFragmentId = frag;
          this._missedPacket = false;
        } else {
          // Out-of-sequence repeat: just ack.
          this._diag.dups++;
          this._queueAck(frag);
        }
      } else {
        // Streaming start (frag 0, prev 0): ack + store.
        this._queueAck(frag);
        this._storeFragment(d, frag);
        this.prevFragmentId = 0;
      }
    } else if (mcuId === 0x00) {
      // Empty: request the next expected fragment (jc_toolkit). Replying to
      // every empty report keeps the MCU out of 30ms/fragment latency mode.
      this._queueMissed(this.prevFragmentId + 1);
    } else if (mcuId === 0xff) {
      // EmptyAwaitingCmd: re-ack the last fragment (jc_toolkit / image.rs).
      this._queueAck(this.prevFragmentId);
    } else if (this.streaming) {
      // Sample a few of these with context bytes so we can identify what these
      // reports actually are (id read at offset 48 may not be an MCU report id
      // if the device hasn't fully entered streaming yet).
      this._unexpected = (this._unexpected || 0) + 1;
      if (this._unexpected <= 6) {
        const hex = [];
        for (let i = 46; i < 56; i++) {
          hex.push(d.getUint8(i).toString(16).padStart(2, '0'));
        }
        log(`  · unexpected id 0x${mcuId.toString(16)} @48; [46..56] ${hex.join(' ')}`);
      }
    }
  }

  async disable() {
    this.streaming = false;
    await this._sendSubcommand(0x22, [0x00]); // MCU state Suspend
    log('✓ IR disabled');
  }
}

// ---------------------------------------------------------------------------
// UI wiring
// ---------------------------------------------------------------------------

let joyCon = null;
const canvas = document.querySelector('#view');
const ctx = canvas.getContext('2d');
let frameCount = 0;

// Persistent full-frame ImageData. Each fragment updates only its own 300
// pixels in place, then we blit the whole (small) buffer. This keeps previously
// received bands on screen, so the preview fills in live as bands stream in
// rather than appearing all at once after a frame completes.
let frameImage = null;

const renderFragment = (fragment, frag, resolution) => {
  const { width, height } = resolution;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    frameImage = ctx.createImageData(width, height);
  }
  const start = frag * 300; // first pixel index this fragment covers
  const data = frameImage.data;
  for (let i = 0; i < 300; i++) {
    const o = (start + i) * 4;
    const v = fragment[i];
    data[o] = v;
    data[o + 1] = v;
    data[o + 2] = v;
    data[o + 3] = 255;
  }
  ctx.putImageData(frameImage, 0, 0);
};

// One completed frame = the final fragment of the frame arrived.
const onFrame = () => {
  frameCount++;
  document.querySelector('#frames').textContent = String(frameCount);
};

document.querySelector('#connect').addEventListener('click', async () => {
  try {
    const [device] = await navigator.hid.requestDevice({
      filters: [{ vendorId: 0x057e, productId: 0x2007 }], // Joy-Con (R)
    });
    if (!device) {
      return;
    }
    log(`connected: ${device.productName} (0x${device.productId.toString(16)})`);
    joyCon = new JoyConIR(device);
    joyCon.onFragment = renderFragment;
    joyCon.onFrame = onFrame;
    await joyCon.open();
    document.querySelector('#start').disabled = false;
    document.querySelector('#stop').disabled = false;
  } catch (err) {
    log('error:', err.message);
  }
});

document.querySelector('#start').addEventListener('click', async () => {
  if (!joyCon) {
    return;
  }
  frameCount = 0;
  const resolution = document.querySelector('#resolution').value;
  try {
    await joyCon.enableIR(resolution);
  } catch (err) {
    log('error:', err.message);
  }
});

document.querySelector('#stop').addEventListener('click', async () => {
  if (joyCon) {
    await joyCon.disable();
  }
});

if (!('hid' in navigator)) {
  log('WebHID is not available in this browser. Use Chrome/Edge over HTTPS or localhost.');
}
