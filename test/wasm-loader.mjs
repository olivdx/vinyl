// The committed engine.wasm loads, has the memory layout the engine expects, and bad input is refused with a reason.
import { readFileSync } from 'node:fs';
import { ABI, CTL, createKernel } from '../public/vinyl/src/wasm-kernel.js';
import { ARM_BETA, ARM_LE, PIVOT_X, PIVOT_Y, ALPHA_REST, ALPHA_MIN, R_DISC, R_LOCK } from '../public/vinyl/src/geometry.js';

let failed = 0;
const check = (name, ok) => { if (!ok) { failed++; console.error('wasm-loader: FAILED', name); } };
const same = (a, b) => a.length === b.length && b.every((v, i) => Object.is(a[i], v));
const refused = (name, reason, ...args) => {
  try { createKernel(...args); check(`${name}: accepted`, false); }
  catch (e) { check(`${name}: unclear error "${e?.message}"`, e instanceof Error && reason.test(e.message)); }
};

const F64 = Float64Array, F32 = Float32Array, I32 = Int32Array;
const LAYOUT = {
  s: [F64, 32], fz: [F64, 12], ru: [F64, 12], C: [F32, 780], H: [F32, 256], ringL: [F32, 512], ringR: [F32, 512],
  wIn: [F32, 128], wOut: [F32, 128], tag: [I32, 32], blk: [F32, 32 * 4096], up: [F32, 288], upT: [F64, 256], fine: [F32, 8832], cap: [F32, 601],
  wall0: [F32, 1136], wall1: [F32, 1136], rTab: [F64, 131073], ctl: [F64, 128], outL: [F32, 8192], outR: [F32, 8192],
};
const bytes = readFileSync(new URL('../public/vinyl/src/engine.wasm', import.meta.url));
const k = createKernel(bytes), v = k.views, mem = k.exports.memory, size = mem.buffer.byteLength;

// layout
check('abi', Number.isInteger(ABI) && k.exports.abi() === ABI);
// two arrays of the same size swapped in one of the lists would pass every other check
const rust = readFileSync(new URL('../wasm/src/lib.rs', import.meta.url), 'utf8');
const rows = [...rust.match(/^layout! \{([^}]*)\}/m)[1].matchAll(/(\w+): [fi]\d+,/g)].map((m) => m[1].replace('_', '').toLowerCase());
const table = new Uint32Array(mem.buffer, k.exports.layout(), rows.length * 2);
check('rows in lib.rs', rows.length === Object.keys(LAYOUT).length);
rows.forEach((row, i) => check(`row ${i} is ${row} in lib.rs`, Object.keys(v).find((name) => v[name].byteOffset === table[2 * i])?.toLowerCase() === row));
// the control block's slots: the same names and numbers on both sides, no slot used twice
const camel = (name) => name.toLowerCase().replace(/_(.)/g, (_, c) => c.toUpperCase());
const slots = [...rust.match(/^pub mod ctl \{([^}]*)\}/m)[1].matchAll(/const (\w+): usize = (\d+);/g)].map((m) => [camel(m[1]), +m[2]]);
check(`ctl slots ${slots.join(' ')} in lib.rs`, slots.length > 0 && same(slots.flat(), Object.entries(CTL).flat()));
const WIDE = { lcr: 5, riaaF: 5, riaaS: 5, ecc: 2, warp: 9, blownWhy: 7 };   // the names that stand for several slots
let free = 0;
for (const [name, i] of slots) { check(`ctl slot ${name} is ${i}, expected ${free}`, i === free); free += WIDE[name] ?? 1; }
check('ctl slot out of range', free <= LAYOUT.ctl[1]);
// geometry that Rust must not work out for itself
const { cos, sin } = Math;
for (const [name, x] of Object.entries({ cb: cos(ARM_BETA), sb: sin(ARM_BETA), px: PIVOT_X, py: PIVOT_Y, alphaRest: ALPHA_REST, alphaMin: ALPHA_MIN })) check(`ctl ${name}`, Object.is(v.ctl[CTL[name]], x));
// and constants that it repeats
const rs = readFileSync(new URL('../wasm/src/physics.rs', import.meta.url), 'utf8');
for (const [name, x] of Object.entries({ LE: ARM_LE, R_DISC, R_LOCK })) check(`${name} in physics.rs`, +rs.match(new RegExp(`^const ${name}: f64 = ([\\d.]+);`, 'm'))?.[1] === x);
check('view names', Object.keys(v).sort().join() === Object.keys(LAYOUT).sort().join());
for (const [name, [Type, len]] of Object.entries(LAYOUT)) {
  check(`${name}: type`, v[name] instanceof Type);
  check(`${name}: length`, v[name]?.length === len);
  check(`${name}: not in the wasm memory`, v[name]?.buffer === mem.buffer);
  check(`${name}: alignment`, v[name]?.byteOffset > 0 && v[name].byteOffset % Type.BYTES_PER_ELEMENT === 0);
}
const spans = Object.entries(v).sort(([, a], [, b]) => a.byteOffset - b.byteOffset);
for (let i = 1; i < spans.length; i++) {
  const [a, x] = spans[i - 1], [b, y] = spans[i];
  check(`${a} overlaps ${b}`, x.byteOffset + x.byteLength <= y.byteOffset);
}

