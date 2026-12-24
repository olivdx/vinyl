// The worklet plays with WASM, switches engine while playing, and falls back to JS whatever is wrong with engine.wasm.
import { readFileSync } from 'node:fs';
import { SCENARIOS, getRecord } from './scenarios.mjs';

const bytes = readFileSync(new URL('../public/vinyl/src/engine.wasm', import.meta.url));
const wasm = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
const fail = (msg) => { console.error('wasm-worklet: FAILED ' + msg); process.exit(1); };
const check = (name, ok) => { if (!ok) fail(name); };

// what an AudioWorkletGlobalScope has, and not what Chrome's lacks
let Turntable;
globalThis.sampleRate = 48000;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { posted: [], postMessage(m) { this.posted.push(m); } }; } };
globalThis.registerProcessor = (name, C) => { Turntable = C; };
const clock = (performance) => Object.defineProperty(globalThis, 'performance', { value: performance, configurable: true, writable: true });
for (const k of ['fetch', 'TextDecoder']) Object.defineProperty(globalThis, k, { value: undefined });
clock(undefined);
await import('../public/vinyl/src/worklet.js');

const { start } = SCENARIOS.find((sc) => sc.name === 'track-elliptical-48000-pressed');
const make = (processorOptions) => new Turntable({ processorOptions });
const say = (t, data) => t.port.onmessage({ data });
const posted = (t, kind) => t.port.posted.filter((m) => m.t === kind);
// plays from the needle drop; `at[i]` runs before block i. Returns all samples.
function play(name, t, blocks, at = {}, rec = getRecord('pressed')) {
  say(t, { t: 'record', rec, seq: 1 }); start(t.e);
  const all = new Float32Array(blocks * 256);
  for (let i = 0; i < blocks; i++) {
    at[i]?.(t);
    const out = [new Float32Array(128), new Float32Array(128)];
    check(`${name}: process ended in block ${i}`, t.process([], [out]) === true);
    all.set(out[0], i * 256); all.set(out[1], i * 256 + 128);
  }
  return all;
}
const same = (name, got, want) => { const i = want.findIndex((v, j) => !Object.is(v, got[j])); if (i >= 0) fail(`${name}: differs from JS in block ${i >> 8}`); };
const N = 300, onJs = make({ wasm, backend: 'js' }), want = play('js', onJs, N);
check('silence', want.some((x) => Math.abs(x) > 0.01));
check('js chosen', posted(onJs, 'tel').length === 50 && posted(onJs, 'tel').every((m) => m.backend === 'js' && m.wasmOk === true) && !posted(onJs, 'log').length);

// WASM
{
  const t = make({ wasm, backend: 'wasm' });
  check('ready', posted(t, 'ready').length === 1 && t.port.posted.length === 1);
  same('wasm', play('wasm', t, N), want);
  check('wasm: telemetry', posted(t, 'tel').every((m) => m.backend === 'wasm' && m.wasmOk === true && m.cbMax === null));
  check('wasm: logs', !posted(t, 'log').length);
}

// no usable engine.wasm. The last one is whole and links, but its abi() returns 99.
const str = (s) => [s.length, ...Buffer.from(s)], section = (id, ...b) => [id, b.length, ...b];
const otherAbi = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, ...section(1, 1, 0x60, 0, 1, 0x7f), ...section(3, 1, 0), ...section(7, 1, ...str('abi'), 0, 0), ...section(10, 1, 5, 0, 0x41, 0xe3, 0, 0x0b)]).buffer;
for (const [name, options, reason] of [
  ['null', { wasm: null, backend: 'wasm' }, /download/], ['no options', undefined, /download/],
  ['garbage', { wasm: new Uint8Array(4096).fill(7).buffer, backend: 'wasm' }, /compile/], ['other abi', { wasm: otherAbi, backend: 'wasm' }, /ABI 99/],
]) {
  const t = make(options), logs = posted(t, 'log');
  check(`${name}: not ready`, posted(t, 'ready').length === 1);
  check(`${name}: logs ${JSON.stringify(logs)}`, logs.length === 1 && reason.test(logs[0].msg));
  same(name, play(name, t, N, { 100: () => say(t, { t: 'engine', backend: 'wasm' }) }), want);
  check(`${name}: telemetry`, posted(t, 'tel').every((m) => m.backend === 'js' && m.wasmOk === false));
  check(`${name}: logged again`, posted(t, 'log').length === 1);
}

