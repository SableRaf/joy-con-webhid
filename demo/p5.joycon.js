// p5.joycon — a p5.js v2 friendly wrapper around joy-con-webhid.
//
// API inspired by p5.nanokontrol2: create one object, reference controls by
// ALL_CAPS global constants, and define global event callbacks that p5 calls
// for you. Works with p5.js v2 (global mode).
//
//   let joy;
//   function setup() {
//     createCanvas(400, 400);
//     joy = new JoyCon({ statusLabel: true });
//   }
//   function draw() {
//     background(0);
//     let x = map(joy.getAxis(STICK_LX), -1, 1, 0, width);
//     circle(x, height / 2, 40);
//   }
//   function buttonPressed(btn) { if (btn === BTN_A) print('A!'); }

import {
  connectedJoyCons,
  JoyConLeft,
  JoyConRight,
} from './joy-con-webhid.es.js';

// --- Control-name constants, exposed as p5 globals (nanokontrol2 style) ---

const BUTTONS = [
  'BTN_A', 'BTN_B', 'BTN_X', 'BTN_Y',
  'BTN_UP', 'BTN_DOWN', 'BTN_LEFT', 'BTN_RIGHT',
  'BTN_L', 'BTN_R', 'BTN_ZL', 'BTN_ZR',
  'BTN_SL', 'BTN_SR',
  'BTN_MINUS', 'BTN_PLUS', 'BTN_HOME', 'BTN_CAPTURE',
  'BTN_LSTICK', 'BTN_RSTICK',
];

// Map each constant to the field name used in the parsed buttonStatus packet.
const BUTTON_FIELD = {
  BTN_A: 'a', BTN_B: 'b', BTN_X: 'x', BTN_Y: 'y',
  BTN_UP: 'up', BTN_DOWN: 'down', BTN_LEFT: 'left', BTN_RIGHT: 'right',
  BTN_L: 'l', BTN_R: 'r', BTN_ZL: 'zl', BTN_ZR: 'zr',
  BTN_SL: 'sl', BTN_SR: 'sr',
  BTN_MINUS: 'minus', BTN_PLUS: 'plus', BTN_HOME: 'home', BTN_CAPTURE: 'capture',
  BTN_LSTICK: 'leftStick', BTN_RSTICK: 'rightStick',
};

const AXES = [
  'STICK_LX', 'STICK_LY', // left analog stick, normalized -1..1
  'STICK_RX', 'STICK_RY', // right analog stick, normalized -1..1
];

// Orientation (degrees) from the built-in IMU.
const TILTS = ['TILT_ALPHA', 'TILT_BETA', 'TILT_GAMMA'];

// Side constants for reading per-controller IMU orientation.
const SIDES = ['LEFT', 'RIGHT'];

class JoyCon {
  constructor(options = {}) {
    this.debugLogs = options.debugLogs || false;
    this._statusLabel = null;

    this.isConnected = false;
    this.input = null; // last-triggered control name

    // Latest state, keyed by control-name constant.
    this._buttons = {}; // BTN_* -> bool (physical)
    this._toggled = {}; // BTN_* -> bool (latched)
    this._types = {}; // BTN_* -> 'momentary' | 'toggle'
    this._axes = {}; // STICK_* -> raw value from the packet
    // Per-axis calibration: center is the rest value, min/max the travel
    // bounds. Defaults give a sane -1..1 mapping before calibration.
    this._cal = {};
    for (const a of AXES) this._cal[a] = { min: -1, max: 1, center: 0 };
    this._calibrating = false;
    this._calStorageKey = options.calStorageKey || 'p5joycon.calibration';
    this._loadCalibration();
    this._tilt = {}; // TILT_* -> degrees (most recent controller to report)
    // Per-side IMU orientation, so each Joy-Con can drive its own object.
    this._orientation = {
      LEFT: { alpha: 0, beta: 0, gamma: 0 },
      RIGHT: { alpha: 0, beta: 0, gamma: 0 },
    };

    for (const b of BUTTONS) this._types[b] = 'momentary';

    if (options.statusLabel) this.statusLabel(true);
    if (typeof options.onReady === 'function') this._onReady = options.onReady;

    this._install();

    // WebHID requires a user gesture to prompt, so we don't call
    // connectJoyCon() here — the demo's Connect button does that. We just
    // attach any Joy-Cons already granted from a previous session, and our
    // poll loop picks up new ones as they connect.
    connectedJoyCons.forEach((jc) => this._attach(jc));
  }

  _log(...args) {
    if (this.debugLogs) console.log('[p5.joycon]', ...args);
  }

