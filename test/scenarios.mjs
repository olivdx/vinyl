// Engine scenarios shared by the engine tests (golden, and later the JS/WASM parity tests).
import { makeRecord, CLEAN } from './lib.mjs';
import { DEFAULT_CONDITION } from '../public/vinyl/src/press.js';
import { FIELDS } from '../public/vinyl/src/engine.js';
import { alphaForRadius, grooveRadius, stylusXY, ALPHA_REST, R_LEADIN } from '../public/vinyl/src/geometry.js';

const TAU = 2 * Math.PI, BLOCK = 128, FS = 48000;

// Records by kind, built on first use and shared: the engine never writes to a record.
const tones = (f, g) => (t) => [0.3 * Math.sin(TAU * f * t) + 0.1 * Math.sin(TAU * 7000 * t), 0.2 * Math.sin(TAU * g * t)];
const KINDS = {
  clean: () => makeRecord(tones(440, 3000), 4, FS, CLEAN),
  pressed: () => makeRecord(tones(440, 3000), 4, FS, DEFAULT_CONDITION),
  other: () => makeRecord(tones(1000, 150), 4, FS, DEFAULT_CONDITION),
  long: () => makeRecord(tones(440, 3000), 4.42, FS, DEFAULT_CONDITION),   // its walls end just before a groove block does
};
const records = {};
export const getRecord = (kind) => (records[kind] ??= KINDS[kind]());

// --- set-up helpers ---
const spin = (e) => { e.setMotor(true); e.wp = e.wSet; };
const radius = (e, theta) => grooveRadius(e.rec.rTab, theta) - 20e-6;   // just inside the groove at that angle
const arm = (e, r, z) => { e.al = alphaForRadius(r); e.zb = z; e.zcue = z; };
// put the needle down at radius r with the platter turned so that it lands at groove angle theta
const dropAt = (e, r, theta) => { const [x, y] = stylusXY(alphaForRadius(r)); arm(e, r, 0.1e-3); e.cueUp = false; e.thp = theta - Math.atan2(y, x); };
const playing = (e) => { spin(e); arm(e, radius(e, e.rec.tracks[0].theta0 + TAU), 0.1e-3); e.cueUp = false; };
const every = (from, to, f) => { const at = {}; for (let i = from; i < to; i++) at[i] = f; return at; };

// { name, fs, stylus, record: kind or null, blocks, start?(e, ctx), at?: { [block]: (e, ctx) } }
// `start` runs once after the record is on, `at[i]` before block i; ctx = { record(kind) }.
const sc = (name, blocks, o) => ({ name, fs: FS, stylus: 'elliptical', record: 'pressed', blocks, start: playing, ...o });

