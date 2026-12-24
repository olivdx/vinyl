// AudioWorklet wrapper around the physics engine.
import { Engine } from './engine.js';
import { createKernel } from './wasm-kernel.js';
import { TAU } from './dsp.js';
import { alphaForRadius, stylusXY, TAB_PER_REV, GROOVE_W } from './geometry.js';

// A tiny synthetic disc (coarse sampling, 16 revolutions, last one a locked circle) for the warm-up.
function warmupRecord() {
  const fs = 8000, spr = fs * 1.8, K = 16 * TAB_PER_REV + 1, rTab = new Float64Array(K);
  for (let k = 0; k < K; k++) rTab[k] = 0.146 - Math.min(k / TAB_PER_REV, 14.5) * 0.0003;
  const thetaEnd = (K - 1) * TAU / TAB_PER_REV, n = Math.ceil(thetaEnd * spr / TAU);
  const wallIn = new Float32Array(n), wallOut = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = 4e-6 * Math.sin(i * 0.07) + 1e-6 * Math.sin(i * 1.3);
    wallIn[i] = v + (i % 977 === 0 ? 8e-6 : 0); wallOut[i] = -0.8 * v;
  }
  return { fs, spr, n, wallIn, wallOut, rTab, thetaEnd, thetaLock: thetaEnd - TAU, W: GROOVE_W, Vfs: 0.3, ecc: [1e-4, 0], warp: [{ k: 1, amp: 2e-4, ph: 0 }], tracks: [] };
}

// Exercise every code path once, offline, so the JIT has compiled the integration loop before it
// has to run in real time (otherwise the first needle drop / scratch / skip glitches). Kept short:
// about 1.3 s of simulated audio. With a kernel it warms up WASM, which is compiled already and only has to be
// optimised: a third of that, after the JS one.
function warmup(fs, kernel = null) {
  const rec = warmupRecord(), e = new Engine(fs, kernel), a = new Float32Array(128), b = new Float32Array(128);
  const run = (secs) => { for (let i = 0; i < secs * fs / 128; i++) e.process(a, b, 128); };
  const drop = (r) => { e.al = alphaForRadius(r); e.zb = 0.3e-3; e.zcue = 0.3e-3; e.cueUp = false; e.hOn = false; e.auto = 0; };
  if (kernel) e.setBackend('wasm');
  e.setRecord(rec); run(0.03);                                             // parked
  e.setMotor(true); e.wp = e.wSet; drop(0.1445); run(0.3);                 // tracking a groove
  e.platterHand(true); for (let i = 0; i < 24; i++) { e.platterMove(i < 12 ? -0.05 : 0.05); run(0.005); } e.platterHand(false);   // scratch
  if (kernel) return;
  e.bump(4); run(0.12);                                                    // knock: skips grooves
  e.hand(true, e.al + 0.03); run(0.08); e.hand(false); run(0.1);           // hand on the headshell
  e.cueTo(e.al - 0.01); run(0.08);                                         // auto-cue
  const rl = rec.rTab[rec.rTab.length - 1], [sx, sy] = stylusXY(alphaForRadius(rl));
  drop(rl); e.thp = rec.thetaEnd - 0.5 - Math.atan2(sy, sx); run(0.22);    // run-out groove wrapping
  drop(0.1495); run(0.08);                                                 // bare land outside the lead-in
  e.setVtf(0.3); e.setStylus('conical'); drop(0.143); run(0.15);           // other tip, mistracking
  e.setMotor(false); e.setCue(true); run(0.05);
}

class Turntable extends AudioWorkletProcessor {
  // wasm: the bytes of engine.wasm, or null; backend: which engine to play with, 'js' or 'wasm'
  constructor({ processorOptions: { wasm = null, backend = 'js' } = {} } = {}) {
    super();
    const log = (msg) => this.port.postMessage({ t: 'log', msg });
    try { warmup(sampleRate); } catch (err) { log('warmup failed: ' + err); }
    let kernel = null;
    try {
      if (!wasm) throw new Error('engine.wasm did not download');
      kernel = createKernel(wasm);
    } catch (err) { log('playing with the JS engine: ' + err.message); }
    // a kernel holds the state of one engine, so the warm-up gets its own
    if (kernel) try { warmup(sampleRate, createKernel(wasm)); } catch (err) { log('WASM warmup failed: ' + err); }
    this.e = new Engine(sampleRate, kernel);
    this.e.onFallback = (why) => log('playing with the JS engine: ' + why);
    this.e.setBackend(backend);
    this.count = 0; this.view = false; this.tick = 0; this.busy = 0; this.frames = 0;
    // Chrome has no performance in here. Date.now will do for the average load, but not for a single callback.
    const precise = !!globalThis.performance?.now;
    this.now = precise ? () => performance.now() : () => Date.now();
    this.max = precise ? 0 : null; this.cbMax = null;       // longest callback so far, and in the last half second (ms)
    this.scratch = new Float32Array(128);
    this.port.onmessage = (ev) => this.onMsg(ev.data);
    this.port.postMessage({ t: 'ready', os: this.e.OS, fs: sampleRate });
  }
  onMsg(m) {
    const e = this.e;
    switch (m.t) {
      case 'record': e.setRecord(m.rec); this.recSeq = m.seq; break;   // echoed in telemetry (main.js drawStats)
      case 'set': e.set(m); break;
      case 'motor': e.setMotor(m.on); break;
      case 'brake': e.setBrake(m.on); break;
      case 'speed': e.setSpeed(m.rpm); break;
      case 'cue': e.setCue(m.up); break;
      case 'hand': e.hand(m.on, m.al); break;
      case 'cueTo': e.cueTo(m.al); break;
      case 'platter': e.platterHand(m.on); break;
      case 'platterMove': e.platterMove(m.d); break;
      case 'bump': e.bump(m.s); break;
      case 'engine': e.setBackend(m.backend); break;
      case 'view': this.view = m.on; break;
    }
  }
  process(inputs, outputs) {
    const out = outputs[0], L = out[0], R = out[1] || this.scratch;
    const t0 = this.now();
    this.e.process(L, R, L.length);
    const ms = this.now() - t0;
    if (this.max !== null && ms > this.max) this.max = ms;
    this.busy += ms; this.frames += L.length;
    this.count += L.length;
    if (this.count >= 768) {
      this.count = 0;
      const tel = this.e.telemetry();
      tel.t = 'tel'; tel.recSeq = this.recSeq;
      if (this.frames >= sampleRate / 2) { this.load = this.busy / 1000 / (this.frames / sampleRate); this.busy = 0; this.frames = 0; if (this.max !== null) { this.cbMax = this.max; this.max = 0; } }
      tel.load = this.load; tel.cbMax = this.cbMax;
      tel.backend = this.e.backend; tel.wasmOk = !!this.e.kernel;
      if (this.view && (this.tick++ & 1)) tel.view = this.e.grooveView();
      this.port.postMessage(tel);
    }
    return true;
  }
}
registerProcessor('turntable', Turntable);