// the page runs blocks before the record arrives
{
  const [js, t] = ['js', 'wasm'].map((backend) => make({ wasm, backend }));
  const [a, b] = [js, t].map((x) => { const out = [new Float32Array(128), new Float32Array(128)]; x.process([], [out]); return Float32Array.of(...out[0], ...out[1]); });
  check(`before the record: ${t.e.backend}, logs ${JSON.stringify(posted(t, 'log'))}`, t.e.backend === 'wasm' && !posted(t, 'log').length);
  same('before the record', b, a);
  same('record after a block', play('record after a block', t, 60), play('js, record after a block', js, 60));
  check('record after a block: telemetry', posted(t, 'tel').every((m) => m.backend === 'wasm' && m.wasmOk === true));
}

// switching while it plays: telemetry comes every 6 blocks
{
  const t = make({ wasm, backend: 'wasm' }), to = (backend) => () => say(t, { t: 'engine', backend });
  same('switching', play('switching', t, N, { 60: to('js'), 120: to('wasm'), 180: to('js'), 240: to('wasm') }), want);
  posted(t, 'tel').forEach((m, i) => check(`switching: telemetry ${i} says ${m.backend}`, m.backend === (Math.floor(i / 10) % 2 ? 'js' : 'wasm') && m.wasmOk === true));
}

// WASM is chosen but cannot play this record: the telemetry says what plays, not what was asked for
{
  const t = make({ wasm, backend: 'wasm' }), rec = getRecord('pressed'), rTab = new Float64Array(131074).fill(rec.rTab.at(-1));
  rTab.set(rec.rTab);
  same('long record', play('long record', t, 60, {}, { ...rec, rTab }), want.subarray(0, 60 * 256));
  check('long record: telemetry', posted(t, 'tel').every((m) => m.backend === 'js' && m.wasmOk === true));
  check('long record: logs', posted(t, 'log').length === 1);
}

// WASM dies while it plays: the read of the outer wall throws once. Also when the report of it throws.
for (const deaf of [false, true]) {
  const name = deaf ? 'failure, log throws' : 'failure', rec = getRecord('pressed'), t = make({ wasm, backend: 'wasm' });
  let armed = false;
  const trap = { ...rec, get wallOut() { if (armed) { armed = false; throw new Error('boom'); } return rec.wallOut; } };
  const { port } = t, { postMessage } = port;
  if (deaf) port.postMessage = (m) => { if (m.t === 'log') throw new Error('closed'); postMessage.call(port, m); };
  same(name, play(name, t, N, { 100: () => { armed = true; } }, trap), want);
  check(`${name}: never happened`, !armed);
  const logs = posted(t, 'log'), tel = posted(t, 'tel');
  check(`${name}: logs ${JSON.stringify(logs)}`, deaf ? !logs.length : logs.length === 1 && /boom/.test(logs[0].msg));
  check(`${name}: telemetry`, tel[0].backend === 'wasm' && tel[0].wasmOk && tel.at(-1).backend === 'js' && tel.at(-1).wasmOk === false);
}

// the longest callback of the last half second (192 blocks, as it is taken with the telemetry), where there is a clock for it
{
  let now = 0, calls = 0, block = 0;
  clock({ now: () => { if (calls++ & 1) now += ++block === 50 ? 2 : 0.5; return now; } });
  const t = make({ wasm, backend: 'wasm' });
  play('cbMax', t, 400);
  const got = [186, 192, 378, 384].map((b) => posted(t, 'tel')[b / 6 - 1].cbMax);
  check(`cbMax ${got}`, String(got) === String([null, 2, 2, 0.5]));
}

console.log('wasm-worklet: ok');