// refusals
refused('empty', /compile/, new Uint8Array(0));
refused('truncated', /compile/, bytes.subarray(0, bytes.length >> 1));
refused('garbage', /compile/, Uint8Array.from({ length: 4096 }, (_, i) => i * 7919));
refused('other abi', /ABI/, bytes, { abi: ABI + 1 });
// a module that only imports env.{sin cos atan2 hypot exp load_wall}: it links, so all that is missing is the ABI number
const names = ['sin', 'cos', 'atan2', 'hypot', 'exp', 'load_wall'], str = (s) => [s.length, ...Buffer.from(s)];
const imports = [names.length, ...names.flatMap((n) => [...str('env'), ...str(n), 0, 0])];
refused('no abi export', /ABI/, Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, imports.length, ...imports]));

// records
const n = 5000, MAX = 131073;
const rec = {
  n, spr: 86400, rTab: Float64Array.from({ length: MAX }, (_, i) => 0.146 - i * 1e-7),
  // longer than n: what lies past the end of the record must not be read
  wallIn: Float32Array.from({ length: n + 9000 }, (_, i) => i + 1), wallOut: Float32Array.from({ length: n + 9000 }, (_, i) => -i - 1),
};
const wallIs = (name, start, count) => {
  for (const wall of [0, 1]) {
    const to = wall ? v.wall1 : v.wall0, other = wall ? v.wall0 : v.wall1, src = wall ? rec.wallOut : rec.wallIn;
    to.fill(NaN); other.fill(7);
    k.loadWall(wall, start, count);
    const want = Array.from({ length: count }, (_, i) => (start + i >= 0 && start + i < n ? src[start + i] : 0));
    check(`${name}, wall ${wall}`, same(to.subarray(0, count), want));
    check(`${name}, wall ${wall}: wrote past count`, to.subarray(count).every(Number.isNaN));
    check(`${name}, wall ${wall}: touched the other wall`, other.every((x) => x === 7));
  }
};
const silent = (name) => {
  for (const wall of [0, 1]) {
    const to = wall ? v.wall1 : v.wall0;
    to.fill(NaN); k.loadWall(wall, 100, 1135);
    check(`${name}, wall ${wall}`, to.subarray(0, 1135).every((x) => Object.is(x, 0)));
  }
};
const ctlIs = (name, ...want) => check(`${name}: n, spr, rTabLen`, same([v.ctl[CTL.n], v.ctl[CTL.spr], v.ctl[CTL.rTabLen]], want));
silent('no record yet');
check('131073 points refused', k.setRecord(rec) === true);
check('rTab copied', same(v.rTab, rec.rTab));
ctlIs('131073 points', n, 86400, MAX);
wallIs('inside', 1000, 1135);
wallIs('full buffer', 0, 1136);
wallIs('across the start', -40, 1135);
wallIs('before the start', -2000, 1135);
wallIs('ending at the start', -1135, 1135);
wallIs('across the end', n - 100, 1135);
wallIs('starting at the end', n, 1135);
wallIs('past the end', n + 3000, 1135);
check('131074 points accepted', k.setRecord({ ...rec, rTab: new Float64Array(MAX + 1) }) === false);
silent('after a refused record');
ctlIs('refused record', 0, 0, 0);
check('usable again', k.setRecord({ ...rec, rTab: rec.rTab.subarray(0, 100) }) === true);
wallIs('after a short record', 1000, 1135);
ctlIs('short record', n, 86400, 100);
check('null refused', k.setRecord(null) === true);
silent('after null');
ctlIs('null', 0, 0, 0);

// instances are independent
const k2 = createKernel(bytes);
check('memory shared by two kernels', k2.exports.memory.buffer !== mem.buffer);
v.s.fill(1); k.setRecord(rec); k2.setRecord(null);
check('state shared by two kernels', k2.views.s.every((x) => x === 0) && k2.views.rTab.every((x) => x === 0));
wallIs('record kept when the other kernel drops its own', 1000, 1135);

check('memory grew', mem.buffer.byteLength === size && v.s.buffer === mem.buffer);
console.log(failed ? `wasm-loader: ${failed} FAILED` : `wasm-loader: ok (ABI ${ABI}, ${bytes.length} bytes, ${size / 1024} KB of memory)`);
process.exit(failed ? 1 : 0);
