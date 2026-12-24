// What inexact builds of engine.wasm gain in speed and lose in accuracy. Reports only: it is up to a person to ship one.
//   node scripts/wasm-build.mjs --features fast-simd,fast-math --out <path>     build a variant
//   node test/wasm-experiments.mjs --wasm <path> [--wasm <path> ...]            compare variants with the committed binary
//   node test/wasm-experiments.mjs --smoke                                      short run of the committed binary; fails unless it is exact
// On a hybrid CPU pin it to the performance cores: the OS may move a long run to the slower ones.
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { makeRecord, rms, dB } from './lib.mjs';
import { SCENARIOS, runScenario } from './scenarios.mjs';
import { DEFAULT_CONDITION } from '../public/vinyl/src/press.js';
import { Engine, STYLI } from '../public/vinyl/src/engine.js';
import { GrooveReader } from '../public/vinyl/src/groove.js';
import { createKernel } from '../public/vinyl/src/wasm-kernel.js';
import { alphaForRadius, grooveRadius } from '../public/vinyl/src/geometry.js';

const TAU = 2 * Math.PI, FS = 48000, BLOCK = 128, BS = 1024, SLOT = 4096;
const LIMITS = { mean: -5, audio: -80, wall: 1.4e-11, rpm: 0.1, level: 1 };   // %, dB, m, rpm, dB
const { values: { smoke, wasm = [] } } = parseArgs({ options: { smoke: { type: 'boolean' }, wasm: { type: 'string', multiple: true } } });
if (smoke ? wasm.length : !wasm.length) { console.error('wasm-experiments: give either --smoke or --wasm <path>, once per variant'); process.exit(1); }
// seconds of audio: the record; per binary and stylus to warm up; per run to settle and to time; to settle and to compare with JS
const [RUNS, RECORD, WARM, SETTLE, TIMED, SETTLE_JS, AUDIO, WALLS] = smoke ? [1, 4, 0.2, 0.2, 0.5, 0.5, 1, 8] : [5, 12, 4, 0.5, 8, 2.5, 5, 40];

const gen = (t) => [0.25 * Math.sin(TAU * 1000 * t) + 0.1 * Math.sin(TAU * 7000 * t), 0.2 * Math.sin(TAU * 440 * t) + 0.1 * Math.sin(TAU * 5000 * t)];
const rec = makeRecord(gen, RECORD, FS, DEFAULT_CONDITION);
const styli = Object.keys(STYLI), scenarios = SCENARIOS.filter((sc) => /^(scratch|bump-.*|run-out)$/.test(sc.name));

function wasmEngine(bytes, fs) {
  const k = createKernel(bytes), e = new Engine(fs, k);
  e.process = (L, R, n) => k.process(e, L, R, n);
  return e;
}
const variants = [new URL('../public/vinyl/src/engine.wasm', import.meta.url), ...wasm].map((path, i) => {
  const bytes = readFileSync(path);
  return { name: i ? basename(path, '.wasm') : 'committed', size: bytes.length, make: (fs) => wasmEngine(bytes, fs) };
});

// put the needle down at the start of the music
function drop(e, stylus, settle) {
  e.setStylus(stylus); e.setRecord(rec); e.setMotor(true); e.wp = e.wSet;
  e.al = alphaForRadius(grooveRadius(rec.rTab, rec.tracks[0].theta0) - 20e-6); e.ald = 0; e.zb = e.zcue = 0.6e-3; e.cueUp = false;
  run(e, settle);
}
const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK);
function run(e, seconds, onBlock = () => {}) {
  for (let i = 0; i < Math.round(seconds * FS / BLOCK); i++) { const t = performance.now(); e.process(L, R, BLOCK); onBlock(performance.now() - t, i); }
}

// mean and p99 of one run's blocks (ms)
function time(e, stylus) {
  const ms = [];
  drop(e, stylus, SETTLE);
  run(e, TIMED, (t) => ms.push(t));
  ms.sort((a, b) => a - b);
  return { mean: ms.reduce((a, b) => a + b) / ms.length, p99: ms[Math.floor(0.99 * (ms.length - 1))] };
}

// both channels in steady tracking, from a new engine
function listen(e, stylus) {
  const out = new Float32Array(2 * BLOCK * Math.round(AUDIO * FS / BLOCK));
  drop(e, stylus, SETTLE_JS);
  run(e, AUDIO, (t, i) => { out.set(L, 2 * i * BLOCK); out.set(R, (2 * i + 1) * BLOCK); });
  return out;
}

// what a scenario ends with; the level is that of the last 50 blocks
function finish(sc, make) {
  const out = [];
  let e;
  runScenario(sc, (fs) => (e = make(fs)), (i, _, l, r) => { if (i >= sc.blocks - 50) out.push(...l, ...r); });
  return { blown: e.blown | 0, rpm: e.wp * 60 / TAU, level: dB(rms(out)) };
}

const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];

// --- timings first, on one engine per binary, so that nothing else has shaped the code yet ---
const times = variants.map(() => Object.fromEntries(styli.map((s) => [s, []])));
{
  const engines = variants.map((v) => v.make(FS));
  for (const e of engines) for (const s of styli) drop(e, s, WARM);
  for (let i = 0; i < RUNS; i++) for (const s of styli) {
    const order = variants.map((_, j) => j);
    for (const j of i % 2 ? order.reverse() : order) times[j][s].push(time(engines[j], s));
  }
}

