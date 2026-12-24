// Which engine the player runs (JS or WASM), and the engine.wasm download. Nothing here throws or hangs: every failure leaves the page able to fall back to JS.
export const DEFAULT_BACKEND = 'wasm';
const KEY = 'vinyl.engine';

// storage may be a function returning it: reading window.localStorage can itself throw.
const open = (storage) => (typeof storage === 'function' ? storage() : storage);

export function readChoice(storage) {
  try {
    const v = open(storage).getItem(KEY);
    if (v === 'js' || v === 'wasm') return v;
  } catch {}
  return DEFAULT_BACKEND;
}

export function saveChoice(storage, backend) {
  try { open(storage).setItem(KEY, backend); } catch {}
}

// The bytes, or null on a network error, a non-2xx status or after timeoutMs for headers and body together.
// The race holds the limit even if fetch ignores the abort signal.
export async function fetchKernelBytes(url, { timeoutMs = 3000, fetch = globalThis.fetch } = {}) {
  const ctl = new AbortController();
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => { resolve(null); ctl.abort(); }, timeoutMs); });
  const load = (async () => {
    const res = await fetch(url, { signal: ctl.signal });
    if (res.ok) return await res.arrayBuffer();
    ctl.abort();                                           // nobody will read the body of an error page
    return null;
  })().catch(() => null);
  try { return await Promise.race([load, late]); } finally { clearTimeout(timer); }
}
