// Loads engine.wasm and wraps one instance: typed-array views of its fixed memory, plus the record it reads from.
// Runs in the AudioWorklet and in node, so it is synchronous and uses nothing but WebAssembly itself.

export const ABI = 1;             // bump together with ABI in wasm/src/lib.rs whenever the layout or an export changes

// Same order and sizes as layout! in wasm/src/lib.rs.
const F64 = Float64Array, F32 = Float32Array, I32 = Int32Array;
const LAYOUT = [
  ['s', F64, 32], ['fz', F64, 12], ['ru', F64, 12],
  ['C', F32, 780], ['H', F32, 256],
  ['ringL', F32, 512], ['ringR', F32, 512],
  ['wIn', F32, 128], ['wOut', F32, 128],
  ['tag', I32, 32], ['blk', F32, 32 * 4096],
  ['up', F32, 288], ['fine', F32, 8832], ['cap', F32, 601],
  ['wall0', F32, 1136], ['wall1', F32, 1136],
  ['rTab', F64, 131073],
  ['ctl', F64, 128],
  ['outL', F32, 8192], ['outR', F32, 8192],
];

// Nothing may grow the memory after this returns: that would detach every view.
export function createKernel(bytes, { math = Math, abi = ABI } = {}) {
  let rec = null, views = null;

  // Copy samples [start, start + count) of one wall (0 inner, 1 outer) into wall0 / wall1, 0 outside the record.
  // Called by Rust on the audio thread.
  function loadWall(wall, start, count) {
    const to = wall ? views.wall1 : views.wall0;
    const a = Math.max(0, start), b = rec ? Math.min(rec.n, start + count) : 0;
    if (a >= b) { to.fill(0, 0, count); return; }
    to.fill(0, 0, a - start);
    to.set((wall ? rec.wallOut : rec.wallIn).subarray(a, b), a - start);
    to.fill(0, b - start, count);
  }

  const { sin, cos, atan2, hypot, exp } = math;
  let module, exports;
  try { module = new WebAssembly.Module(bytes); } catch (e) { throw new Error(`engine.wasm does not compile: ${e.message}`); }
  try { ({ exports } = new WebAssembly.Instance(module, { env: { sin, cos, atan2, hypot, exp, load_wall: loadWall } })); }
  catch (e) { throw new Error(`engine.wasm does not start: ${e.message}`); }
  const got = exports.abi?.();
  if (got !== abi) throw new Error(`engine.wasm has ABI ${got}, expected ${abi}`);

  // pointer table: [address, size in bytes] per array
  const buf = exports.memory.buffer, table = new Uint32Array(buf, exports.layout(), LAYOUT.length * 2);
  views = {};
  LAYOUT.forEach(([name, Type, len], i) => {
    if (table[2 * i + 1] !== len * Type.BYTES_PER_ELEMENT) throw new Error(`engine.wasm: ${name} has the wrong size, though the ABI number matches`);
    views[name] = new Type(buf, table[2 * i], len);
  });

  // false (and no record) when the radius table does not fit; the caller then has to play it with the JS engine
  function setRecord(r) {
    rec = null;
    if (r) {
      if (r.rTab.length > views.rTab.length) return false;
      views.rTab.set(r.rTab);
    }
    rec = r;
    return true;
  }

  return { exports, views, setRecord, loadWall };
}
