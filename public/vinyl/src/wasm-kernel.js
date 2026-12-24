// Loads engine.wasm and wraps one instance: typed-array views of its fixed memory, plus the record it reads from.
// Runs in the AudioWorklet and in node, so it is synchronous and uses nothing but WebAssembly itself.

export const ABI = 2;             // bump together with ABI in wasm/src/lib.rs whenever the layout or an export changes

// Same order and sizes as layout! in wasm/src/lib.rs.
const F64 = Float64Array, F32 = Float32Array, I32 = Int32Array;
const LAYOUT = [
  ['s', F64, 32], ['fz', F64, 12], ['ru', F64, 12],
  ['C', F32, 780], ['H', F32, 256],
  ['ringL', F32, 512], ['ringR', F32, 512],
  ['wIn', F32, 128], ['wOut', F32, 128],
  ['tag', I32, 32], ['blk', F32, 32 * 4096],
  ['up', F32, 288], ['upT', F64, 256], ['fine', F32, 8832], ['cap', F32, 601],
  ['wall0', F32, 1136], ['wall1', F32, 1136],
  ['rTab', F64, 131073],
  ['ctl', F64, 128],
  ['outL', F32, 8192], ['outR', F32, 8192],
];

// Slots of the control block `ctl`. Same names and numbers as `mod ctl` in wasm/src/lib.rs.
export const CTL = { n: 0, spr: 1, rTabLen: 2, rScan: 3 };

// Nothing may grow the memory after this returns: that would detach every view.
export function createKernel(bytes, { math = Math, abi = ABI } = {}) {
  let rec = null, views = null;

  // Copy samples [start, start + count) of one wall (0 inner, 1 outer) into wall0 / wall1, 0 outside the record.
  // Called by Rust on the audio thread: a plain loop, because subarray() would allocate.
  function loadWall(wall, start, count) {
    const to = wall ? views.wall1 : views.wall0, n = rec ? rec.n : 0, src = rec && (wall ? rec.wallOut : rec.wallIn);
    for (let i = 0, k = start; i < count; i++, k++) to[i] = k >= 0 && k < n ? src[k] : 0;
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
    const fits = !r || r.rTab.length <= views.rTab.length, { ctl } = views;
    rec = fits ? r : null;
    if (rec) views.rTab.set(rec.rTab);
    ctl[CTL.n] = rec ? rec.n : 0;
    ctl[CTL.spr] = rec ? rec.spr : 0;
    ctl[CTL.rTabLen] = rec ? rec.rTab.length : 0;
    return fits;
  }

  // Take over a GrooveReader's coefficients: `up` has 32 taps per phase, `upT` the 8 phases of each tap side by side.
  function setGroove(up) {
    views.up.set(up);
    for (let t = 0; t < 32; t++) for (let p = 0; p < 8; p++) views.upT[t * 8 + p] = up[p * 32 + t];
  }

  return { exports, views, setRecord, setGroove, loadWall };
}
