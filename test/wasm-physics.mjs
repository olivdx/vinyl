// The integration loop in engine.wasm does exactly what engine-core.js does: same output, state and telemetry, bit for bit.
import { readFileSync } from 'node:fs';
import { SCENARIOS, snapshot, getRecord } from './scenarios.mjs';
import { Engine, FIELDS } from '../public/vinyl/src/engine.js';
import { alphaForRadius, stylusXY } from '../public/vinyl/src/geometry.js';
import { CTL, createKernel } from '../public/vinyl/src/wasm-kernel.js';

const bytes = readFileSync(new URL('../public/vinyl/src/engine.wasm', import.meta.url));
const fail = (msg) => { console.error('wasm-physics: FAILED ' + msg); process.exit(1); };
const ctx = { record: getRecord };

// an engine on a kernel of its own that runs the Rust loop
function wasmEngine(fs, options) {
  const k = createKernel(bytes, options), e = new Engine(fs, k);
  if (!k.process) fail('kernel.process is missing');
  k.setGroove(e.reader.up);
  e.process = (L, R, n) => k.process(e, L, R, n);
  return e;
}

// what a value of snapshot() is, for messages
const NAMES = [...FIELDS, ...Array.from({ length: 6 }, (_, i) => `s[${i + 26}]`), ...Array.from({ length: 12 }, (_, i) => `fz[${i}]`), ...Array.from({ length: 12 }, (_, i) => `ru[${i}]`),
  ...['nIn', 'nOut', 'loss', 'cnt', 'peak', 'theta', 'r', 'err', 'vg', 'hc', 'xg'].map((k) => `tel.${k}`),
  'cueUp', 'hOn', 'hAl', 'auto', 'autoAl', 'hpOn', 'hpT', 'kick', 'motor', 'brake', 'blown', 'wSet', 'computed', ...['xi', 'ze', 'zb', 'al', 'wp', 'xid', 'zed'].map((k) => `blownWhy.${k}`)];
const nameOf = (i, n) => (i < n ? `outL[${i}]` : i < 2 * n ? `outR[${i - n}]` : NAMES[i - 2 * n]);

const show = (v) => (Object.is(v, -0) ? '-0' : v);
const raw = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
function same(where, name, want, got) {
  if (want.length === got.length && raw(want).equals(raw(got))) return;   // the bytes settle nearly every case; not NaNs
  const i = want.findIndex((v, j) => !Object.is(v, got[j]));
  if (i >= 0 || want.length !== got.length) fail(`${where}: ${typeof name === 'string' ? `${name}[${i}]` : name(i)} is ${show(got[i])}, expected ${show(want[i])}`);
}
const ARRAYS = { ringL: (e) => e.ringL, ringR: (e) => e.ringR, wIn: (e) => e.wIn, wOut: (e) => e.wOut, tag: (e) => e.reader.tag };
const TYPES = ['cueUp', 'hOn', 'hAl', 'auto', 'kick', 'blown', 'blownWhy'];
function compare(where, a, b, [aL, aR], [bL, bR]) {
  const want = snapshot(a, aL, aR);
  if (want.length !== 2 * aL.length + NAMES.length) fail('snapshot() has changed: update NAMES');
  same(where, (i) => nameOf(i, aL.length), want, snapshot(b, bL, bR));
  for (const [name, get] of Object.entries(ARRAYS)) same(where, name, get(a), get(b));
  a.reader.blk.forEach((blk, s) => same(where, `blk[${s}]`, blk, b.reader.blk[s]));
  for (const k of TYPES) if (typeof a[k] !== typeof b[k]) fail(`${where}: ${k} is a ${typeof b[k]}, expected a ${typeof a[k]}`);
}
const telemetry = (where, a, b) => {
  const want = a.telemetry(), got = b.telemetry();
  for (const k in want) if (!Object.is(want[k], got[k])) fail(`${where}: telemetry ${k} is ${show(got[k])}, expected ${show(want[k])}`);
};

// plays a scenario on both engines side by side, as runScenario does on one; returns [JS, WASM]
function play(sc, { block = 128, blocks = sc.blocks } = {}) {
  const pair = [new Engine(sc.fs), wasmEngine(sc.fs)], out = pair.map(() => [new Float32Array(block), new Float32Array(block)]);
  const size = pair[1].kernel.exports.memory.buffer.byteLength;
  for (const e of pair) { e.setStylus(sc.stylus); if (sc.record) e.setRecord(getRecord(sc.record)); sc.start?.(e, ctx); }
  for (let i = 0; i < blocks; i++) {
    pair.forEach((e, j) => { sc.at?.[i]?.(e, ctx); e.process(...out[j], block); });
    const where = `${sc.name}, block ${i}`;
    compare(where, ...pair, ...out);
    if ((i + 1) % 375 === 0 || i === blocks - 1) telemetry(where, ...pair);
  }
  if (pair[1].kernel.exports.memory.buffer.byteLength !== size) fail(`${sc.name}: memory grew`);
  return pair;
}

