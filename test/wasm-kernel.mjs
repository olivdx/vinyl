// An Engine whose state lives in a WASM kernel's memory, still running the JS code, plays exactly like one without.
import { readFileSync } from 'node:fs';
import { SCENARIOS, runScenario, snapshot, getRecord } from './scenarios.mjs';
import { Engine } from '../public/vinyl/src/engine.js';
import { GrooveReader } from '../public/vinyl/src/groove.js';
import { createKernel } from '../public/vinyl/src/wasm-kernel.js';
import { rng } from '../public/vinyl/src/dsp.js';

const bytes = readFileSync(new URL('../public/vinyl/src/engine.wasm', import.meta.url));
const fail = (msg) => { console.error('wasm-kernel: FAILED ' + msg); process.exit(1); };
const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

// every array the two backends share: [name, the engine's array, the kernel's view, where in that view it starts]
const shared = (e, v) => [
  ...['s', 'fz', 'ru', 'C', 'H', 'ringL', 'ringR', 'wIn', 'wOut'].map((k) => [k, e[k], v[k], 0]),
  ...['tag', 'up', 'fine', 'cap'].map((k) => [k, e.reader[k], v[k], 0]),
  ...e.reader.blk.map((a, s) => [`blk[${s}]`, a, v.blk, s * 4096]),
];
const inMemory = (when, e, k) => {
  for (const [name, a, view, at] of shared(e, k.views))
    if (a.buffer !== k.exports.memory.buffer || a.byteOffset !== view.byteOffset + at * view.BYTES_PER_ELEMENT) fail(`${when}: ${name} is not on the kernel's memory`);
};

// a new engine is the same with and without a kernel: oversampling 8 and 2
for (const fs of [44100, 192000]) {
  const k = createKernel(bytes), plain = new Engine(fs), e = new Engine(fs, k);
  if (plain.backend !== 'js' || e.backend !== 'js') fail('backend is not js');
  inMemory(`new engine at ${fs}`, e, k);
  const want = shared(plain, k.views);
  shared(e, k.views).forEach(([name, a], i) => { if (!same(a, want[i][1])) fail(`new engine at ${fs}: ${name} differs`); });
}

// An empty cache slot is tagged -1, and a kernel's memory starts at 0, which would read as block 0. Asked of the
// reader alone: the engine's first setStylus empties the cache again, which would hide it.
if (!new GrooveReader(createKernel(bytes).views).tag.every((t) => t === -1)) fail('the tags of a new reader are not -1');

// plays both and compares after every block; returns the kernel
function compare(sc) {
  const want = [];
  runScenario(sc, (fs) => new Engine(fs), (i, e, L, R) => want.push(snapshot(e, L, R)));
  const k = createKernel(bytes), size = k.exports.memory.buffer.byteLength;
  let e;
  runScenario(sc, (fs) => (e = new Engine(fs, k)), (i, eng, L, R) => {
    const got = snapshot(eng, L, R);
    if (!same(got, want[i])) fail(`${sc.name} differs in block ${i}, value ${got.findIndex((v, j) => !Object.is(v, want[i][j]))}`);
  });
  inMemory(sc.name, e, k);
  if (k.exports.memory.buffer.byteLength !== size) fail(`${sc.name}: memory grew`);
  if (e.rec && e.rec.rTab.length <= k.views.rTab.length && !same(k.views.rTab.subarray(0, e.rec.rTab.length), e.rec.rTab)) fail(`${sc.name}: the kernel does not have the record`);
  return k;
}
for (const sc of SCENARIOS) compare(sc);

// a record too long for the kernel is still played by the JS code
const rec = getRecord('pressed'), rTab = new Float64Array(131074).fill(rec.rTab.at(-1));
rTab.set(rec.rTab);
const long = { ...SCENARIOS.find((sc) => sc.name === 'needle-drop'), name: 'long-table', record: null };
const start = long.start;
long.start = (e, ctx) => { e.setRecord({ ...rec, rTab }); start(e, ctx); };
if (compare(long).views.rTab.some((x) => x !== 0)) fail('long-table: the kernel took the table');

// a generator resumed from a saved state goes on with the same numbers
const a = rng(12345), b = rng(1), next = (r) => Array.from({ length: 100 }, (_, i) => (i % 3 ? r() : r.gauss()));
next(a);
const at = a.state, want = next(a);
a.state = at; b.state = at;
if (!same(next(a), want) || !same(next(b), want)) fail('rng does not resume from a saved state');

console.log(`wasm-kernel: ${SCENARIOS.length} scenarios match`);
