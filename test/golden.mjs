// Pins the JS engine's behaviour: every scenario's output, state and telemetry must hash as recorded in golden.json.
// `node test/golden.mjs` compares; `--update` records again, after a change of behaviour that is meant.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SCENARIOS, runScenario, snapshot, getRecord } from './scenarios.mjs';
import { Engine } from '../public/vinyl/src/engine.js';

const FILE = new URL('golden.json', import.meta.url), SEG = 375, TAU = 2 * Math.PI;
const update = process.argv.includes('--update');
const fail = (msg) => { console.error('golden: ' + msg); process.exit(1); };
if (!update && !existsSync(FILE)) fail('test/golden.json is missing; record it with --update');
const want = update ? null : JSON.parse(readFileSync(FILE, 'utf8'));
const versions = () => `recorded with Node ${want.node}, running ${process.version}`;

// bytes of the values, so that -0 and +0 differ; every NaN is written as the same one
function add(hash, values) {
  const a = Float64Array.from(values, Number);
  for (let i = 0; i < a.length; i++) if (Number.isNaN(a[i])) a[i] = NaN;
  hash.update(a);
}

// One run: the hash of each segment, and a per-block trace for the checks below.
function run(sc) {
  const hashes = [], trace = [];
  let hash = createHash('sha256'), e;
  runScenario(sc, (fs) => new Engine(fs), (i, eng, L, R) => {
    e = eng;
    let p = 0; for (const x of L) p += x * x;
    trace.push({ rms: Math.sqrt(p / L.length), wp: e.wp, zb: e.zb, gn: e.gn, auto: e.auto, theta: e.tel.theta, r: e.tel.r, loss: e.tel.loss, nIn: e.tel.nIn, xg: e.tel.xg, shake: Math.abs(e.ru[8]), computed: e.reader.computed });
    add(hash, snapshot(e, L, R));
    if ((i + 1) % SEG === 0 || i === sc.blocks - 1) {
      const tel = e.telemetry();
      hash.update(Object.keys(tel).join());
      add(hash, Object.values(tel)); add(hash, e.grooveView());
      hashes.push(hash.digest('hex')); hash = createHash('sha256');
    }
  });
  return { hashes, trace, e };
}

// --- each scenario must really do what it is named after ---
const loud = (t) => t.slice(-50).every((b) => b.rms > 0.01);
const lost = (t) => t.reduce((n, b, i) => n + (i && b.loss >= t[i - 1].loss ? b.loss - t[i - 1].loss : b.loss), 0);   // telemetry() resets it
const CHECKS = {
  'needle-drop': (t) => t[10].zb > 1e-3 && t.slice(0, 50).every((b) => b.rms < 0.01 && !b.nIn) && loud(t),
  scratch: (t, e) => t.some((b) => b.wp < -1) && t.some((b) => b.wp > 1.5 * e.wSet) && t[209].theta < t[90].theta - 0.5,
  'bump-light': (t) => t.some((b) => b.shake > 2e-5) && t.at(-1).gn === t[74].gn,
  'bump-hard': (t) => t.some((b) => b.shake > 2e-5) && t.at(-1).gn !== t[74].gn,   // jumps grooves
  'low-vtf': (t) => lost(t) > 20000,
  'cue-to': (t, e) => [1, 2, 3].every((a) => t.some((b) => b.auto === a)) && !e.auto && !e.cueUp && Math.abs(e.al - e.autoAl) < 2e-3 && loud(t),
  'run-out': (t, e) => t.some((b, i) => i && t[i - 1].theta - b.theta > 6) && t.slice(1).every((b) => b.theta > e.rec.thetaLock - TAU && Math.abs(b.r - 0.0532) < 3e-4),
  'motor-off': (t, e) => e.wp < 0.9 * e.wSet && e.wp > 1,
  brake: (t, e) => Math.abs(e.wp) < 0.1,
  'no-record': (t, e) => !e.rec && Number.isNaN(t.at(-1).xg) && t.at(-1).nIn > 0,
  'record-change': (t, e) => e.rec === getRecord('other') && t.at(-1).computed > t[149].computed && loud(t),
  'stylus-change': (t, e) => e.stylus === 'microline' && t[150].computed > t[119].computed && t[300].computed > t[269].computed && loud(t),
  controls: (t, e) => Math.abs(e.wp - e.wSet) < 0.2 && e.wSet > 4.5 && e.p.hum === 1 && t.slice(200, 300).every((b) => b.rms > 0.01) && t.at(-1).zb > 2e-3 && Math.abs(e.al - e.hAl) < 2e-3,
  'blowup-xi': (t) => loud(t),
  // the guard leaves zs, the disc height under the stylus, at NaN: the arm is put back but stays mute
  'blowup-al': (t, e) => Number.isNaN(e.zs) && Number.isFinite(e.al) && t.slice(-50).every((b) => Number.isFinite(b.rms)),
};

const got = {};
for (const sc of SCENARIOS) {
  const { hashes, trace, e } = run(sc);
  got[sc.name] = hashes;
  if (!update) {
    const old = want.scenarios[sc.name];
    if (!old) fail(`${sc.name} is not in golden.json (${versions()})`);
    for (let i = 0; i < Math.max(old.length, hashes.length); i++) if (old[i] !== hashes[i]) fail(`${sc.name} differs in segment ${i} (${versions()})`);
  }
  const blown = e.blown | 0;
  if (sc.name.startsWith('blowup-') ? blown < 1 : blown !== 0) fail(`${sc.name} ended with blown = ${blown}`);
  const check = sc.name.startsWith('track-') ? loud : CHECKS[sc.name];
  if (!check) fail(`${sc.name} has no check`);
  if (!check(trace, e)) fail(`${sc.name} does not do what it is named after`);
}
if (update) writeFileSync(FILE, JSON.stringify({ node: process.version, scenarios: got }, null, 1) + '\n');
else for (const name in want.scenarios) if (!got[name]) fail(`${name} is in golden.json but no longer a scenario`);
console.log(`golden: ${SCENARIOS.length} scenarios ${update ? 'recorded' : 'match'}`);