const find = (name) => SCENARIOS.find((sc) => sc.name === name);
const track = find('track-elliptical-48000-pressed');

// --- time per block of 128 samples, alternating the two. First, because the broken states below spoil the JIT's code for the JS loop. ---
const times = [];
for (const stylus of ['conical', 'elliptical', 'microline']) {
  const pair = [new Engine(48000), wasmEngine(48000)], ms = [[], []], L = new Float32Array(128), R = new Float32Array(128);
  for (const e of pair) { e.setStylus(stylus); e.setRecord(getRecord('pressed')); track.start(e); }
  for (let i = 0; i < 1400; i++) pair.forEach((e, j) => { const t = performance.now(); e.process(L, R, 128); ms[j].push(performance.now() - t); });
  const stats = ms.map((a) => { const x = a.slice(400).sort((p, q) => p - q); return [x.reduce((p, q) => p + q) / 1000, x[500], x[990]].map((v) => v.toFixed(3)).join(' '); });
  times.push(`${stylus} ${stats.join(' / ')}`);
}

for (const sc of SCENARIOS) play(sc);
for (const fs of [22050, 192000]) play({ ...track, name: `track at ${fs}`, fs, blocks: Math.round(fs / 256) });
// other block sizes, with something happening in between
const knocked = { ...find('scratch'), at: { 3: (e) => e.bump(4), 5: (e) => { e.platterHand(true); e.platterMove(-0.3); }, 7: (e) => e.platterHand(false), 8: (e) => e.cueTo(e.al - 0.01) } };
for (const [block, blocks] of [[1, 5000], [480, 60], [4800, 12], [8192, 9]]) play({ ...knocked, name: `blocks of ${block}` }, { block, blocks });

// no state, however broken, may trap or play differently
const WILD = [NaN, Infinity, -Infinity, 1e300, -1e300, 3e9, -3e9, -1, -0];
for (const field of FIELDS) for (const v of WILD) play({ ...track, name: `${field} = ${v}`, at: { 6: (e) => { e[field] = v; } } }, { blocks: 9 });

// Math.round on an exact half: outside the lead-in, with the platter still, the tip half a turn before the start of the groove
const half = play({ ...track, name: 'half a turn', record: 'clean', start: (e) => {
  e.p.rumble = 0;
  for (let al = alphaForRadius(0.1495); ; al += 1e-9) {
    const [x, y] = stylusXY(al), at = Math.atan2(y, x);
    if (at + (Math.PI - at) === Math.PI) { e.al = al; e.thp = Math.PI - at; break; }
  }
} }, { block: 1, blocks: 1 });
if (!Object.is(half[0].gn, -0)) fail(`half a turn: the groove is ${half[0].gn}, so nothing was rounded from -0.5`);

// --- what kernel.process refuses, and a call that dies half-way: the engine's own fields stay as they were ---
const own = (e) => JSON.stringify([e.tel, e.cueUp, e.hOn, e.hAl, e.auto, e.kick, e.rand.state, e.reader.computed, String(e.blown), String(e.blownWhy)]);
function throws(name, e, n, reason, touches) {
  const L = new Float32Array(9000).fill(7), R = L.slice(), before = own(e), { s, ctl } = e.kernel.views, mem = [s.slice(), ctl.slice()];
  let error;
  try { e.process(L, R, n); } catch (err) { error = err; }
  if (!reason.test(error?.message)) fail(`${name}: ${error ? `unclear error "${error.message}"` : 'accepted'}`);
  if (own(e) !== before || !L.every((x) => x === 7) || !R.every((x) => x === 7)) fail(`${name}: something was copied back`);
  if (!touches) { same(name, 's', mem[0], s); same(name, 'ctl', mem[1], ctl); }
}
const ready = (options, rec = getRecord('pressed')) => { const e = wasmEngine(48000, options); e.setRecord(rec); track.start(e); e.bump(1); return e; };
const term = { k: 1, amp: 1e-4, ph: 0 };
throws('4 warp terms', ready({}, { ...getRecord('pressed'), warp: [term, term, term, term] }), 128, /warp/);
throws('8193 samples', ready(), 8193, /8192/);
throws('-1 samples', ready(), -1, /8192/);
const other = ready(); other.rec = getRecord('clean');
throws('a record the kernel does not have', other, 128, /record/);
let calls = 0;
throws('an import that throws', ready({ math: { sin: Math.sin, cos: Math.cos, atan2: Math.atan2, exp: Math.exp, hypot: (x, y) => { if (++calls > 50) throw new Error('boom'); return Math.hypot(x, y); } } }), 128, /boom/, true);

console.log('wasm-physics: ms per block (mean p50 p99), JS / WASM:', times.join(', '));
console.log(`wasm-physics: ${SCENARIOS.length} scenarios match (${Object.keys(CTL).length} control slots)`);
