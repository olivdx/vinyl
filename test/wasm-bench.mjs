// Wall time of the engine's callbacks (128 samples at 48 kHz) for each variant and stylus, and which engine that makes
// the default (DEFAULT_BACKEND in engine-choice.js). Reports only: the numbers depend on the machine.
// `--wasm <path>` measures another binary. `--smoke` does one short run and fails on a bad table.
// On a hybrid CPU pin it to the performance cores: the OS may move a long run to the slower ones.
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { makeRecord } from './lib.mjs';
import { Engine, STYLI } from '../public/vinyl/src/engine.js';
import { CTL, createKernel } from '../public/vinyl/src/wasm-kernel.js';
import { alphaForRadius, grooveRadius } from '../public/vinyl/src/geometry.js';

const FS = 48000, BLOCK = 128, BUDGET = BLOCK / FS * 1000;
const smoke = process.argv.includes('--smoke'), at = process.argv.indexOf('--wasm');
const bytes = readFileSync(at < 0 ? new URL('../public/vinyl/src/engine.wasm', import.meta.url) : process.argv[at + 1]);
// seconds of audio: the record, warm-up per variant, then per run settling and timed
const [RUNS, RECORD, WARM, SETTLE, TIMED] = smoke ? [1, 2, 0.2, 0.2, 0.5] : [5, 12, 3, 0.5, 10];

const VARIANTS = {
  js: () => new Engine(FS),
  'js+groove': () => { const e = new Engine(FS, createKernel(bytes)); e.reader.useKernel = true; return e; },
  wasm: () => { const e = new Engine(FS, createKernel(bytes)); e.setBackend('wasm'); return e; },
};
// whether a run was played by what its variant is named after
const PLAYED = {
  js: (e) => e.backend === 'js' && !e.kernel,
  'js+groove': (e) => e.backend === 'js' && e.reader.useKernel && e.kernel.views.ctl[CTL.n] !== 0,   // without a record in the kernel the JS code computes the blocks
  wasm: (e) => e.backend === 'wasm',
};
const GROUPS = { all: () => true, groove: (c) => c.block, plain: (c) => !c.block };

const rec = makeRecord((t) => 0.25 * Math.sin(2 * Math.PI * 1000 * t) + 0.1 * Math.sin(2 * Math.PI * 7000 * t), RECORD, FS);
const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK);

// one run from the needle drop: the time of every callback after settling, and whether it computed a groove block
function run(variant, stylus, seconds) {
  const e = VARIANTS[variant]();
  e.setStylus(stylus); e.setRecord(rec);
  e.setMotor(true); e.wp = e.wSet;
  e.al = alphaForRadius(grooveRadius(rec.rTab, rec.tracks[0].theta0) - 20e-6); e.zb = e.zcue = 0.6e-3; e.cueUp = false;
  for (let i = 0; i < SETTLE * FS / BLOCK; i++) e.process(L, R, BLOCK);
  const times = Array.from({ length: Math.round(seconds * FS / BLOCK) }, () => {
    const before = e.reader.computed, t = performance.now();
    e.process(L, R, BLOCK);
    return { ms: performance.now() - t, block: e.reader.computed > before };
  });
  if (!PLAYED[variant](e)) { console.error(`wasm-bench: the ${variant} run was not played by ${variant}`); process.exit(1); }
  return times;
}

// load (time taken / time to play), p50, p99 and max of one run's callbacks; NaN when there are none
function stats(times) {
  const a = times.map((c) => c.ms).sort((x, y) => x - y), q = (p) => a[Math.floor(p * (a.length - 1))] ?? NaN;
  return [a.reduce((s, x) => s + x, 0) / (a.length * BUDGET), q(0.5), q(0.99), q(1)];
}

const names = Object.keys(VARIANTS), styli = Object.keys(STYLI), rows = {};
for (const v of names) for (const s of styli) run(v, s, WARM / styli.length);
for (let i = 0; i < RUNS; i++) for (const s of styli) for (const v of i % 2 ? [...names].reverse() : names) {
  const times = run(v, s, TIMED);
  for (const [g, has] of Object.entries(GROUPS)) (rows[`${s} ${v} ${g}`] ??= []).push(stats(times.filter(has)));
}

const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];
const line = (...c) => console.log(c[0].padEnd(12), c[1].padEnd(11), c[2].padEnd(9), ...c.slice(3).map((x) => x.padStart(8)));
const p99 = {};
let bad = 0;
console.log(`wasm-bench: ${cpus()[0].model.trim()}, Node ${process.version}; median of ${RUNS} runs of ${TIMED} s, callback budget ${BUDGET.toFixed(2)} ms`);
line('stylus', 'variant', 'callbacks', 'load', 'p50 ms', 'p99 ms', 'max ms');
for (const s of styli) for (const v of names) for (const g in GROUPS) {
  const runs = rows[`${s} ${v} ${g}`] ?? [], m = [0, 1, 2, 3].map((k) => median(runs.map((r) => r[k])) ?? NaN);
  if (runs.length !== RUNS || !runs.flat().every(Number.isFinite)) bad++;   // a median can hide a NaN
  if (g === 'all') p99[`${s} ${v}`] = m[2];
  line(s, v, g, `${(100 * m[0]).toFixed(1)}%`, ...m.slice(1).map((x) => x.toFixed(3)));
}
const LIMIT = 1.05, ratios = styli.map((s) => p99[`${s} wasm`] / p99[`${s} js`]);
if (!smoke) console.log(`verdict: ${ratios.every((r) => r <= LIMIT) ? 'wasm' : 'js'} is the default; p99 of all callbacks, wasm / js: ${styli.map((s, i) => `${s} ${(100 * ratios[i]).toFixed(0)}%`).join(', ')} (limit ${100 * LIMIT}%)`);
if (bad) console.error(`wasm-bench: ${bad} rows are missing or not finite`);
process.exit(smoke && bad ? 1 : 0);
