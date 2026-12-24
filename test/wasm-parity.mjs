// An Engine that switches between JS and WASM, or falls back to JS, plays exactly like one that only ever ran JS.
import { readFileSync } from 'node:fs';
import { SCENARIOS, SNAPSHOT_FIELDS, fieldName, runScenario, snapshot, getRecord } from './scenarios.mjs';
import { Engine } from '../public/vinyl/src/engine.js';
import { createKernel } from '../public/vinyl/src/wasm-kernel.js';

const bytes = readFileSync(new URL('../public/vinyl/src/engine.wasm', import.meta.url));
const fail = (msg) => { console.error('wasm-parity: FAILED ' + msg); process.exit(1); };
const find = (name) => SCENARIOS.find((sc) => sc.name === name);
const track = find('track-elliptical-48000-pressed');

// what a block leaves behind, with the arrays that snapshot() omits
const state = (e, L, R) => ({ snap: snapshot(e, L, R), wj0: e.wj0, wIn: e.wIn.slice(), wOut: e.wOut.slice(), ringL: e.ringL.slice(), ringR: e.ringR.slice(), tag: e.reader.tag.slice() });
const same = (where, name, want, got) => { const i = want.findIndex((v, j) => !Object.is(v, got[j])); if (i >= 0) fail(`${where}: ${name}[${i}] is ${got[i]}, expected ${want[i]}`); };
function compare(where, want, got, except = []) {
  const n = (want.snap.length - SNAPSHOT_FIELDS) / 2;
  const i = want.snap.findIndex((v, j) => !Object.is(v, got.snap[j]) && !except.includes(fieldName(j, n)));
  if (i >= 0 || want.snap.length !== got.snap.length) fail(`${where}: ${fieldName(i, n)} is ${got.snap[i]}, expected ${want.snap[i]}`);
  same(where, 'ringL', want.ringL, got.ringL); same(where, 'ringR', want.ringR, got.ringR);
  if (!except.includes('computed')) same(where, 'tag', want.tag, got.tag);   // the cache is emptied by a recovery
  if (want.wj0 === -1e9 || got.wj0 === -1e9) return;   // no window; other negative offsets are before the start of the groove
  // the two windows may start at different places, but hold the same offsets where they overlap
  for (const k of ['wIn', 'wOut']) for (let j = Math.max(want.wj0, got.wj0); j < Math.min(want.wj0, got.wj0) + 128; j++)
    if (!Object.is(want[k][j - want.wj0], got[k][j - got.wj0])) fail(`${where}: ${k} differs at offset ${j}`);
}
const plain = (sc) => {
  const want = [];
  runScenario(sc, (fs) => new Engine(fs), (i, e, L, R) => { want.push(state(e, L, R)); want.blk = e.reader.blk; });
  return want;
};

// an engine set to WASM. `log`: the reasons it gave for falling back, and how many blocks and Math calls WASM made.
function wasmEngine(fs, sin = Math.sin) {
  const log = { reasons: [], blocks: 0, sin: 0 };
  const kernel = createKernel(bytes, { math: { sin: (x) => { log.sin++; return sin(x); }, cos: Math.cos, atan2: Math.atan2, hypot: Math.hypot, exp: Math.exp } });
  const { process } = kernel, { memory } = kernel.exports, size = memory.buffer.byteLength;
  kernel.process = (...a) => { log.blocks++; process(...a); };
  const e = new Engine(fs, kernel);
  if (e.backend !== 'js' || e.onFallback !== null) fail('a new engine is not on JS, or has an onFallback');
  if (e.setBackend('wasm') !== true) fail('setBackend(wasm) is not true');
  e.onFallback = (why) => log.reasons.push(why);
  log.memory = (name) => { if (memory.buffer.byteLength !== size) fail(`${name}: memory grew`); };
  return { e, log };
}