  // Wire into p5's lifecycle so getAxis()/isPressed() see fresh data each frame
  // and so global callbacks (buttonPressed, etc.) fire.
  _install() {
    // Run an rAF loop that stays a step ahead of draw(), so newly connected
    // Joy-Cons are attached and their event listeners are live before the
    // sketch reads state each frame.
    const self = this;
    const loop = () => {
      self._poll();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  _attach(joyCon) {
    if (joyCon._p5Attached) return;
    joyCon._p5Attached = true;
    this.isConnected = true;
    this._updateStatus('Joy-Con connected');
    this._call('deviceConnected');
    if (this._onReady) this._onReady();

    joyCon.addEventListener('hidinput', (event) =>
      this._onPacket(joyCon, event.detail)
    );
  }

  _poll() {
    connectedJoyCons.forEach((jc) => this._attach(jc));
  }

  _onPacket(joyCon, packet) {
    if (!packet || !packet.buttonStatus) return;
    const buttons = packet.buttonStatus;

    // Buttons — detect edges and fire press/release callbacks.
    // Note: the library reports each button only on the packets/side that own
    // it, leaving others `undefined`. Treat `undefined` as "no news" and keep
    // the last known state, otherwise a held button would flash off on every
    // alternate packet that omits it.
    for (const name of BUTTONS) {
      const field = BUTTON_FIELD[name];
      const raw = buttons[field];
      if (raw === undefined) continue;

      const now = !!raw;
      const was = !!this._buttons[name];
      if (now === was) continue;

      this._buttons[name] = now;
      this.input = name;

      if (now) {
        if (this._types[name] === 'toggle') {
          this._toggled[name] = !this._toggled[name];
        }
        this._call('buttonPressed', name);
      } else {
        this._call('buttonReleased', name);
      }
    }

    // Analog sticks. Every packet carries BOTH analogStickLeft and
    // analogStickRight, but a given Joy-Con only has one physical stick — the
    // other parses from unrelated bytes and is garbage. So only trust the
    // stick that belongs to the controller that sent this packet, otherwise
    // the left/right values appear to randomly swap.
    const store = (name, value) => {
      if (Number.isNaN(value)) return;
      this._axes[name] = value;
      // While calibrating, widen this axis's travel bounds.
      if (this._calibrating) {
        const c = this._cal[name];
        if (value < c.min) c.min = value;
        if (value > c.max) c.max = value;
      }
    };
    const setAxis = (xName, yName, stick) => {
      if (!stick) return;
      store(xName, Number(stick.horizontal));
      store(yName, Number(stick.vertical));
    };
    if (joyCon instanceof JoyConLeft) {
      setAxis('STICK_LX', 'STICK_LY', packet.analogStickLeft);
    } else if (joyCon instanceof JoyConRight) {
      setAxis('STICK_RX', 'STICK_RY', packet.analogStickRight);
    } else {
      // Unknown / general controller: trust both.
      setAxis('STICK_LX', 'STICK_LY', packet.analogStickLeft);
      setAxis('STICK_RX', 'STICK_RY', packet.analogStickRight);
    }

    // Orientation (values arrive as strings; coerce to numbers).
    const o = packet.actualOrientation;
    if (o) {
      const alpha = Number(o.alpha);
      const beta = Number(o.beta);
      const gamma = Number(o.gamma);

      this._tilt.TILT_ALPHA = alpha;
      this._tilt.TILT_BETA = beta;
      this._tilt.TILT_GAMMA = gamma;

      // Store per-side so left and right controllers stay independent.
      const side = joyCon instanceof JoyConRight ? 'RIGHT' : 'LEFT';
      this._orientation[side] = { alpha, beta, gamma };
    }

    if (this.debugLogs) this._log('packet', joyCon.device?.productName);
  }

  // Invoke a user-defined global callback if present.
  _call(fnName, arg) {
    const fn = window[fnName];
    if (typeof fn === 'function') fn(arg);
  }

  // --- Read methods (nanokontrol2 style) ---

  isPressed(name) {
    return !!this._buttons[name];
  }

  isToggled(name) {
    return !!this._toggled[name];
  }

  getAxis(name, options = {}) {
    const raw = this._axes[name];
    if (raw === undefined) return options.defaultValue ?? 0;
    if (options.raw) return raw;

    // Map raw value to -1..1 around the calibrated center, so each half of
    // travel (center->min, center->max) is scaled independently.
    const c = this._cal[name];
    let n;
    if (raw >= c.center) {
      const span = c.max - c.center;
      n = span > 0 ? (raw - c.center) / span : 0;
    } else {
      const span = c.center - c.min;
      n = span > 0 ? (raw - c.center) / span : 0;
    }
    n = Math.max(-1, Math.min(1, n));

    // Small deadzone to kill rest jitter.
    const dead = options.deadzone ?? 0.08;
    if (Math.abs(n) < dead) return 0;
    // Rescale so the value leaves the deadzone smoothly.
    return (n - Math.sign(n) * dead) / (1 - dead);
  }

  // --- Stick calibration ---
  //
  // Flow: beginCalibration() -> user rolls the sticks to every extreme ->
  // endCalibration() while sticks are at rest to capture the centers.

  beginCalibration() {
    this._calibrating = true;
    // Seed bounds from the current position so they can only widen.
    for (const a of AXES) {
      const v = this._axes[a] ?? 0;
      this._cal[a] = { min: v, max: v, center: 0 };
    }
  }

  // Call when the sticks have been released to rest. Captures the current
  // value as center and finishes calibration.
  endCalibration() {
    for (const a of AXES) {
      const c = this._cal[a];
      c.center = this._axes[a] ?? 0;
      // Guard against a degenerate range (e.g. an unmoved stick).
      if (c.max - c.min < 0.1) {
        c.min = -1;
        c.max = 1;
        c.center = 0;
      }
    }
    this._calibrating = false;
    this._saveCalibration();
  }

  isCalibrating() {
    return this._calibrating;
  }

  getCalibration() {
    return this._cal;
  }

  // Persist / restore calibration in localStorage so it survives reloads.
  _saveCalibration() {
    try {
      localStorage.setItem(this._calStorageKey, JSON.stringify(this._cal));
    } catch (e) {
      this._log('could not save calibration', e);
    }
  }

  _loadCalibration() {
    try {
      const raw = localStorage.getItem(this._calStorageKey);
      if (!raw) return;
      const saved = JSON.parse(raw);
      for (const a of AXES) {
        const c = saved[a];
        if (
          c &&
          typeof c.min === 'number' &&
          typeof c.max === 'number' &&
          typeof c.center === 'number'
        ) {
          this._cal[a] = { min: c.min, max: c.max, center: c.center };
        }
      }
      this._log('loaded calibration from localStorage');
    } catch (e) {
      this._log('could not load calibration', e);
    }
  }

  // Discard saved calibration and reset to the default -1..1 mapping.
  clearCalibration() {
    for (const a of AXES) this._cal[a] = { min: -1, max: 1, center: 0 };
    try {
      localStorage.removeItem(this._calStorageKey);
    } catch (e) {
      this._log('could not clear calibration', e);
    }
  }

  getTilt(name) {
    return this._tilt[name] ?? 0;
  }

  // Per-controller IMU orientation in degrees: { alpha, beta, gamma }.
  // side is LEFT or RIGHT. Defaults to LEFT.
  getOrientation(side = 'LEFT') {
    return this._orientation[side] || { alpha: 0, beta: 0, gamma: 0 };
  }

  setType(name, type) {
    const names = Array.isArray(name) ? name : [name];
    for (const n of names) {
      if (!BUTTON_FIELD[n]) {
        console.warn(`[p5.joycon] setType: ${n} is not a button`);
        continue;
      }
      if (type !== 'momentary' && type !== 'toggle') {
        console.warn(`[p5.joycon] setType: unknown type ${type}`);
        continue;
      }
      this._types[n] = type;
    }
  }

  setToggled(name, on) {
    const names = Array.isArray(name) ? name : [name];
    for (const n of names) {
      if (this._types[n] !== 'toggle') {
        console.warn(`[p5.joycon] setToggled: ${n} is not a toggle`);
        continue;
      }
      this._toggled[n] = !!on;
    }
  }

  getType(name) {
    if (AXES.includes(name) || TILTS.includes(name)) return 'continuous';
    return this._types[name];
  }

  // Rumble the Joy-Cons (Joy-Con analogue of setLed feedback).
  rumble(strength = 0.5) {
    connectedJoyCons.forEach((jc) => {
      if (typeof jc.rumble === 'function') {
        // low freq, high freq, amplitude
        jc.rumble(160, 320, strength).catch(() => {});
      }
    });
  }

  // --- Status banner ---

  statusLabel(on) {
    if (on) {
      if (!this._statusLabel) {
        const el = document.createElement('div');
        el.style.cssText =
          'position:fixed;top:8px;right:8px;z-index:9999;padding:6px 12px;' +
          'font:13px system-ui,sans-serif;border-radius:6px;color:#fff;' +
          'background:#c0392b;pointer-events:none;';
        el.textContent = 'Joy-Con: not connected';
        document.body.appendChild(el);
        this._statusLabel = el;
      }
      this._statusLabel.style.display = '';
    } else if (this._statusLabel) {
      this._statusLabel.style.display = 'none';
    }
  }

  _updateStatus(text) {
    if (this._statusLabel) {
      this._statusLabel.textContent = text;
      this._statusLabel.style.background = this.isConnected
        ? '#27ae60'
        : '#c0392b';
    }
  }
}

// Expose everything as globals so p5 v2 global-mode sketches can use them.
window.JoyCon = JoyCon;
for (const b of BUTTONS) window[b] = b;
for (const a of AXES) window[a] = a;
for (const t of TILTS) window[t] = t;
for (const s of SIDES) window[s] = s;

// Also export for instance-mode / module sketches.
export { JoyCon, BUTTONS, AXES, TILTS, SIDES };
