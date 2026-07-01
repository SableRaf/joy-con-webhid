// p5.js v2 WEBGL demo (instance mode) — two boxes, each rotated by a Joy-Con's
// IMU, plus a 2D HUD overlay showing every button and both analog sticks.
//
// Left Joy-Con  -> blue box  (left),  left analog stick
// Right Joy-Con -> red box   (right), right analog stick
//
// Instance mode avoids any global-mode load-order races: we import p5 and the
// wrapper, then start the sketch ourselves once everything is defined.

import p5 from 'https://cdn.jsdelivr.net/npm/p5@2.0.0/lib/p5.esm.js';
import { JoyCon } from './p5.joycon.js';

// Control-name string constants (the wrapper also exposes these as globals).
const LEFT = 'LEFT';
const RIGHT = 'RIGHT';

const LEFT_BTNS = [
  ['↑', 'BTN_UP'], ['↓', 'BTN_DOWN'], ['←', 'BTN_LEFT'], ['→', 'BTN_RIGHT'],
  ['L', 'BTN_L'], ['ZL', 'BTN_ZL'], ['-', 'BTN_MINUS'],
  ['Cap', 'BTN_CAPTURE'], ['LS', 'BTN_LSTICK'],
];
const RIGHT_BTNS = [
  ['A', 'BTN_A'], ['B', 'BTN_B'], ['X', 'BTN_X'], ['Y', 'BTN_Y'],
  ['R', 'BTN_R'], ['ZR', 'BTN_ZR'], ['+', 'BTN_PLUS'],
  ['Home', 'BTN_HOME'], ['RS', 'BTN_RSTICK'],
];

const sketch = (p) => {
  let joy;
  let hud; // separate 2D buffer, composited with image()

  p.setup = () => {
    p.createCanvas(700, 500, p.WEBGL);
    hud = p.createGraphics(p.width, p.height);
    joy = new JoyCon({ statusLabel: true, debugLogs: true });
    // Expose for the connect button / console poking.
    window.joy = joy;
  };

  p.draw = () => {
    p.background(20);
    p.lights();

    drawBox(joy.getOrientation(LEFT), -170, p.color('#4aa3ff'));
    drawBox(joy.getOrientation(RIGHT), 170, p.color('#ff5a5a'));

    drawHud();
  };

  // Press C to calibrate: first press starts capturing travel bounds while you
  // roll both sticks to their extremes; second press (sticks at rest) finishes
  // and records the centers.
  p.keyPressed = () => {
    if (p.key === 'c' || p.key === 'C') {
      if (joy.isCalibrating()) {
        joy.endCalibration(); // also saves to localStorage
      } else {
        joy.beginCalibration();
      }
    } else if (p.key === 'x' || p.key === 'X') {
      joy.clearCalibration();
    }
  };


  function drawBox(o, xOffset, boxColor) {
    p.push();
    p.translate(xOffset, 0, 0);

    // alpha -> yaw (Y), beta -> pitch (X), gamma -> roll (Z)
    p.rotateY(p.radians(o.alpha));
    p.rotateX(p.radians(o.beta));
    p.rotateZ(p.radians(o.gamma));

    p.noStroke();
    p.fill(boxColor);
    p.box(120);

    p.stroke(255, 70);
    p.noFill();
    p.box(122);
    p.pop();
  }

  // --- 2D HUD overlay, drawn into `hud` then image()'d onto the canvas ---

  function drawHud() {
    hud.clear();
    hud.textFont('monospace');

    drawPanel(20, p.color('#4aa3ff'), LEFT_BTNS, joy.getOrientation(LEFT),
      joy.getAxis('STICK_LX'), joy.getAxis('STICK_LY'), 'LEFT');
    drawPanel(p.width / 2 + 20, p.color('#ff5a5a'), RIGHT_BTNS,
      joy.getOrientation(RIGHT),
      joy.getAxis('STICK_RX'), joy.getAxis('STICK_RY'), 'RIGHT');

    drawCalibrationBanner();

    // Composite. In WEBGL (0,0) is the canvas centre, so offset by half.
    p.push();
    p.resetMatrix();
    p.imageMode(p.CORNER);
    p.image(hud, -p.width / 2, -p.height / 2);
    p.pop();
  }

  function drawCalibrationBanner() {
    const g = hud;
    g.textAlign(g.CENTER, g.TOP);
    if (joy.isCalibrating()) {
      g.fill('#ffd23f');
      g.textSize(16);
      g.text(
        'CALIBRATING — roll both sticks to every extreme, then release ' +
          'and press C',
        p.width / 2,
        16
      );
    } else {
      g.fill(150);
      g.textSize(12);
      g.text(
        'Press C to calibrate the analog sticks · X to reset (saved automatically)',
        p.width / 2,
        16
      );
    }
  }

  function drawPanel(x0, tint, btns, o, ax, ay, title) {
    const g = hud;
    const size = 40;
    const gap = 8;
    const y0 = p.height - 130;

    // Title + live orientation readout.
    g.fill(tint);
    g.textAlign(g.LEFT, g.TOP);
    g.textSize(13);
    g.text(
      `${title}   α ${o.alpha.toFixed(1)}  β ${o.beta.toFixed(1)}  γ ${o.gamma.toFixed(1)}`,
      x0,
      y0 - 26
    );

    // Buttons.
    btns.forEach(([label, ctrl], i) => {
      const col = i % 5;
      const row = Math.floor(i / 5);
      const x = x0 + col * (size + gap);
      const y = y0 + row * (size + gap);

      const on = joy.isPressed(ctrl);
      g.noStroke();
      g.fill(on ? tint : g.color(50));
      g.rect(x, y, size, size, 8);

      g.fill(on ? g.color(0) : g.color(200));
      g.textAlign(g.CENTER, g.CENTER);
      g.textSize(14);
      g.text(label, x + size / 2, y + size / 2);
    });

    // Analog stick: a ring with a dot showing the stick position.
    const stickR = 34;
    const cx = x0 + 3 * (size + gap) + stickR + 20;
    const cy = y0 + size + gap; // aligned with the button block

    g.stroke(tint);
    g.strokeWeight(2);
    g.noFill();
    g.circle(cx, cy, stickR * 2);
    g.line(cx - stickR, cy, cx + stickR, cy);
    g.line(cx, cy - stickR, cx, cy + stickR);

    // Dot. getAxis() already returns calibrated, deadzoned -1..1 values.
    g.noStroke();
    g.fill(tint);
    const nx = p.constrain(ax, -1, 1);
    const ny = p.constrain(ay, -1, 1);
    const dotX = cx + nx * stickR;
    // Packet vertical is already screen-oriented (down = positive), so add.
    const dotY = cy + ny * stickR;
    g.circle(dotX, dotY, 12);

    g.textAlign(g.CENTER, g.TOP);
    g.textSize(11);
    g.text(`${ax.toFixed(2)}, ${ay.toFixed(2)}`, cx, cy + stickR + 6);
  }
};

new p5(sketch);