// Plays `sc` on a WASM engine and compares every block. `after(i, e, log)` runs after block i; `except(i, e)`: fields to leave out.
function play(sc, want, { after, except, sin } = {}) {
  let e, log;
  runScenario(sc, (fs) => ({ e, log } = wasmEngine(fs, sin)).e, (i, eng, L, R) => {
    compare(`${sc.name}, block ${i} (${e.backend})`, want[i], state(e, L, R), except?.(i, e));
    after?.(i, e, log);
  });
  if (!log.reasons.some((why) => /boom/.test(why))) want.blk.forEach((blk, s) => same(`${sc.name}, at the end`, `blk[${s}]`, blk, e.reader.blk[s]));
  log.memory(sc.name);
  return { e, log };
}

// --- switching every 7 blocks; WASM has blocks 0-6, 14-20 and so on ---
const onWasm = (i) => Math.floor(i / 7) % 2 === 0;
// the changes come right before the first block after a switch, in both directions
const changes = { ...track, name: 'changes at a switch', blocks: 220, at: {
  119: (e) => e.setStylus('conical'), 126: (e) => e.setStylus('microline'),
  133: (e, ctx) => e.setRecord(ctx.record('other')), 154: (e, ctx) => e.setRecord(ctx.record('pressed')),
} };
for (const sc of [...SCENARIOS, changes]) {
  const { log } = play(sc, plain(sc), { after: (i, e) => {
    if (e.backend !== (onWasm(i) ? 'wasm' : 'js')) fail(`${sc.name}, block ${i}: backend is ${e.backend}`);
    if (!e.setBackend(onWasm(i + 1) ? 'wasm' : 'js')) fail(`${sc.name}: setBackend is false`);
  } });
  const n = Array.from({ length: sc.blocks }, (_, i) => i).filter(onWasm).length;
  if (log.blocks !== n || log.reasons.length) fail(`${sc.name}: WASM played ${log.blocks} blocks, expected ${n}; fallbacks: ${log.reasons}`);
}

// --- a call that dies half-way ---
// After the recovery the cache is empty, so `computed` differs; and the wall window is read again at once, so it starts
// elsewhere (wj0) until something empties it in both engines. That is what the change of stylus is for.
const LATE = 250;
const late = (sc) => ({ ...sc, blocks: 300, at: { ...sc.at, [LATE]: (e) => e.setStylus('conical') } });
// `arm` runs before block `from`; the failure may come some blocks later.
function dies(name, sc, want, from, arm, sin) {
  let at = -1, before = 0, computed = 0, calls = 0;
  const armed = { ...sc, name, at: { ...sc.at, [from]: (e, ctx) => { sc.at?.[from]?.(e, ctx); arm(); } } };
  const { e, log } = play(armed, want, {
    sin,
    except: (i, e) => (e.backend === 'wasm' ? [] : i < LATE ? ['computed', 'wj0'] : ['computed']),
    after: (i, e, log) => {
      if (at < 0 && e.backend === 'js') {
        at = i; calls = log.sin;
        if (calls - before < 10) fail(`${name}: died at the very start of the block`);
        const filled = e.reader.tag.filter((t) => t !== -1).length;
        if (filled !== e.reader.computed - computed) fail(`${name}: ${filled} groove blocks in the cache, but ${e.reader.computed - computed} computed since`);
      }
      before = log.sin; computed = e.reader.computed;
    },
  });
  if (at < from || at >= LATE) fail(`${name}: died in block ${at}`);
  if (e.kernel !== null || e.reader.kernel !== null) fail(`${name}: the engine or its reader still has the kernel`);
  if (e.backend !== 'js' || e.setBackend('wasm') !== false || e.setBackend('js') !== true) fail(`${name}: not on JS for good`);
  if (log.reasons.length !== 1 || !/boom/.test(log.reasons[0])) fail(`${name}: reasons given: ${JSON.stringify(log.reasons)}`);
  if (log.blocks !== at + 1 || log.sin !== calls) fail(`${name}: WASM was called after it died in block ${at}`);
}
// bump-hard: in block 75 the knock is still to be taken from the engine
for (const [base, from] of [[track, 60], [find('scratch'), 100], [find('bump-hard'), 75]]) {
  const sc = late(base), want = plain(sc);
  let left = Infinity;   // sin calls until it throws
  dies(`${base.name}, sin throws`, sc, want, from, () => { left = 200; }, (x) => { if (--left === 0) throw new Error('boom'); return Math.sin(x); });

  // the kernel's load_wall reads rec.wallOut for the second wall, and so does the JS code, when it is its turn
  const rec = getRecord(base.record);
  let armed = false;
  const trap = { ...rec, get wallOut() { if (armed) { armed = false; throw new Error('boom'); } return rec.wallOut; } };
  dies(`${base.name}, load_wall throws`, { ...sc, record: null, start: (e, ctx) => { e.setRecord(trap); sc.start(e, ctx); } }, want, from, () => { armed = true; });
}

