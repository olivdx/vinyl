// Loads engine.wasm and wraps one instance: typed-array views of its fixed memory, plus the record it reads from.
// Runs in the AudioWorklet and in node, so it is synchronous and needs nothing but WebAssembly itself.
import { ARM_BETA, PIVOT_X, PIVOT_Y, ALPHA_REST, ALPHA_MIN } from './geometry.js';

export const ABI = 3;             // bump together with ABI in wasm/src/lib.rs whenever the layout, an export or the sound changes: a browser may have cached an old engine.wasm

// Same order and sizes as layout! in wasm/src/lib.rs.
const F64 = Float64Array, F32 = Float32Array, I32 = Int32Array;
const LAYOUT = [
  ['s', F64, 32], ['fz', F64, 12], ['ru', F64, 12],
  ['C', F32, 780], ['H', F32, 256],
  ['ringL', F32, 512], ['ringR', F32, 512],
  ['wIn', F32, 128], ['wOut', F32, 128],
  ['tag', I32, 32], ['blk', F32, 32 * 4096],
  ['up', F32, 288], ['upT', F64, 256], ['fine', F32, 8832], ['cap', F32, 601],
  ['wall0', F32, 1136], ['wall1', F32, 1136],
  ['rTab', F64, 131073],
  ['ctl', F64, 128],
  ['outL', F32, 8192], ['outR', F32, 8192],
];

// Slots of the control block `ctl`. Same names and numbers as `mod ctl` in wasm/src/lib.rs.
// Where a number is skipped, the slot before it is the first of several.
export const CTL = {
  n: 0, spr: 1, rTabLen: 2, rScan: 3,
  // the arm and the disc, from geometry.js: written once, by createKernel
  cb: 4, sb: 5, px: 6, py: 7, alphaRest: 8, alphaMin: 9,
  // rates and filters, [b0, b1, b2, a1, a2] each
  fs: 10, fsF: 11, os: 12, nt: 13, lcr: 14, riaaF: 19, riaaS: 24,
  // parameters `p` of the engine
  kc: 29, k1: 30, c0: 31, c1: 32, mu: 33, hc: 34, kH: 35, mt: 36, mEff: 37, vtf: 38, antiskate: 39, tipR: 40, azimuth: 41,
  volume: 42, hum: 43, rumble: 44, flutter: 45, preNoise: 46,
  // record; warp is 3 times [k, amp, ph]
  thetaEnd: 47, w: 48, vfs: 49, ecc: 50, warpLen: 52, warp: 53,
  // controls
  motor: 62, brake: 63, hpOn: 64, hpT: 65, wSet: 66, autoAl: 67,
  // in and out
  cueUp: 68, hOn: 69, hAl: 70, auto: 71, kick: 72, rand: 73, computed: 74, telNIn: 75, telNOut: 76, telLoss: 77, telCnt: 78,
  telPeak: 79, telTheta: 80, telR: 81, telErr: 82, telVg: 83, telHc: 84, telXg: 85,
  // out: whether the blow-up guard fired, and if so on what
  blew: 86, blownWhy: 87,
};
const K = CTL;

