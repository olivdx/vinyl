// Groove blocks computed by engine.wasm are bit-identical to those of GrooveReader, for every stylus and disc position.
import { readFileSync } from 'node:fs';
import { makeRecord, CLEAN } from './lib.mjs';
import { DEFAULT_CONDITION } from '../public/vinyl/src/press.js';
import { STYLI } from '../public/vinyl/src/engine.js';
import { GrooveReader } from '../public/vinyl/src/groove.js';
import { CTL, createKernel } from '../public/vinyl/src/wasm-kernel.js';

const TAU = 2 * Math.PI, FS = 48000, BS = 1024, DB = 2 * BS;
let failed = 0;
const check = (name, ok) => { if (!ok) { failed++; console.error('wasm-groove: FAILED', name); } };

// the kernel, with every call of its load_wall import noted down
let loads = [];
const { Instance } = WebAssembly;
WebAssembly.Instance = function (module, { env }) {
  return new Instance(module, { env: { ...env, load_wall: (wall, start, count) => { loads.push([wall, count]); env.load_wall(wall, start, count); } } });
};
const k = createKernel(readFileSync(new URL('../public/vinyl/src/engine.wasm', import.meta.url))), v = k.views;
WebAssembly.Instance = Instance;
if (!k.exports.groove_compute) { console.error('wasm-groove: FAILED groove_compute is missing'); process.exit(1); }

const size = k.exports.memory.buffer.byteLength, reader = new GrooveReader(), want = new Float32Array(2 * DB);
k.setGroove(reader.up);
check('up', reader.up.every((c, i) => Object.is(v.up[i], c)));
check('upT', v.upT.every((c, i) => Object.is(c, reader.up[(i & 7) * 32 + (i >> 3)])));
v.tag.fill(7);

let blocks = 0, most = 0;
const use = (rec) => { reader.setRecord(rec); check('record refused', k.setRecord(rec)); };
const scan = (r) => { reader.setScan(r); v.ctl[CTL.rScan] = r; };
function compare(name, b) {
  const got = v.blk.subarray((b & 31) * 2 * DB, ((b & 31) + 1) * 2 * DB);
  got.fill(NaN); loads = [];
  reader.compute(b, want);
  k.exports.groove_compute(b);
  blocks++;
  check(`${name}, block ${b}: load_wall calls ${loads.join(' ')}`, loads.length === 2 && loads.every(([wall, count], i) => wall === i && count <= v.wall0.length));
  for (const [, count] of loads) most = Math.max(most, count);
  const i = want.findIndex((x, j) => !Object.is(x, got[j]));
  if (i >= 0) check(`${name}, block ${b}, ${i < DB ? 'inner' : 'outer'} wall, index ${i % DB}: ${got[i]}, expected ${want[i]}`, false);
}

// --- records ---
const gen = (t) => [0.3 * Math.sin(TAU * 440 * t) + 0.1 * Math.sin(TAU * 7000 * t), 0.2 * Math.sin(TAU * 3000 * t)];
const inner = (rec) => ({ ...rec, rTab: rec.rTab.map((r) => Math.max(0.0532, r - 0.084)) });
const clean = makeRecord(gen, 4, FS, CLEAN), pressed = makeRecord(gen, 4, FS, DEFAULT_CONDITION), short = makeRecord(gen, 1, FS, DEFAULT_CONDITION);
check('the short record is not shorter', short.n < pressed.n - 2 * BS && short.rTab.length < pressed.rTab.length);
const all = (name, rec) => {
  const last = Math.floor((rec.n - 1) / BS), at = new Set([0, -1, last, last + 1]);
  for (let i = 1; i <= 40; i++) at.add(Math.floor(i * last / 41));
  use(rec);
  for (const [stylus, { scan: r }] of Object.entries(STYLI)) { scan(r); for (const b of at) compare(`${stylus}, ${name}`, b); }
};
all('clean', clean); all('clean inner', inner(clean));
all('pressed', pressed); all('pressed inner', inner(pressed));
all('short after long', short);
// any block number is safe; the ends of the i32 range are nowhere near the record
for (const b of [-2, -32, -(2 ** 21), -(2 ** 31), 2 ** 21 - 1, 2 ** 21, 2 ** 22, 2 ** 31 - 1]) compare('far outside', b);

// --- synthetic walls: every tip width that matters to the search, up to the widest ---
const spr = 1.8 * FS, h = TAU * 0.1 / spr / 8, n = 4 * BS, rTab = new Float64Array(200).fill(0.1);
const synthetic = (f, g, o) => { const rec = { n, spr, rTab, ...o }, wall = (f) => Float32Array.from({ length: rec.n }, (_, i) => f(i)); return { ...rec, wallIn: wall(f), wallOut: wall(g) }; };
const wavy = (i) => 1e-5 * Math.sin(i * 0.3);
const walls = {
  // so high that the tip is lost in rounding: the peaks tie, and the first may be at the edge, where nothing is refined
  ties: synthetic((i) => [0, 3, 5, 1][i & 3] * 1e15, (i) => [2, 7, 1, 4][i & 3] * 1e15),
  // around -1, where the search starts
  low: synthetic((i) => -1 + 0.3 * Math.sin(i * i), () => -2),
  // some samples are no number, or a zero of either sign
  NaN: synthetic((i) => (i % 97 ? 1e-6 * Math.sin(i) : NaN), () => NaN),
  zeros: synthetic((i) => (i & 1 ? -0 : 0), () => -0),
  // shorter than one block, with the smallest radius tables
  'one point': synthetic(wavy, wavy, { n: 300, rTab: Float64Array.of(0.1) }),
  'two points': synthetic(wavy, wavy, { n: 1, rTab: Float64Array.of(0.1, 0.0999) }),
};
for (const [name, rec] of Object.entries(walls)) {
  use(rec);
  for (const M of [0, 1, 2, 3, 8, 40, 41, 42, 43, 299, 300, 400]) { scan(Math.max(0, M - 0.5) * h); for (const b of [0, 1, 3]) compare(`${name}, M = ${M}`, b); }
}
check(`widest load is ${most}`, most === 1135);

check('tag touched', v.tag.every((t) => t === 7));
use(pressed); scan(STYLI.conical.scan);
v.blk.fill(7); k.exports.groove_compute(33);
check('another slot touched', v.blk.every((x, i) => i >> 12 === 1 || x === 7));
check('memory grew', k.exports.memory.buffer.byteLength === size);

// --- time per block, alternating the two ---
const times = [];
for (const [stylus, { scan: r }] of Object.entries(STYLI)) {
  scan(r);
  const js = [], wasm = [], time = (to, f) => { const t = performance.now(); f(); to.push(performance.now() - t); };
  for (let i = 0; i < 600; i++) { const b = i % 200; time(js, () => reader.compute(b, want)); time(wasm, () => k.exports.groove_compute(b)); }
  const median = (a) => a.slice(200).sort((x, y) => x - y)[200].toFixed(3);
  times.push(`${stylus} ${median(js)} / ${median(wasm)}`);
}
console.log('wasm-groove: ms per block, JS / WASM:', times.join(', '));
console.log(failed ? `wasm-groove: ${failed} FAILED` : `wasm-groove: ok (${blocks} blocks)`);
process.exit(failed ? 1 : 0);