// --- what the kernel cannot play: JS does, for as long as it lasts, and says so once ---
const rec = getRecord('pressed'), rTab = new Float64Array(131074).fill(rec.rTab.at(-1)), term = { k: 1, amp: 1e-5, ph: 0 };
rTab.set(rec.rTab);
for (const [name, bad] of [['long table', { ...rec, rTab }], ['4 warp terms', { ...rec, warp: [term, term, term, term] }]]) {
  // bad, good, bad again; the choice made anew while it is bad
  const sc = { ...track, name, blocks: 260, record: null, start: (e, ctx) => { e.setRecord(bad); track.start(e, ctx); },
    at: { 100: (e, ctx) => e.setRecord(ctx.record('other')), 200: (e) => e.setRecord(bad) } };
  const { log } = play(sc, plain(sc), { after: (i, e, log) => {
    const good = i >= 100 && i < 200, times = i < 200 ? 1 : 2;
    if (e.backend !== (good ? 'wasm' : 'js')) fail(`${name}, block ${i}: backend is ${e.backend}`);
    if (log.reasons.length !== times) fail(`${name}, block ${i}: ${log.reasons.length} reports, expected ${times}`);
    if (i === 50 && e.setBackend('wasm') !== true) fail(`${name}: setBackend(wasm) is not true`);
  } });
  if (log.blocks !== 100) fail(`${name}: WASM played ${log.blocks} blocks, expected 100`);
}
{
  const a = new Engine(48000), { e: b, log } = wasmEngine(48000);
  for (const e of [a, b]) { e.setStylus('elliptical'); e.setRecord(rec); track.start(e); }
  for (const [i, n] of [128, 8192, 8193, 9000, 128, 8193, 128].entries()) {
    const [want, got] = [a, b].map((e) => { const L = new Float32Array(n), R = new Float32Array(n); e.process(L, R, n); return state(e, L, R); });
    compare(`${n} samples, call ${i}`, want, got);
    if (b.backend !== (n > 8192 ? 'js' : 'wasm')) fail(`${n} samples: backend is ${b.backend}`);
    if (log.reasons.length !== [0, 0, 1, 1, 1, 2, 2][i]) fail(`${n} samples, call ${i}: ${log.reasons.length} reports`);
  }
  log.memory('block sizes');
}
// an onFallback that throws does not get out of process()
{
  const a = new Engine(48000), { e: b } = wasmEngine(48000), L = new Float32Array(128), R = new Float32Array(128);
  let calls = 0;
  b.onFallback = () => { calls++; throw new Error('from onFallback'); };
  for (const e of [a, b]) { e.setRecord({ ...rec, rTab }); track.start(e); }
  for (let i = 0; i < 3; i++) {
    a.process(L, R, 128); const want = state(a, L, R);
    try { b.process(L, R, 128); } catch (err) { fail(`onFallback: ${err.message}`); }
    compare(`onFallback throws, block ${i}`, want, state(b, L, R));
  }
  if (calls !== 1) fail(`onFallback: called ${calls} times`);
}
// an unknown name is refused and changes nothing
{
  const { e } = wasmEngine(48000), out = new Float32Array(128);
  if (e.setBackend('asm') !== false) fail('setBackend(asm) is not false');
  e.process(out, out.slice(), 128);
  if (e.backend !== 'wasm') fail(`after setBackend(asm): backend is ${e.backend}`);
}
// without a kernel there is nothing to switch to
{
  const e = new Engine(48000);
  if (e.setBackend('wasm') !== false || e.setBackend('js') !== true || e.backend !== 'js') fail('an engine without a kernel');
}

console.log(`wasm-parity: ${SCENARIOS.length} scenarios match while switching`);