// Nothing may grow the memory after this returns: that would detach every view.
export function createKernel(bytes, { math = Math, abi = ABI } = {}) {
  let rec = null, views = null;

  // Copy samples [start, start + count) of one wall (0 inner, 1 outer) into wall0 / wall1, 0 outside the record.
  // Called by Rust on the audio thread: a plain loop, because subarray() would allocate.
  function loadWall(wall, start, count) {
    const to = wall ? views.wall1 : views.wall0, n = rec ? rec.n : 0, src = rec && (wall ? rec.wallOut : rec.wallIn);
    for (let i = 0, k = start; i < count; i++, k++) to[i] = k >= 0 && k < n ? src[k] : 0;
  }

  const { sin, cos, atan2, hypot, exp } = math;
  let module, exports;
  try { module = new WebAssembly.Module(bytes); } catch (e) { throw new Error(`engine.wasm does not compile: ${e.message}`); }
  try { ({ exports } = new WebAssembly.Instance(module, { env: { sin, cos, atan2, hypot, exp, load_wall: loadWall } })); }
  catch (e) { throw new Error(`engine.wasm does not start: ${e.message}`); }
  const got = exports.abi?.();
  if (got !== abi) throw new Error(`engine.wasm has ABI ${got}, expected ${abi}`);

  // pointer table: [address, size in bytes] per array
  const buf = exports.memory.buffer, table = new Uint32Array(buf, exports.layout(), LAYOUT.length * 2);
  views = {};
  LAYOUT.forEach(([name, Type, len], i) => {
    if (table[2 * i + 1] !== len * Type.BYTES_PER_ELEMENT) throw new Error(`engine.wasm: ${name} has the wrong size, though the ABI number matches`);
    views[name] = new Type(buf, table[2 * i], len);
  });

  [Math.cos(ARM_BETA), Math.sin(ARM_BETA), PIVOT_X, PIVOT_Y, ALPHA_REST, ALPHA_MIN].forEach((v, i) => { views.ctl[K.cb + i] = v; });

  // false (and no record) when the radius table does not fit; the caller then has to play it with the JS engine
  function setRecord(r) {
    const fits = !r || r.rTab.length <= views.rTab.length, { ctl } = views;
    rec = fits ? r : null;
    if (rec) views.rTab.set(rec.rTab);
    ctl[CTL.n] = rec ? rec.n : 0;
    ctl[CTL.spr] = rec ? rec.spr : 0;
    ctl[CTL.rTabLen] = rec ? rec.rTab.length : 0;
    return fits;
  }

  // Take over a GrooveReader's coefficients: `up` has 32 taps per phase, `upT` the 8 phases of each tap side by side.
  function setGroove(up) {
    views.up.set(up);
    for (let t = 0; t < 32; t++) for (let p = 0; p < 8; p++) views.upT[t * 8 + p] = up[p * 32 + t];
  }

  const why = [0, 0, 0, 0, 0, 0, 0];   // becomes the engine's blownWhy: one array for good, so each blow-up writes over the last (engine-core.js makes a new one)

  // Play n samples of the engine `e`, whose arrays are the views and whose record and groove coefficients are set:
  // `process` of engine-core.js, in Rust. When it throws, nothing but the memory has changed. Does not allocate.
  function process(e, outL, outR, n) {
    const { p, tel, lcr, riaaF, riaaS } = e, r = e.rec, warp = r ? r.warp : null, warpLen = r ? warp.length : 0, c = views.ctl;
    if (!(n >= 0 && n <= 8192)) throw new Error(`engine.wasm plays 0 to 8192 samples at a time, not ${n}`);
    if (r !== rec) throw new Error('engine.wasm does not have the record of the engine');
    if (warpLen > 3) throw new Error(`engine.wasm takes 3 warp terms, the record has ${warpLen}`);
    c[K.rScan] = e.reader.rScan;
    c[K.fs] = e.fs; c[K.fsF] = e.fsF; c[K.os] = e.OS; c[K.nt] = e.NT;
    for (let i = 0; i < 5; i++) { c[K.lcr + i] = lcr[i]; c[K.riaaF + i] = riaaF[i]; c[K.riaaS + i] = riaaS[i]; }
    c[K.kc] = p.kc; c[K.k1] = p.k1; c[K.c0] = p.c0; c[K.c1] = p.c1; c[K.mu] = p.mu; c[K.hc] = p.hc; c[K.kH] = p.kH; c[K.mt] = p.mt; c[K.mEff] = p.mEff;
    c[K.vtf] = p.vtf; c[K.antiskate] = p.antiskate; c[K.tipR] = p.R; c[K.azimuth] = p.azimuth;
    c[K.volume] = p.volume; c[K.hum] = p.hum; c[K.rumble] = p.rumble; c[K.flutter] = p.flutter; c[K.preNoise] = p.preNoise;
    c[K.thetaEnd] = r ? r.thetaEnd : 0; c[K.w] = r ? r.W : 30e-6; c[K.vfs] = r ? r.Vfs : 1;
    c[K.ecc] = r ? r.ecc[0] : 0; c[K.ecc + 1] = r ? r.ecc[1] : 0; c[K.warpLen] = warpLen;
    for (let i = 0; i < warpLen; i++) { const t = warp[i], o = K.warp + 3 * i; c[o] = t.k; c[o + 1] = t.amp; c[o + 2] = t.ph; }
    c[K.motor] = e.motor ? 1 : 0; c[K.brake] = e.brake ? 1 : 0; c[K.hpOn] = e.hpOn ? 1 : 0; c[K.hpT] = e.hpT; c[K.wSet] = e.wSet; c[K.autoAl] = e.autoAl;
    c[K.cueUp] = e.cueUp ? 1 : 0; c[K.hOn] = e.hOn ? 1 : 0; c[K.hAl] = e.hAl; c[K.auto] = e.auto; c[K.kick] = e.kick;
    c[K.rand] = e.rand.state; c[K.computed] = e.reader.computed;
    c[K.telNIn] = tel.nIn; c[K.telNOut] = tel.nOut; c[K.telLoss] = tel.loss; c[K.telCnt] = tel.cnt; c[K.telPeak] = tel.peak;
    c[K.telTheta] = tel.theta; c[K.telR] = tel.r; c[K.telErr] = tel.err; c[K.telVg] = tel.vg; c[K.telHc] = tel.hc; c[K.telXg] = tel.xg;

    exports.process(n);

    const { outL: fromL, outR: fromR } = views;
    for (let i = 0; i < n; i++) { outL[i] = fromL[i]; outR[i] = fromR[i]; }
    e.cueUp = c[K.cueUp] !== 0; e.hOn = c[K.hOn] !== 0; e.hAl = c[K.hAl]; e.auto = c[K.auto]; e.kick = c[K.kick];
    e.rand.state = c[K.rand]; e.reader.computed = c[K.computed];
    tel.nIn = c[K.telNIn]; tel.nOut = c[K.telNOut]; tel.loss = c[K.telLoss]; tel.cnt = c[K.telCnt]; tel.peak = c[K.telPeak];
    tel.theta = c[K.telTheta]; tel.r = c[K.telR]; tel.err = c[K.telErr]; tel.vg = c[K.telVg]; tel.hc = c[K.telHc]; tel.xg = c[K.telXg];
    if (c[K.blew] !== 0) {
      for (let i = 0; i < 7; i++) why[i] = c[K.blownWhy + i];
      e.blownWhy = why; e.blown = (e.blown | 0) + 1;
    }
  }

  return { exports, views, setRecord, setGroove, loadWall, process };
}