// --- accuracy against JS ---
const sample = Array.from({ length: WALLS }, (_, i) => Math.floor((i + 0.5) * rec.n / BS / WALLS));   // the blocks the wall limit is for
const disc = smoke ? sample : Array.from({ length: Math.ceil(rec.n / BS) }, (_, b) => b);               // a few values far off are easily missed by those
const js = Object.fromEntries(styli.map((s) => {
  const reader = new GrooveReader();
  reader.setRecord(rec); reader.setScan(STYLI[s].scan);
  return [s, { audio: listen(new Engine(FS), s), walls: disc.map((b) => { const out = new Float32Array(SLOT); reader.compute(b, out); return out; }) }];
}));
const ends = scenarios.map((sc) => finish(sc, (fs) => new Engine(fs)));
for (const [j, v] of variants.entries()) {
  v.rows = styli.map((s) => {
    const change = (k) => 100 * (median(times[j][s].map((t, i) => t[k] / times[0][s][i][k])) - 1);
    const audio = listen(v.make(FS), s), want = js[s], e = v.make(FS);
    e.setStylus(s); e.setRecord(rec);
    let wall = 0, wallDisc = 0, over = 0;
    disc.forEach((b, i) => {
      e.kernel.exports.groove_compute(b);
      const to = want.walls[i], got = e.kernel.views.blk.subarray((b & 31) * SLOT, ((b & 31) + 1) * SLOT);
      let max = 0;
      for (let k = 0; k < SLOT; k++) { const d = Math.abs(to[k] - got[k]); max = Math.max(max, d); if (!(d <= LIMITS.wall)) over++; }   // NaN stays in max
      wallDisc = Math.max(wallDisc, max);
      if (sample.includes(b)) wall = Math.max(wall, max);
    });
    return {
      mean: median(times[j][s].map((t) => t.mean)), dMean: change('mean'), p99: median(times[j][s].map((t) => t.p99)), dP99: change('p99'),
      audio: rms(audio.map((x, i) => x - want.audio[i])) / rms(want.audio), wall, wallDisc, over,
    };
  });
  v.ends = scenarios.map((sc, i) => { const o = finish(sc, v.make); return { blown: o.blown, rpm: o.rpm - ends[i].rpm, level: o.level - ends[i].level }; });
}

// --- report ---
const signed = (x, digits) => (x > 0 ? '+' : '') + x.toFixed(digits), nameW = Math.max(...variants.map((v) => v.name.length)) + 2;
const print = (widths, cells) => console.log(cells.map((c, i) => (i < 2 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join(''));
console.log(`wasm-experiments: ${cpus()[0].model.trim()}, Node ${process.version}; ${RUNS} runs of ${TIMED} s, ${BLOCK} samples per block`);
console.log(`wall: largest difference in ${WALLS} blocks spread over the disc; disc: in ${smoke ? 'the same' : 'all'} ${disc.length} blocks, and how many of their ${disc.length * SLOT} values are over ${LIMITS.wall} m`);
const metres = (x) => (x === 0 ? 'exact' : x.toExponential(1));
const T = [nameW, 12, 9, 9, 9, 9, 10, 10, 10, 8];
print(T, ['variant', 'stylus', 'mean ms', 'change', 'p99 ms', 'change', 'audio dB', 'wall m', 'disc m', 'over']);
for (const v of variants) v.rows.forEach((r, i) => print(T, [v.name, styli[i], r.mean.toFixed(4), `${signed(r.dMean, 1)}%`, r.p99.toFixed(4), `${signed(r.dP99, 1)}%`,
  r.audio === 0 ? 'exact' : (20 * Math.log10(r.audio)).toFixed(1), metres(r.wall), metres(r.wallDisc), String(r.over)]));
const S = [nameW, 12, 9, 12, 12];
print(S, ['variant', 'scenario', 'blown', 'rpm diff', 'level dB']);
for (const v of variants) v.ends.forEach((r, i) => print(S, [v.name, scenarios[i].name, String(r.blown), r.rpm.toExponential(1), r.level.toExponential(1)]));

for (const v of variants.slice(1)) {
  const unless = (ok, name) => (ok ? [] : [name]);   // NaN is over every limit
  const over = [
    ...unless(v.rows.every((r) => r.dMean <= LIMITS.mean), 'mean time'),
    ...unless(v.rows.every((r) => 20 * Math.log10(r.audio) <= LIMITS.audio), 'audio error'),
    ...unless(v.rows.every((r) => r.wall <= LIMITS.wall), 'wall difference'),
    ...unless(v.ends.every((r) => r.blown === 0 && Math.abs(r.rpm) <= LIMITS.rpm && Math.abs(r.level) <= LIMITS.level), 'scenarios'),
  ];
  const beyond = v.rows.flatMap((r, i) => (r.over ? [`${styli[i]} ${r.over}`] : []));
  console.log(`${v.name} (${v.size} bytes): ${over.length ? `does not qualify: ${over.join(', ')}` : `qualifies, by ${WALLS} blocks of wall`}; `
    + `over the whole disc the walls ${beyond.length ? `DO NOT stay within the limit (values over: ${beyond.join(', ')})` : 'stay within the limit'}`);
}
if (smoke) {
  const [v] = variants, bad = [];
  if (!v.rows.every((r) => r.audio === 0)) bad.push('its audio differs from JS');
  if (!v.rows.every((r) => r.wall === 0)) bad.push('its groove walls differ from JS');
  if (![...v.rows, ...v.ends].every((r) => Object.values(r).every(Number.isFinite))) bad.push('a number is not finite');
  if (bad.length) { console.error(`wasm-experiments: FAILED on the committed binary: ${bad.join('; ')}`); process.exit(1); }
}