export const SCENARIOS = [
  ...['conical', 'elliptical', 'microline'].flatMap((stylus) => [44100, 48000, 96000].flatMap((fs) => ['clean', 'pressed'].map((record) =>
    sc(`track-${stylus}-${fs}-${record}`, Math.round(fs / BLOCK), { fs, stylus, record })))),
  sc('needle-drop', 375, {
    start: (e) => { spin(e); arm(e, radius(e, e.rec.tracks[0].theta0 + 2.5 * TAU), 0.6e-3); },   // the lifted arm drifts outwards
    at: { 10: (e) => e.setCue(false) },
  }),
  sc('scratch', 600, {
    at: {
      60: (e) => e.platterHand(true),
      ...every(61, 210, (e) => e.platterMove(-0.01)),
      ...every(210, 360, (e) => e.platterMove(0.02)),
      360: (e) => e.platterHand(false),
    },
  }),
  sc('bump-light', 375, { at: { 75: (e) => e.bump(1) } }),
  sc('bump-hard', 450, { at: { 75: (e) => e.bump(6) } }),
  sc('low-vtf', 450, { at: { 40: (e) => e.setVtf(0.25) } }),
  sc('cue-to', 750, { at: { 20: (e) => e.cueTo(alphaForRadius(radius(e, e.rec.tracks[0].theta0 + 1.8 * TAU))) } }),
  // the platter is turned so that the needle lands half a radian before the end of the locked groove
  sc('run-out', 450, {
    start: (e) => { spin(e); dropAt(e, e.rec.rTab[e.rec.rTab.length - 1], e.rec.thetaEnd - 0.5); },
  }),
  // as run-out, then the groove count is put three revolutions ahead, so that the loop has to take several off at once
  sc('run-out-skip', 300, {
    start: (e) => { spin(e); dropAt(e, e.rec.rTab[e.rec.rTab.length - 1], e.rec.thetaEnd - 0.5); },
    at: { 150: (e) => { e.gn += 3; } },
  }),
  sc('motor-off', 375, { at: { 60: (e) => e.setMotor(false) } }),
  sc('brake', 375, { at: { 60: (e) => { e.setMotor(false); e.setBrake(true); } } }),
  sc('no-record', 375, { record: null, start: (e) => { spin(e); arm(e, 0.1, 0.1e-3); e.cueUp = false; } }),
  sc('record-change', 450, { at: { 150: (e, ctx) => e.setRecord(ctx.record('other')) } }),
  sc('stylus-change', 450, { at: { 120: (e) => e.setStylus('conical'), 270: (e) => e.setStylus('microline') } }),
  // the remaining controls: 45 rpm, the settings of set(), then fingers on the headshell
  sc('controls', 875, {
    at: {
      30: (e) => e.setSpeed(45),
      150: (e) => e.set({ volume: 0.5, hum: 1, rumble: 3, flutter: 4, antiskate: 0, capacitance: 400, vtf: 2.5 }),
      300: (e) => e.hand(true, alphaForRadius(radius(e, e.rec.tracks[0].theta0 + 2.5 * TAU))),
      450: (e) => e.hand(false),
    },
  }),
  // the arm goes back to its rest on its own, and stops there
  sc('cue-rest', 1500, { at: { 20: (e) => e.cueTo(ALPHA_REST) } }),
  // cued to where it is, and nudged sideways as it gets to the top: on the spot, but still moving, is not yet arrived
  sc('cue-nudged', 600, { at: { 20: (e) => e.cueTo(e.al), ...every(21, 300, (e) => { if (e.auto === 1 && e.zb > 4.3e-3) e.ald = 0.01; }) } }),
  // from the parked state of a new engine: spin up and auto-cue to the lead-in
  sc('cue-lead-in', 3000, { start: (e) => { e.setMotor(true); e.cueTo(alphaForRadius(R_LEADIN - 0.0012)); } }),
  // lowered past the rim, the arm rides on the ramp
  sc('rim-drop', 375, { start: (e) => { spin(e); arm(e, 0.1515, 2e-3); e.cueUp = false; } }),
  // The lead-in groove starts at angle 0: play inside it (reading the groove block that shares a cache slot with the
  // one before the start), then go back and land just before the start, a touch outwards to meet the off-centre disc.
  sc('groove-start', 450, {
    start: (e) => { spin(e); dropAt(e, radius(e, 2.34), 1.8); },
    at: { 90: (e) => { dropAt(e, R_LEADIN - 25e-6, -0.3); e.hcP = 1; } },
  }),
  // a hand throws the platter past any real speed: the guard fires, and again for as long as the hand holds
  sc('runaway', 375, { at: { 30: (e) => { e.platterHand(true); e.platterMove(3); }, 120: (e) => e.platterHand(false) } }),
  // end stops of the arm: inwards with nothing to hold it; outwards and up, thrown by the hand against the rim
  sc('stop-inner', 4000, { record: null, start: (e) => { spin(e); e.setAntiskate(0); arm(e, 0.055, 0.1e-3); e.cueUp = false; } }),
  sc('stop-outer', 750, { at: { 40: (e) => e.hand(true, ALPHA_REST), 500: (e) => e.hand(false), 600: (e) => { e.al = ALPHA_REST + 0.01; } } }),
  // vertical travel: thrown far above, then far below, where the needle digs so hard into the disc that the guard fires
  sc('stop-vertical', 375, { at: { 50: (e) => { e.zb = 1; }, 200: (e) => { e.zb = -0.01; } } }),
  // numerical blow-up guard: it lifts the arm and resets the tip (and a NaN stops the platter); then the needle goes down again
  ...[['xi', 1], ['al', NaN], ['ze', 1], ['zb', NaN]].map(([k, v]) => sc(`blowup-${k}`, 375, { at: { 100: (e) => { e[k] = v; }, 200: playing } })),
  // run-out where the last groove block ends just past the walls, so that the window read runs on beyond their end
  sc('run-out-wall-end', 300, {
    record: 'long',
    start: (e) => { spin(e); dropAt(e, e.rec.rTab[e.rec.rTab.length - 1], e.rec.thetaEnd - 0.502); },
  }),
];

export function runScenario(sc, makeEngine, onBlock) {
  const e = makeEngine(sc.fs), L = new Float32Array(BLOCK), R = new Float32Array(BLOCK), ctx = { record: getRecord };
  e.setStylus(sc.stylus);
  if (sc.record) e.setRecord(getRecord(sc.record));
  sc.start?.(e, ctx);
  for (let i = 0; i < sc.blocks; i++) {
    sc.at?.[i]?.(e, ctx);
    e.process(L, R, BLOCK);
    onBlock(i, e, L, R);
  }
}

// Everything a block leaves behind: output, state, telemetry accumulators and controls.
export function snapshot(e, outL, outR) {
  const t = e.tel;
  return Float64Array.of(...outL, ...outR, ...e.s, ...e.fz, ...e.ru,
    t.nIn, t.nOut, t.loss, t.cnt, t.peak, t.theta, t.r, t.err, t.vg, t.hc, t.xg,
    e.cueUp, e.hOn, e.hAl, e.auto, e.autoAl, e.hpOn, e.hpT, e.kick, e.motor, e.brake, e.blown | 0,
    e.wSet, e.reader.computed, ...(e.blownWhy ?? Array(7).fill(NaN)));
}

// what a value of snapshot() is, for messages; n = samples per block
const NAMES = [...FIELDS, ...Array.from({ length: 6 }, (_, i) => `s[${i + 26}]`), ...Array.from({ length: 12 }, (_, i) => `fz[${i}]`), ...Array.from({ length: 12 }, (_, i) => `ru[${i}]`),
  ...['nIn', 'nOut', 'loss', 'cnt', 'peak', 'theta', 'r', 'err', 'vg', 'hc', 'xg'].map((k) => `tel.${k}`),
  'cueUp', 'hOn', 'hAl', 'auto', 'autoAl', 'hpOn', 'hpT', 'kick', 'motor', 'brake', 'blown', 'wSet', 'computed', ...['xi', 'ze', 'zb', 'al', 'wp', 'xid', 'zed'].map((k) => `blownWhy.${k}`)];
export const SNAPSHOT_FIELDS = NAMES.length;   // besides the output
export const fieldName = (i, n) => (i < n ? `outL[${i}]` : i < 2 * n ? `outR[${i - n}]` : NAMES[i - 2 * n]);
