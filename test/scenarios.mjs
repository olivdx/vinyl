// Engine scenarios shared by the engine tests (golden, and later the JS/WASM parity tests).
import { makeRecord, CLEAN } from './lib.mjs';
import { DEFAULT_CONDITION } from '../public/vinyl/src/press.js';
import { alphaForRadius, grooveRadius, stylusXY } from '../public/vinyl/src/geometry.js';

const TAU = 2 * Math.PI, BLOCK = 128, FS = 48000;

// Records by kind, built on first use and shared: the engine never writes to a record.
const tones = (f, g) => (t) => [0.3 * Math.sin(TAU * f * t) + 0.1 * Math.sin(TAU * 7000 * t), 0.2 * Math.sin(TAU * g * t)];
const KINDS = {
  clean: () => makeRecord(tones(440, 3000), 4, FS, CLEAN),
  pressed: () => makeRecord(tones(440, 3000), 4, FS, DEFAULT_CONDITION),
  other: () => makeRecord(tones(1000, 150), 4, FS, DEFAULT_CONDITION),
};
const records = {};
export const getRecord = (kind) => (records[kind] ??= KINDS[kind]());

// --- set-up helpers ---
const spin = (e) => { e.setMotor(true); e.wp = e.wSet; };
const radius = (e, theta) => grooveRadius(e.rec.rTab, theta) - 20e-6;   // just inside the groove at that angle
const arm = (e, r, z) => { e.al = alphaForRadius(r); e.zb = z; e.zcue = z; };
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
    start: (e) => {
      const r = e.rec.rTab[e.rec.rTab.length - 1], [x, y] = stylusXY(alphaForRadius(r));
      spin(e); arm(e, r, 0.1e-3); e.cueUp = false; e.thp = e.rec.thetaEnd - 0.5 - Math.atan2(y, x);
    },
  }),
  sc('motor-off', 375, { at: { 60: (e) => e.setMotor(false) } }),
  sc('brake', 375, { at: { 60: (e) => { e.setMotor(false); e.setBrake(true); } } }),
  sc('no-record', 375, { record: null, start: (e) => { spin(e); arm(e, 0.1, 0.1e-3); e.cueUp = false; } }),
  sc('record-change', 450, { at: { 150: (e, ctx) => e.setRecord(ctx.record('other')) } }),
  sc('stylus-change', 450, { at: { 120: (e) => e.setStylus('conical'), 270: (e) => e.setStylus('microline') } }),
  // the remaining controls: 45 rpm, the settings of set(), then fingers on the headshell
  sc('controls', 525, {
    at: {
      30: (e) => e.setSpeed(45),
      150: (e) => e.set({ volume: 0.5, hum: 1, rumble: 3, flutter: 4, antiskate: 0, capacitance: 400, vtf: 2.5 }),
      300: (e) => e.hand(true, alphaForRadius(radius(e, e.rec.tracks[0].theta0 + 2.5 * TAU))),
      450: (e) => e.hand(false),
    },
  }),
  // numerical blow-up guard: it lifts the arm and resets the tip (and a NaN stops the platter); then the needle goes down again
  ...[['xi', 1], ['al', NaN]].map(([k, v]) => sc(`blowup-${k}`, 375, { at: { 100: (e) => { e[k] = v; }, 200: playing } })),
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
    e.cueUp, e.hOn, e.hAl, e.auto, e.autoAl, e.hpOn, e.hpT, e.kick, e.motor, e.brake, e.blown | 0);
}
