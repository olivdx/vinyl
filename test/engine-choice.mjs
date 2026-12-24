// engine-choice.js: the remembered engine, and a kernel download that always settles within its limit.
import assert from 'node:assert/strict';
import { DEFAULT_BACKEND, readChoice, saveChoice, fetchKernelBytes } from '../public/vinyl/src/engine-choice.js';

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));

const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
const boom = () => { throw new Error('blocked'); };

// the choice
assert.equal(DEFAULT_BACKEND, 'wasm');
for (const b of ['js', 'wasm']) {
  const s = mem();
  saveChoice(s, b);
  assert.equal(s.m.get('vinyl.engine'), b);
  assert.equal(readChoice(s), b);
  saveChoice(() => s, b);
  assert.equal(readChoice(() => s), b);
}
assert.equal(readChoice(mem()), 'wasm', 'empty storage');
assert.equal(readChoice(mem({ 'vinyl.engine': 'asm' })), 'wasm', 'unknown value');
for (const [name, s] of [['null', null], ['null from getter', () => null], ['throwing getter', boom], ['throwing getItem/setItem', { getItem: boom, setItem: boom }]]) {
  assert.equal(readChoice(s), 'wasm', name);
  assert.doesNotThrow(() => saveChoice(s, 'js'), name);
}

// the download
const T = 50;
const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 255);
const never = () => new Promise(() => {});
const after = (ms, f) => new Promise((ok, fail) => setTimeout(() => { try { ok(f()); } catch (e) { fail(e); } }, ms));
const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
const get = (fetch, timeoutMs = T) => fetchKernelBytes('engine.wasm', { timeoutMs, fetch });

let url;
const got = await get((u) => { url = u; return Promise.resolve(new Response(bytes)); }, 60000);
assert.equal(url, 'engine.wasm');
assert.ok(got instanceof ArrayBuffer);
assert.deepEqual(new Uint8Array(got), bytes);
assert.equal(timers(), 0, 'timer left after success');
assert.deepEqual(new Uint8Array(await fetchKernelBytes('data:application/wasm;base64,AGFzbQ==')), bytes.slice(0, 4), 'default fetch');

let refused;
assert.equal(await get(async (u, o) => { refused = o.signal; return new Response('no', { status: 404 }); }, 60000), null, '404');
assert.equal(refused.aborted, true, '404: the body is left open');
assert.equal(await get(() => Promise.reject(new TypeError('network')), 60000), null, 'rejected fetch');
assert.equal(await get(boom, 60000), null, 'synchronous throw');
assert.equal(await get(async () => ({ ok: true, arrayBuffer: () => Promise.reject(new Error('cut')) }), 60000), null, 'body rejects');
assert.equal(timers(), 0, 'timer left after failure');

// timeouts: these fakes ignore the abort signal
for (const [name, fetch] of [
  ['fetch never resolves', never],
  ['body never finishes', async () => ({ ok: true, arrayBuffer: never })],
  ['headers and body together', () => after(T * 0.7, () => ({ ok: true, arrayBuffer: () => after(T * 0.7, () => bytes.buffer) }))],
]) {
  let signal;
  assert.equal(await get((u, o) => { signal = o.signal; return fetch(); }), null, name);
  assert.equal(signal.aborted, true, name + ': not aborted');
}

// failures arriving after the limit stay handled
assert.equal(await get(() => after(T * 2, boom)), null, 'late fetch rejection');
assert.equal(await get(async () => ({ ok: true, arrayBuffer: () => after(T * 2, boom) })), null, 'late body rejection');
await after(T * 4, () => {});
assert.deepEqual(unhandled, []);

console.log('engine-choice: ok');
