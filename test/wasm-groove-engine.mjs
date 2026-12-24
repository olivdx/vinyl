// An Engine running the JS physics on groove blocks computed by engine.wasm plays exactly like plain JS.
import { readFileSync } from 'node:fs';
import { SCENARIOS, runScenario, snapshot, getRecord } from './scenarios.mjs';
import { Engine, STYLI } from '../public/vinyl/src/engine.js';
import { CTL, createKernel } from '../public/vinyl/src/wasm-kernel.js';

const bytes = readFileSync(new URL('../public/vinyl/src/engine.wasm', import.meta.url));
const fail = (msg) => { console.error('wasm-groove-engine: FAILED ' + msg); process.exit(1); };

// a kernel that counts the blocks asked of it
let calls = 0;
function countingKernel() {
  const k = createKernel(bytes), { groove_compute } = k.exports;
  k.exports = { ...k.exports, groove_compute: (b) => { calls++; groove_compute(b); } };
  return k;
}

// the kernel has the tip's radius from the start, and after every change of stylus
const k = countingKernel(), fresh = new Engine(48000, k);
if (fresh.reader.useKernel !== false) fail('useKernel is not false to begin with');
for (const stylus of [fresh.stylus, ...Object.keys(STYLI), 'conical']) {
  fresh.setStylus(stylus);
  if (k.views.ctl[CTL.rScan] !== STYLI[stylus].scan) fail(`the kernel has the wrong tip radius for ${stylus}`);
}

function play(sc, makeEngine, onBlock) {
  let e;
  runScenario(sc, (fs) => (e = makeEngine(fs)), onBlock);
  return e;
}
const plain = (sc) => {
  const want = [];
  play(sc, (fs) => new Engine(fs), (i, e, L, R) => want.push(snapshot(e, L, R)));
  return want;
};
// plays with useKernel on, or switched every `every` blocks; compares after every block
function compare(sc, want, every) {
  calls = 0;
  const e = play(sc, (fs) => { const e = new Engine(fs, countingKernel()); e.reader.useKernel = true; return e; }, (i, e, L, R) => {
    const got = snapshot(e, L, R), at = got.findIndex((v, j) => !Object.is(v, want[i][j]));
    if (got.length !== want[i].length || at >= 0) fail(`${sc.name}${every ? ', switching' : ''} differs in block ${i}, value ${at}`);
    if (every && (i + 1) % every === 0) e.reader.useKernel = !e.reader.useKernel;
  });
  return e.reader.computed;
}

let total = 0, mixed = 0;
for (const sc of SCENARIOS) {
  const want = plain(sc), computed = compare(sc, want);
  if (calls !== computed) fail(`${sc.name}: ${calls} of ${computed} blocks came from the kernel`);
  total += computed;
  compare(sc, want, 50);
  mixed += calls;
}
if (!total || !mixed || mixed >= total) fail(`switching: ${mixed} of ${total} blocks came from the kernel`);

// A record too long for the kernel: the JS code computes its blocks. The next record that fits uses the kernel again.
const rec = getRecord('pressed'), rTab = new Float64Array(131074).fill(rec.rTab.at(-1));
rTab.set(rec.rTab);
const base = SCENARIOS.find((sc) => sc.name === 'needle-drop');
const long = { ...base, name: 'long-table', record: null, start: (e, ctx) => { e.setRecord({ ...rec, rTab }); base.start(e, ctx); } };
const computed = compare(long, plain(long));
if (!computed || calls) fail(`long-table: ${calls} of ${computed} blocks came from the kernel`);

let before;
const after = { ...long, name: 'long-then-short', at: { ...long.at, 200: (e) => { before = calls; e.setRecord(getRecord('other')); } } };
compare(after, plain(after));
if (before !== 0 || !calls) fail(`long-then-short: the kernel computed ${before} blocks before the change, ${calls} in all`);

console.log(`wasm-groove-engine: ${SCENARIOS.length} scenarios match (${total} blocks from the kernel)`);
