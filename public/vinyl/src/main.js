// UI: wires the renderer, the mastering worker and the audio-thread physics engine together.
import { Renderer } from './render.js';
import { TAU } from './dsp.js';
import { RECORDS, ALBUM } from './records.js';
import { press } from './press.js';
import { readChoice, saveChoice, fetchKernelBytes } from './engine-choice.js';
import { PIVOT_X, PIVOT_Y, ALPHA_REST, R_DISC, R_LABEL, R_LEADIN, W33, alphaForRadius, stylusXY, grooveRadius, thetaForRadius } from './geometry.js';

const $ = (id) => document.getElementById(id);
const ROOT = new URL('../', import.meta.url).pathname;   // /vinyl/: assets/ and records/ live next to src/
// The library: the built-in double LP (records.js) and every album cut from albums/<folder>/ by `npm run albums`
// (library.json). Each album is a set of sides; each side is one record.
// The library can live elsewhere (e.g. an R2 bucket): window.__ALBUMS_URL, set from NEXT_PUBLIC_ALBUMS_URL in
// app/layout.tsx, is the base holding library.json, assets/<album>/ and covers/. Its paths resolve against it.
const LIB_BASE = new URL(window.__ALBUMS_URL ? window.__ALBUMS_URL.replace(/\/?$/, '/') : ROOT, location.href).href;
const abs = (p) => (p ? new URL(p, LIB_BASE).href : p);
const libFetch = window.__boot?.lib ?? fetch(LIB_BASE + 'library.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : { albums: [] })).catch(() => ({ albums: [] }));
const LIB = await libFetch;
const libAlbums = (LIB.albums || []).map((a) => ({ ...a, cover: abs(a.cover), sides: a.sides.map((s) => ({ ...s, dir: abs(s.dir || `assets/${s.id}/`) })) }));
let ALBUMS = [{ ...ALBUM, sides: RECORDS.map((r) => ({ ...r, album: ALBUM.id })) }, ...libAlbums];
let SIDES = ALBUMS.flatMap((a) => a.sides);
// The album cover, printed on the label of every side (label.js). Loaded once per album.
// An album without a cover leaves the plain paper label.
const ART = new Map();
function albumArt(albumId) {
  if (!albumId) return null;
  if (ART.has(albumId)) return ART.get(albumId);
  const a = ALBUMS.find((x) => x.id === albumId);
  if (!a?.cover) { ART.set(albumId, null); return null; }
  const img = new Image();
  img.decoding = 'async';
  img.crossOrigin = 'anonymous';                // it is drawn into a WebGL texture: a cover from another origin needs CORS
  img.src = a.cover;
  ART.set(albumId, img);
  return img;
}
const sameDisc = (a, b) => !!(a && b && a.album === b.album && a.disc === b.disc);
const canvas = $('gl'), renderer = new Renderer(canvas);
let masterWorker = null;      // the lathe + pressing plant; only started if something has to be mastered in the browser
const worker = { postMessage: (m, transfer) => { busy(); (masterWorker ||= startWorker()).postMessage(m, transfer || []); } };
// The progress bar (index.html) shows window.__load: a download with got/total, or just "busy" when the size is unknown.
const busy = (h = { got: 0, total: 0 }) => (window.__load = h);
const idle = () => { if (window.__load) window.__load.done = true; };
const AZ0 = -0.12, EL0 = 0.88;   // default camera: nearly front-on, looking down from high up
const S = { hudOn: false, lastDown: 0, tel: null, tRecv: 0, zoom: 0, zoomT: 0, az: AZ0, el: EL0, rpm: 33.3333, rec: null, pending: null, motor: false, cue: true, ready: false };
let ctx = null, node = null, drag = null;
// ?og renders just the deck on black, with no interface and no audio: it is how og.png (the share image) is made
const OG = new URLSearchParams(location.search).has('og');
if (OG) document.documentElement.classList.add('og');
let pick = 0;   // bumps each time a record is chosen, so an older, slower cut cannot land on top of a newer choice
const send = (m, transfer) => { if (node) node.port.postMessage(m, transfer || []); };
const status = (msg) => { $('status').textContent = msg; };   // empty when nothing is happening

// ---------- mastering ----------
const condition = () => Object.fromEntries(['noise', 'dust', 'scratches', 'warp', 'offCenter'].map((k) => [k, +$('c-' + k).value]));
function startWorker() {
  const w = new Worker(new URL('./master-worker.js', import.meta.url), { type: 'module' });
  w.onmessage = ({ data: m }) => {
    if (m.t === 'status') status(m.msg + '...');
    else if (m.t === 'error') { idle(); status('Mastering failed: ' + m.msg); console.error(m.msg); failSwap(); }
    else if (m.t === 'done') { if (m.id == null || m.id === pick) gotRecord(m.rec, m.vis); }
  };
  return w;
}
function gotRecord(rec, vis) {
  rec.side = S.markRec?.side || 'A';             // printed on the label
  rec.art = albumArt(S.markRec?.album);         // and the album cover, if there is one
  rec.vinyl = ALBUMS.find((a) => a.id === S.markRec?.album)?.vinyl;   // coloured vinyl, if the album has one
  if (S.swap) S.swap.next = { rec, vis };        // stepSwap() puts it on the platter once the old disc is out of the way
  else { renderer.setRecord(rec, vis); S.drawnRec = rec; S.platterRec = S.markRec; }
  idle();
  if (!S.shown) {            // first record: fade the deck and the disc in together, a frame after it has been drawn
    S.shown = true;
    requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.add('ready')));
  }
  S.pending = rec; S.pendingPick = pick;          // gotRecord only ever runs for the current pick
  status(rec.truncated ? 'Programme was too long for one side and was cut short.' : '');
  $('d-points').textContent = (rec.n / 1e6).toFixed(1) + ' million';
  loadRecord();
}
function loadRecord() {
  if (!S.ready || !S.pending || S.swap) return;   // mid-change: the engine gets the new record when the disc is down
  const rec = S.pending; S.pending = null;
  // what the track readout maps the needle onto; seq comes back in the telemetry once the audio thread has it,
  // so a packet about the previous record can't be read against this one
  S.rec = { tracks: rec.tracks, thetaLock: rec.thetaLock, pick: S.pendingPick, seq: S.recSeq = (S.recSeq || 0) + 1 };
  send({ t: 'cue', up: true });
  const { art, ...plain } = rec;                 // the label's cover stays here: an image cannot go to the audio thread
  send({ t: 'record', rec: plain, seq: S.rec.seq }, [rec.wallIn.buffer, rec.wallOut.buffer]);
  S.loaded = true;
  S.autoFlipFrom = null;
  S.runoutSince = 0;
  if (S.started) play(); else start();
}
// Where the needle goes down: the lead-in, or the silent band just before a song that was asked for.
function cueRadius() {
  const c = S.cueTrack; S.cueTrack = null;
  const rec = S.drawnRec, k = c && S.platterRec?.id === c.id && rec?.tracks[c.i];
  return k ? grooveRadius(rec.rTab, Math.max(0, k.theta0 - 0.6)) : R_LEADIN - 0.0012;
}
const play = () => { const r = cueRadius(); setMotor(true); setTimeout(() => send({ t: 'cueTo', al: alphaForRadius(r) }), 400); };
// Nothing moves until all three are true: the user powered on, the engine is warm, and a record is in it.
function start() {
  if (!S.on || !S.ready || !S.loaded || S.started || S.swap) return;
  S.started = true; $('power')?.remove(); play();
}

// ---------- precompiled record (lathe.mjs): the clean cut ships as DPCM; decode it, press it here, go ----------
const decodeAudio = async (url, fs) => new OfflineAudioContext(2, 1, fs).decodeAudioData(await (await fetch(url)).arrayBuffer());   // for mastering here
let recordStore;
const recordCache = () => (recordStore ??= ('caches' in self ? caches.open('vinyl-records-v1') : Promise.reject()).then((c) => {
  navigator.storage?.persist?.().catch(() => {});   // ask the browser not to evict it under storage pressure
  return c;
}).catch(() => null));
// Start every download for a record at once and expose how far the big one is.
function fetchRecord(dir) {
  const h = { dir, got: 0, total: 0 };
  h.man = fetch(dir + 'record.json', { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error('no precompiled record'); return r.json(); });
  h.audio = h.man.then(async (man) => {
    // The cut sides are tens of MB, more than the browser's HTTP cache keeps per file, so they are kept in Cache
    // Storage, keyed by the side's build time: opening a side again needs no download; a side cut again does.
    const url = new URL(dir + man.walls, location.href).href, key = url + '?built=' + encodeURIComponent(man.built || '');
    const store = await recordCache();
    const hit = await store?.match(key).catch(() => null);
    if (hit) { const buf = await hit.arrayBuffer(); h.total = h.got = buf.byteLength; return new OfflineAudioContext(2, 1, man.fs).decodeAudioData(buf); }
    const r = await fetch(url);
    if (!r.ok) throw new Error('no precompiled record');
    h.total = +r.headers.get('content-length') || 0;
    let blob;
    if (r.body) {
      const reader = r.body.getReader(), chunks = [];
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); h.got += value.length; }
      blob = new Blob(chunks);
    } else blob = await r.blob();
    if (store) {                                  // keep it, and drop older cuts of the same side
      store.put(key, new Response(blob, { headers: { 'Content-Type': r.headers.get('content-type') || 'audio/flac' } }))
        .then(() => store.keys()).then((ks) => Promise.all(ks.filter((q) => q.url.startsWith(url + '?') && q.url !== key).map((q) => store.delete(q))))
        .catch(() => {});                         // out of quota, private window...: it just downloads next time
    }
    return new OfflineAudioContext(2, 1, man.fs).decodeAudioData(await blob.arrayBuffer());
  });
  h.vis = h.man.then((man) => fetch(dir + man.vis.file).then((r) => r.arrayBuffer()));
  for (const k of ['man', 'audio', 'vis']) h[k].catch(() => {});
  return h;
}
// The opening record is already on its way: index.html starts these fetches before any module loads.
function takeBoot(dir) {
  const b = window.__boot;
  if (!b || b.dir !== dir || b.used) return null;
  b.used = true; return b;
}
async function loadPrecompiled(dir = ROOT + 'assets/', me = pick, pressing = null) {     // dir: assets/ (house record) or assets/<id>/ (a shelf record)
  let h = takeBoot(dir) || fetchRecord(dir), man = await h.man;
  if (man.version !== 2) throw new Error('precompiled record is in an old format');
  if (h === window.__boot && man.walls !== 'record.flac') { h = fetchRecord(dir); man = await h.man; }
  S.load = busy(h);
  // Mid-change, the new disc's look needs only the manifest and record.vis (small), not the audio (tens of MB):
  // press a preview without walls so the change can finish; the real record replaces it, identical, when it is in.
  if (!pressing) h.vis.then((visData) => {
    const w = S.swap;
    if (me !== pick || !w || w.swapped || w.next) return;
    const look = press({ ...man.rec, rTab: Float64Array.from(man.rTab) }, man.press.cond, man.press.seed);
    look.side = S.markRec?.side || 'A'; look.art = albumArt(S.markRec?.album);
    look.vinyl = ALBUMS.find((a) => a.id === S.markRec?.album)?.vinyl;   // same colour as the real record, so nothing pops when it replaces this
    w.next = { rec: look, vis: { data: new Uint8Array(visData), cols: man.vis.cols, rows: man.vis.rows }, preview: true };
  }).catch(() => {});
  let audio = await h.audio;
  const visData = await h.vis;
  h.audio = null;                               // the decoded audio is hundreds of MB: let it go once copied out
  if (me !== pick) return;                      // another record was chosen meanwhile
  if (audio.length < man.n || audio.sampleRate !== man.fs) throw new Error('precompiled record does not match its manifest');
  const q0 = new Float32Array(man.n), q1 = new Float32Array(man.n);
  audio.copyFromChannel(q0, 0); audio.copyFromChannel(q1, 1); audio = null;
  // unpack + the pressing plant (roughness, dust, scratches and echo are seeded, so they are made, not downloaded)
  const out = await pressOffThread({
    rec: man.rec, rTab: Float64Array.from(man.rTab), n: man.n, gain: man.gain, q0, q1,
    cond: pressing?.cond ?? man.press.cond, seed: pressing?.seed ?? man.press.seed, makeVis: !!pressing,
  }, [q0.buffer, q1.buffer]);
  if (me !== pick) return;
  S.man = man; S.manDir = dir; S.load = null;
  gotRecord(out.rec, out.vis || { data: new Uint8Array(visData), cols: man.vis.cols, rows: man.vis.rows });
}
// One worker for opening precut sides (press-worker.js); requests are matched to replies by id.
let pressWorker = null, pressSeq = 0;
const pressWaiting = new Map();
function pressOffThread(msg, transfer) {
  if (!pressWorker) {
    pressWorker = new Worker(new URL('./press-worker.js', import.meta.url), { type: 'module' });
    pressWorker.onmessage = ({ data: r }) => {
      const p = pressWaiting.get(r.id); if (!p) return;
      pressWaiting.delete(r.id);
      if (r.error) p.reject(new Error(r.error)); else p.resolve(r);
    };
    pressWorker.onerror = (e) => { for (const p of pressWaiting.values()) p.reject(new Error(e.message || 'press worker failed')); pressWaiting.clear(); };
  }
  const id = ++pressSeq;
  return new Promise((resolve, reject) => { pressWaiting.set(id, { resolve, reject }); pressWorker.postMessage({ ...msg, id }, transfer); });
}
function houseRecord() {                        // "Demo EP" on the shelf: assets/, or synthesised and mastered here
  S.workerHasSource = false;
  return loadPrecompiled().catch((err) => {     // not built (or stale): master it here instead
    console.info((err.message || err) + '; mastering in the browser');
    S.man = null; worker.postMessage({ t: 'demo', fs: 48000, cond: condition() });
  });
}
// Pressing again: a precompiled record is pressed here from the same cut (re-read from the browser cache);
// one mastered in the browser goes back to the worker, which still has the tape.
async function pressAgain() {
  if (S.swap) return;
  const cond = condition(), seed = 1 + Math.floor(Math.random() * 1e6);
  if (!S.man) return worker.postMessage({ t: 'press', cond, seed });
  const me = ++pick;
  try { await loadPrecompiled(S.manDir, me, { cond, seed }); }
  catch (err) { console.error(err); if (me === pick) { idle(); status('Could not press that record again.'); } }
}

// ---------- audio ----------
// The engine is created (and its JIT warm-up runs) as soon as the page loads. The context just stays
// suspended until the first click, so "power on" is normally instant.
let audioInit = null;
function initAudio() {
  return audioInit ||= (async () => {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    // engine.wasm arrives within 3 s or not at all (null): the worklet then plays with the JS engine
    const [wasm] = await Promise.all([fetchKernelBytes(new URL('./engine.wasm', import.meta.url)), ctx.audioWorklet.addModule(new URL('./worklet.js', import.meta.url))]);
    node = new AudioWorkletNode(ctx, 'turntable', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { wasm, backend: readChoice(() => localStorage) } });
    node.port.onmessage = ({ data: m }) => {
      if (m.t === 'tel') { S.tel = m; S.tRecv = performance.now(); if (m.view) S.view = m.view; S.cue = m.cueUp; if (m.cueUp) S.runoutSince = 0; }
      else if (m.t === 'ready') {
        S.ready = true; pushParams(); send({ t: 'view', on: true }); loadRecord(); start();
        $('d-rate').textContent = (m.os * m.fs).toLocaleString('en-US');
      } else if (m.t === 'log') console.warn(m.msg);
    };
    node.connect(ctx.destination);
    if (!S.on && ctx.state === 'running') await ctx.suspend();   // some browsers start it unasked; stay silent until power-on
  })().catch((err) => { audioInit = null; ctx = null; node = null; throw err; });
}
const POWER_MSG = matchMedia('(pointer: coarse)').matches ? 'tap to power on' : 'click to power on';
async function powerOn() {
  if (S.on) return;
  S.on = true; $('power').classList.add('busy');      // a spinner until the engine is warm AND the record is in it
  powerMsg();
  try {
    if (ctx) ctx.resume().catch(() => {});            // straight away, inside the gesture: iOS only honours it there
    await initAudio();
    // If the browser did not count this event as a user gesture, resume() never settles. Do not hang on it:
    // give up after a moment and go back to waiting, so the next tap can try again.
    if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 3000))]);
    if (ctx.state !== 'running') throw new Error('not started');
    start();
  } catch (err) {
    S.on = false; $('power')?.classList.remove('busy');
    if ($('power-msg')) $('power-msg').textContent = err.message === 'not started' ? POWER_MSG : 'audio failed: ' + err.message;
    if (err.message !== 'not started') console.error(err);
  }
}
// What the power button says while we wait (the progress bar itself is driven from index.html).
function powerMsg() {
  const el = $('power-msg');
  if (el && S.on && !S.started) el.textContent = $('status').textContent.replace(/\.+$/, '') || (S.loaded ? (S.ready ? 'starting' : 'warming up') : 'loading the record');
}
$('power').addEventListener('click', powerOn);       // the pill; a tap on the scene powers on too (see the pointer handlers)
$('power-msg').textContent = POWER_MSG;
// Worklet modules load on power-on (powerOn -> initAudio) so they do not compete with the opening record download.

// ---------- controls ----------
function setMotor(on) { S.motor = on; if (!on) S.runoutSince = 0; send({ t: 'motor', on }); $('b-start').textContent = on ? 'Stop' : 'Start'; $('b-start').classList.toggle('on', on); }
function pushParams() {
  // 100% on the slider is 2 dB under unity: the cartridge lifts the treble by up to 1.9 dB, and bright peaks would clip
  send({ t: 'set', volume: 0.8 * +$('p-volume').value, stylus: $('p-stylus').value, vtf: +$('p-vtf').value, antiskate: +$('p-antiskate').value, hum: +$('p-hum').value });
}
for (const el of document.querySelectorAll('#ctl input[type=range]')) {
  const out = el.parentElement.querySelector('output'), show = () => { out.textContent = el.id === 'p-volume' ? Math.round(el.value * 100) + '%' : (+el.value).toFixed(2); };
  el.addEventListener('input', () => { show(); if (el.id.startsWith('p-')) pushParams(); }); show();
}
$('p-stylus').addEventListener('change', pushParams);
const toggle = (btn, panel, onChange) => $(btn).addEventListener('click', () => {
  const open = $(panel).hidden; $(panel).hidden = !open; $(btn).setAttribute('aria-pressed', String(open)); if (onChange) onChange(open);
});
toggle('t-ctl', 'ctl');
$('t-records').addEventListener('click', () => { if (!$('ctl').hidden) $('t-ctl').click(); dispatchEvent(new Event('vinyl:open-albums')); });
// tapping anywhere outside an open panel closes it, and that tap does nothing else (it won't drop the needle
// or grab the record), so the toggles and a tap on the scene both work as open / close; so does Escape
const PANELS = [['ctl', 't-ctl']];
addEventListener('pointerdown', (e) => {
  let closed = false;
  for (const [panel, btn] of PANELS) if (!$(panel).hidden && !$(panel).contains(e.target) && !$(btn).contains(e.target)) { $(btn).click(); closed = true; }
  if (closed && e.target === canvas) e.stopPropagation();
}, true);
addEventListener('keydown', (e) => { if (e.key === 'Escape') for (const [panel, btn] of PANELS) if (!$(panel).hidden) $(btn).click(); });
$('t-reset').addEventListener('click', () => {      // ease the camera back to where it started
  S.zoomT = 0; S.resetting = true;
  S.az = AZ0 + ((((S.az - AZ0 + Math.PI) % TAU) + TAU) % TAU) - Math.PI;   // unwind full turns first
});
$('b-more').addEventListener('click', () => { $('more').showModal(); $('more').scrollTop = 0; });
$('more').addEventListener('click', (e) => { if (e.target === $('more')) $('more').close(); });   // click outside closes
// Smooth graphics: cap backing-store resolution, ~30 fps while the platter turns, reuse the shadow map when still.
const SMOOTH_LS = 'vinyl-smooth';
const SMOOTH_RES = 0.72;
function defaultSmooth() {
  return window.innerWidth * Math.min(2, window.devicePixelRatio || 1) > 2800;
}
function readSmoothPref() {
  try {
    const q = localStorage.getItem(SMOOTH_LS);
    if (q === '1') return true;
    if (q === '0') return false;
  } catch {}
  return defaultSmooth();
}
S.smooth = readSmoothPref();
S.shadowKey = '';
function applySmoothUi() {
  const b = $('b-smooth');
  if (!b) return;
  b.classList.toggle('on', S.smooth);
  b.setAttribute('aria-pressed', String(S.smooth));
  document.documentElement.classList.toggle('smooth-graphics', S.smooth);
}
function setSmooth(on) {
  S.smooth = !!on;
  try { localStorage.setItem(SMOOTH_LS, S.smooth ? '1' : '0'); } catch {}
  S.shadowKey = '';
  renderer.invalidateShadow();
  applySmoothUi();
}
$('b-smooth')?.addEventListener('click', () => setSmooth(!S.smooth));
applySmoothUi();
function gfxPass(discOff) {
  const behindModal = document.documentElement.classList.contains('albums-open');
  if (behindModal) return { res: 0.4, keepShadow: true };
  if (!S.smooth) return {};
  const t = S.tel, off = discOff || [0, 0, 0, 0, 0];
  const cam = `${S.az.toFixed(2)}|${S.el.toFixed(2)}|${S.zoom.toFixed(2)}`;
  const arm = t ? `${t.al.toFixed(3)}|${(t.thp + t.wp * 0).toFixed(1)}` : '';
  const lift = `${off[0].toFixed(3)}|${off[1].toFixed(3)}|${off[2].toFixed(3)}|${off[3].toFixed(3)}`;
  const key = `${cam}|${arm}|${lift}|${S.rec?.seq ?? 0}|m${S.motor ? 1 : 0}`;
  let keepShadow = false;
  if (!S.swap && !S.motor && key === S.shadowKey) keepShadow = true;
  else if (key !== S.shadowKey) { S.shadowKey = key; renderer.invalidateShadow(); }
  return { res: SMOOTH_RES, keepShadow };
}
$('b-start').addEventListener('click', () => { if (!S.swap) setMotor(!S.motor); });
$('b-cue').addEventListener('click', () => { if (!S.swap) send({ t: 'cue', up: !S.cue }); });
$('b-engine').addEventListener('click', () => {     // the button itself changes when the telemetry says so (drawNumbers)
  const backend = S.tel?.backend === 'wasm' ? 'js' : 'wasm';
  saveChoice(() => localStorage, backend); send({ t: 'engine', backend });
});
$('b-bump').addEventListener('click', () => send({ t: 'bump', s: 1 }));
$('b-press').addEventListener('click', pressAgain);
for (const b of document.querySelectorAll('[data-rpm]')) {
  b.addEventListener('click', () => { document.querySelectorAll('[data-rpm]').forEach((x) => x.classList.toggle('on', x === b)); S.rpm = +b.dataset.rpm; send({ t: 'speed', rpm: S.rpm }); });
}
async function cutFiles(files) {
  const list = [...files].filter((f) => f.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|ogg|aiff?)$/i.test(f.name));
  if (!list.length) return;
  status('Decoding...');
  const tracks = [], transfer = [];
  for (const f of list) {
    try {
      const ab = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(await f.arrayBuffer());
      const L = ab.getChannelData(0).slice(), R = ab.numberOfChannels > 1 ? ab.getChannelData(1).slice() : L.slice();
      tracks.push({ L, R, title: f.name.replace(/\.[^.]+$/, '') }); transfer.push(L.buffer, R.buffer);
    } catch (err) { console.error(err); }
  }
  if (!tracks.length) return status('Could not decode that audio.');
  S.workerHasSource = true; S.man = null; pick++; beginSwap(null); markRecord(null);
  worker.postMessage({ t: 'tracks', tracks, fs: 48000, cond: condition() }, transfer);
}

// ---------- records: free-to-ship recordings (records.js, audio in records/), precompiled into assets/<id>/ ----------
// The picker itself is the Albums modal (React, app/albums.tsx). It talks to this module through window.vinyl
// and these events: 'vinyl:state' (which record is on the platter, whether a change is running), 'vinyl:open-albums'.
// The Records toggle shows what is on the platter: the record, or while a track plays its title and time.
function nowPlaying(title, time = '', playing = false) {
  if (title === S.nowTitle && time === S.nowTime && playing === S.nowPlaying) return;
  S.nowTitle = title; S.nowTime = time; S.nowPlaying = playing;
  $('now-title').textContent = title; $('now-time').textContent = time;
  $('t-records').classList.toggle('playing', playing);
  $('t-records').title = `Records: ${title}${time ? ' ' + time : ''}`;
}
const announce = () => dispatchEvent(new CustomEvent('vinyl:state', { detail: { current: S.markId, track: S.trackIdx ?? -1, swapping: !!S.swap } }));
function markRecord(r) {
  S.markId = r ? r.id : null; S.markRec = r;
  S.recTitle = r ? r.title : 'Your audio'; nowPlaying(S.recTitle);
  announce();
}
async function pickRecord(r) {
  if (S.shown && (S.swap ? S.swap.meta?.id === r.id : S.markId === r.id)) return;   // already on (or on its way to) the platter
  const me = ++pick;
  albumArt(r.album);
  beginSwap(r);
  markRecord(r);
  if (!r.tracks) return houseRecord();
  S.workerHasSource = false;
  try { await loadPrecompiled(/^https?:/.test(r.dir) ? r.dir : ROOT + (r.dir || `assets/${r.id}/`), me); }
  catch (err) {                                 // not built (or stale): cut and press it here instead, which takes a while
    console.info(`${r.title}: ${err.message || err}; mastering in the browser`);
    if (me === pick) { S.man = null; master(r, me); }
  }
}
async function master(r, me, seed) {            // the slow way: fetch the audio, then lathe and pressing plant in the worker
  try {
    busy();
    const tracks = [], transfer = [];
    for (const k of r.tracks) {
      status(`Fetching ${k.title}...`);
      const ab = await decodeAudio(new URL('../records/' + k.file, import.meta.url), 48000);
      if (me !== pick) return;
      const L = ab.getChannelData(0).slice(), R = ab.numberOfChannels > 1 ? ab.getChannelData(1).slice() : L.slice();
      tracks.push({ L, R, title: k.title }); transfer.push(L.buffer, R.buffer);
    }
    S.workerHasSource = true;
    worker.postMessage({ t: 'tracks', id: me, tracks, fs: 48000, opts: r.cut, cond: condition(), seed }, transfer);
  } catch (err) { console.error(err); if (me === pick) { idle(); status(`Could not load ${r.title}.`); failSwap(); } }
}
window.vinyl = {
  get records() { return SIDES; },
  get current() { return S.markId; },
  get swapping() { return !!S.swap; },
  get albums() { return ALBUMS; },
  get track() { return S.trackIdx ?? -1; },
  pick(id) { const r = SIDES.find((x) => x.id === id); S.cueTrack = null; if (r) pickRecord(r); },
  play(id, i) { playSong(id, i); },
  flip,
};
// Put the needle down at song i of side id: on the platter already, just move the arm; otherwise change sides first.
function playSong(id, i) {
  const r = SIDES.find((x) => x.id === id); if (!r) return;
  S.cueTrack = { id, i };
  if (!S.swap && S.platterRec?.id === id && S.markId === id) { if (S.started) play(); }
  else pickRecord(r);
}
// The other side of the same disc on the platter, if there is one.
function otherSide(cur) {
  return cur && SIDES.find((r) => sameDisc(r, cur) && r.id !== cur.id);
}
// The other side of the disc on the platter.
function flip() {
  const cur = S.swap ? S.swap.meta : S.platterRec;
  const other = otherSide(cur);
  if (other) { S.cueTrack = null; pickRecord(other); }
}
// After the programme, the tip sits in the locked run-out groove; then lift, flip, and cue the other side at lead-in.
const AUTO_FLIP_RUNOUT_S = 4.5;
function maybeAutoFlip(t) {
  if (!t || S.swap || !S.started || !S.motor || S.autoFlipFrom) return;
  const rec = S.rec && S.rec.pick === pick && t.recSeq === S.rec.seq ? S.rec : null;
  if (!rec) { S.runoutSince = 0; return; }
  const down = t.hc < 40e-6 && t.xg === t.xg;
  if (!down || t.theta < rec.thetaLock) { S.runoutSince = 0; return; }
  const cur = S.platterRec;
  if (!otherSide(cur)) { S.runoutSince = 0; return; }
  const now = performance.now();
  if (!S.runoutSince) S.runoutSince = now;
  else if (now - S.runoutSince >= AUTO_FLIP_RUNOUT_S * 1000) {
    S.autoFlipFrom = cur.id;
    S.runoutSince = 0;
    flip();
  }
}
$('b-flip').addEventListener('click', flip);
// the record on the platter when the page opens: a shared song's side (/s/<side>/<n>, needle at song n), else side A
const shared = /^\/s\/([^/]+)\/(\d+)\/?$/.exec(location.pathname);
const sharedSide = shared && SIDES.find((r) => r.id === decodeURIComponent(shared[1]));
if (sharedSide && sharedSide.tracks?.[+shared[2] - 1]) playSong(sharedSide.id, +shared[2] - 1);
else pickRecord(SIDES.find((r) => r.id === (window.__boot?.id || 'side-a')) || SIDES[0]);
$('f-audio').addEventListener('change', (e) => cutFiles(e.target.files));
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); cutFiles(e.dataTransfer.files); });
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || S.swap || document.querySelector('.albums[open]')) return;
  if (e.code === 'Space') { e.preventDefault(); setMotor(!S.motor); }
  else if (e.key === 'c') send({ t: 'cue', up: !S.cue });
  else if (e.key === 'b') send({ t: 'bump', s: 1 });
  else if (e.key === 'f') flip();
  else if (e.key === 'z') S.zoomT = S.zoomT > 0.5 ? 0 : 0.92;
});

// ---------- pointer: grab the headshell, spin the record, or click to drop the needle ----------
const armAngle = (p) => { const a = Math.atan2(p[1] - PIVOT_Y, p[0] - PIVOT_X); return a < 0 ? a + TAU : a; };
const curAl = () => (S.tel ? S.tel.al : ALPHA_REST);
const touches = new Map();   // active pointers, for two-finger pinch zoom
const onLever = (e) => { const p = renderer.pick(e.clientX, e.clientY, -0.010); return !!p && renderer.leverDistance(p) < (e.pointerType === 'touch' ? 0.012 : 0.006); };
canvas.addEventListener('pointerdown', (e) => {
  if (S.swap) return;                           // hands off while the record is being changed
  try { canvas.setPointerCapture(e.pointerId); } catch {}
  touches.set(e.pointerId, [e.clientX, e.clientY]);
  if (touches.size === 2) {                     // a second finger: stop what the first was doing and pinch
    if (drag) drag.tap = false;
    release();
    const [a, b] = [...touches.values()];
    drag = { type: 'pinch', d0: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, z0: S.zoomT };
    return;
  }
  const btn = e.button === 0 ? renderer.deckButton(e.clientX, e.clientY, e.pointerType === 'touch' ? 0.008 : 0.0015) : null;
  if (btn) { drag = { type: 'button', btn, tap: true, x0: e.clientX, y0: e.clientY }; return; }   // START/STOP or 33/45 on the deck
  const pa = renderer.pick(e.clientX, e.clientY, 0.018), p = renderer.pick(e.clientX, e.clientY, 0);
  // until it is powered on the scene can only be looked around; a tap that doesn't drag powers it on
  const plain = S.started && S.ready && e.button === 0 && !e.shiftKey && !e.altKey;
  if (plain && onLever(e)) {                    // the cue lever: lift the needle and put the arm back on its rest
    drag = { type: 'lever' };
    if (curAl() < ALPHA_REST - 0.003 || !S.cue) send({ t: 'cueTo', al: ALPHA_REST });
  } else if (plain && pa && renderer.armDistance(pa, curAl()) < (e.pointerType === 'touch' ? 0.03 : 0.011)) {
    drag = { type: 'arm', off: curAl() - armAngle(pa) };
    send({ t: 'hand', on: true, al: curAl() });
  } else if (plain && p && Math.hypot(p[0], p[1]) < R_DISC) {
    drag = { type: 'platter', ang: Math.atan2(p[1], p[0]), moved: 0, t0: performance.now(), p };
    send({ t: 'platter', on: true });
  } else drag = { type: 'orbit', x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, tap: !S.on && e.button === 0 };   // anywhere else: turn the camera
  canvas.style.cursor = 'grabbing';
});
const hover = $('hover-track');
function hoverSong(e) {                         // the song under the pointer, the way a finger finds it on a real LP
  const rec = S.drawnRec, p = !S.swap && e.pointerType !== 'touch' && rec ? renderer.pick(e.clientX, e.clientY, 0) : null;
  const r = p ? Math.hypot(p[0], p[1]) : 0, th = r > R_LABEL + 0.004 && r < R_DISC ? thetaForRadius(rec.rTab, r) : -1;
  const k = th >= 0 ? rec.tracks.findIndex((k) => th >= k.theta0 - 0.6 && th < k.theta1) : -1;
  if (k < 0) { hover.hidden = true; return; }
  hover.textContent = `${k + 1}. ${rec.tracks[k].title || 'Untitled'}`;
  hover.style.transform = `translate(${e.clientX + 14}px, ${e.clientY + 16}px)`;
  hover.hidden = false;
}
canvas.addEventListener('pointerleave', () => { hover.hidden = true; });
canvas.addEventListener('pointermove', (e) => {
  if (touches.has(e.pointerId)) touches.set(e.pointerId, [e.clientX, e.clientY]);
  if (!drag || drag.type === 'orbit') hoverSong(e); else hover.hidden = true;
  if (!drag) {
    if (e.pointerType !== 'touch') canvas.style.cursor = !S.swap && (renderer.deckButton(e.clientX, e.clientY, 0.0015) || (S.started && S.ready && onLever(e))) ? 'pointer' : 'grab';
    return;
  }
  if (drag.type === 'lever') return;
  if (drag.type === 'button') { if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > 8) drag.tap = false; return; }   // slid off: no press
  if (drag.type === 'pinch') {
    const [a, b] = [...touches.values()];
    if (b) S.zoomT = Math.max(-0.8, Math.min(0.985, drag.z0 + 0.6 * Math.log(Math.hypot(a[0] - b[0], a[1] - b[1]) / drag.d0)));
  } else if (drag.type === 'orbit') {
    S.az -= (e.clientX - drag.x) * 0.006; S.el = Math.max(0.02, Math.min(1.55, S.el + (e.clientY - drag.y) * 0.006)); S.resetting = false;
    drag.x = e.clientX; drag.y = e.clientY;
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > 6) drag.tap = false;
  } else if (drag.type === 'arm') {
    const pa = renderer.pick(e.clientX, e.clientY, 0.018);
    if (pa) send({ t: 'hand', on: true, al: armAngle(pa) + drag.off });
  } else {
    const p = renderer.pick(e.clientX, e.clientY, 0); if (!p) return;
    const a = Math.atan2(p[1], p[0]);
    let d = a - drag.ang; if (d > Math.PI) d -= TAU; else if (d < -Math.PI) d += TAU;
    drag.ang = a; drag.moved += Math.abs(d) * Math.hypot(p[0], p[1]);
    send({ t: 'platterMove', d: -d });            // platter angle is clockwise-positive
  }
});
const release = () => {
  if (!drag) return;
  if (drag.type === 'arm') send({ t: 'hand', on: false });
  else if (drag.type === 'button' && drag.tap && drag.btn === 'speed') document.querySelector('[data-rpm]:not(.on)')?.click();   // 33 <-> 45, as in Controls
  else if (drag.type === 'button' && drag.tap) {
    if (!S.on) S.tapped = performance.now();    // powers on in the click / touchend that follows (iOS needs a real gesture)
    else if (S.started && !S.swap) setMotor(!S.motor);
  }
  else if (drag.type === 'orbit' && drag.tap) S.tapped = performance.now();   // powers on in the click / touchend that follows
  else if (drag.type === 'platter') {
    send({ t: 'platter', on: false });
    const r = Math.hypot(drag.p[0], drag.p[1]);
    if (drag.moved < 0.003 && performance.now() - drag.t0 < 400 && r > R_LABEL + 0.002) send({ t: 'cueTo', al: alphaForRadius(r) });
  }
  drag = null; canvas.style.cursor = 'grab';
};
for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, (e) => { touches.delete(e.pointerId); release(); });
// A tap on the scene powers on. It has to happen in `touchend` or `click`: iOS Safari does not accept
// `pointerup` as a gesture that may start audio, and the context would stay suspended forever.
for (const type of ['touchend', 'click']) canvas.addEventListener(type, () => {
  if (!S.on && S.tapped && performance.now() - S.tapped < 800 && document.documentElement.classList.contains('ready')) { S.tapped = 0; powerOn(); }
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('wheel', (e) => { e.preventDefault(); if (S.swap) return; S.zoomT = Math.max(-0.8, Math.min(0.985, S.zoomT - e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))); }, { passive: false });

// ---------- HUD ----------
const scope = $('scope'), sc = scope.getContext('2d');
function drawScope() {
  const w = scope.width, h = scope.height, v = S.view, rows = 5, cols = 160, k = (h / 2) / 95e-6;
  sc.fillStyle = '#1c1c20'; sc.fillRect(0, 0, w, h);
  if (!v) return;
  const X = (c) => c / (cols - 1) * w, Y = (m) => h / 2 - m * k;
  const fill = new Path2D(), edge = new Path2D();
  for (let g = 0; g < rows; g++) {
    for (let c = 0; c + 1 < cols; c++) {
      const o = (g * cols + c) * 2, a0 = v[o], b0 = v[o + 1], a1 = v[o + 2], b1 = v[o + 3];
      if (a0 !== a0 || a1 !== a1 || Y(a0) > 2 * h || Y(b0) < -h) continue;      // no groove here, or far outside the view
      const x0 = X(c), x1 = X(c + 1);
      fill.moveTo(x0, Y(a0)); fill.lineTo(x1 + 0.5, Y(a1)); fill.lineTo(x1 + 0.5, Y(b1)); fill.lineTo(x0, Y(b0)); fill.closePath();
      edge.moveTo(x0, Y(a0)); edge.lineTo(x1, Y(a1)); edge.moveTo(x0, Y(b0)); edge.lineTo(x1, Y(b1));
    }
  }
  sc.fillStyle = '#060607'; sc.fill(fill);
  sc.strokeStyle = '#b9b2a6'; sc.lineWidth = 1.5; sc.stroke(edge);
  const xg = v[rows * cols * 2], hc = v[rows * cols * 2 + 1], down = hc < 40e-6;
  sc.strokeStyle = 'rgba(255,180,84,.35)'; sc.lineWidth = 1; sc.beginPath(); sc.moveTo(w / 2, 0); sc.lineTo(w / 2, h); sc.stroke();
  sc.fillStyle = down ? '#ffb454' : 'rgba(255,180,84,.25)';
  sc.beginPath(); sc.arc(w / 2, Y(xg === xg ? xg : 0), Math.max(5, 13e-6 * k), 0, TAU); sc.fill();
}
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function drawNumbers(t) {
  $('s-rpm').textContent = (t.wp * 60 / TAU).toFixed(2) + ' rpm';
  $('s-vg').textContent = (t.vg * 100).toFixed(1) + ' cm/s';
  $('s-r').textContent = (t.r * 1000).toFixed(1) + ' mm';
  $('s-err').textContent = (Math.asin(Math.max(-1, Math.min(1, t.err))) * 180 / Math.PI).toFixed(2) + '°';
  $('s-nl').textContent = (t.nIn * 1000).toFixed(1) + ' mN'; $('s-nr').textContent = (t.nOut * 1000).toFixed(1) + ' mN';
  $('s-loss').textContent = (t.loss * 100).toFixed(0) + ' %';
  $('s-xi').textContent = (t.xi * 1e6).toFixed(0) + '/' + (t.ze * 1e6).toFixed(0) + ' µm'; $('s-load').textContent = t.load != null ? (t.load * 100).toFixed(0) + ' %' : '-';
  const b = $('b-engine');
  b.textContent = t.backend === 'wasm' ? 'WASM' : 'JS'; b.disabled = !t.wasmOk; b.setAttribute('aria-label', 'Engine: ' + b.textContent);
  b.title = t.wasmOk ? 'Switch between the WebAssembly and the JavaScript engine' : 'The WebAssembly engine is not available';
  $('s-z').textContent = t.hc > 1e-4 ? (t.hc * 1000).toFixed(1) + ' mm' : (t.hc * 1e6).toFixed(1) + ' µm';   // above the local surface
}
function drawStats() {
  const t = S.tel; if (!t) return;
  // the readout only exists while the needle is on the record (with a grace period so that
  // lifting it to jump elsewhere does not make the panel blink)
  const down = t.hc < 40e-6, clock = performance.now();
  if (down) S.lastDown = clock;
  const show = down || (S.lastDown > 0 && clock - S.lastDown < 3000);
  if (show !== S.hudOn) { S.hudOn = show; $('hud').classList.toggle('on', show); }
  // each write invalidates layout; skip them while nobody can see the numbers
  if (show && !document.documentElement.classList.contains('albums-open')) drawNumbers(t);
  // in a track: its title and time, bars moving while the record turns; anywhere else: the record's name
  // only while the platter holds the record that was picked last: switching shows the new name straight away,
  // and never a track of the previous record while the new one loads
  // (a new record is put on with the needle lifted: until it has been up once, it is still settling on the old radius)
  const rec = S.rec && S.rec.pick === pick && t.recSeq === S.rec.seq && (S.rec.lifted ||= !down) ? S.rec : null;
  const k = rec && down && t.xg === t.xg ? rec.tracks.find((k) => t.theta >= k.theta0 && t.theta < k.theta1) : null;
  const ki = k ? rec.tracks.indexOf(k) : -1;
  if (ki !== (S.trackIdx ?? -1)) { S.trackIdx = ki; announce(); }
  if (k) nowPlaying(k.title, `${fmt((t.theta - k.theta0) / W33)} / ${fmt((k.theta1 - k.theta0) / W33)}`, Math.abs(t.wp) * 60 / TAU > 5);
  else if (!rec) nowPlaying(S.recTitle || 'Records');
  else nowPlaying(S.recTitle || 'Records', !down ? '' : t.xg !== t.xg ? 'off the groove'
    : t.theta >= S.rec.thetaLock ? 'run-out' : t.theta > S.rec.tracks[S.rec.tracks.length - 1].theta1 ? 'lead-out' : t.theta < S.rec.tracks[0].theta0 ? 'lead-in' : 'between tracks');
  maybeAutoFlip(t);
}

// ---------- record change: arm to rest, platter stops, old disc lifts and slides out, new one slides in ----------
// One parameter p: 0 = the disc sits on the platter, 1 = it is out of frame. A change pushes p to 1, swaps the
// disc there, and brings p back to 0. Picking again mid-way just turns it around; a failed load brings the old
// disc back. The engine only gets the new record once it is down, so what is drawn is always what plays.
const FLIP_LIFT = 0.168;  // m: standing on its edge (radius 0.151) the disc still clears the spindle (0.0115)
const SWAP_OUT = 0.9, SWAP_WAIT = 0.45, LIFT = 0.016, SLIDE = 0.8, SLIDE_DIR = [-Math.cos(AZ0), -Math.sin(AZ0)];   // screen-left in the default view
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
function beginSwap(meta) {
  if (!S.shown) return;                         // the first record of the page is simply there
  S.runoutSince = 0;
  S.shadowKey = '';
  renderer.invalidateShadow();
  if (!S.swap) {
    if (drag) { drag.tap = false; release(); }
    const flipping = sameDisc(meta, S.platterRec) && meta.id !== S.platterRec.id;   // same disc: turn it over
    S.swap = { p: 0, t0: performance.now(), meta, next: null, swapped: false, failed: false, flip: flipping };
    send({ t: 'cueTo', al: ALPHA_REST });       // needle up, arm back to its rest
    setMotor(false); send({ t: 'brake', on: true });
    if (S.moved) $('t-reset').click();          // back to the default view, so the change happens in frame
  } else Object.assign(S.swap, { meta, next: null, swapped: false, failed: false, preview: false, prepared: false });
  announce();
}
function failSwap() { if (S.swap) S.swap.failed = true; }
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const ease = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };
const easeIn = (x) => { x = clamp01(x); return x * x; };   // fastest at x = 1
const FLIP_TIME = 1.1;    // s for each half of a flip (up and over, over and down)
function stepSwap(dt) {
  const w = S.swap; if (!w) return null;
  const speed = (REDUCED.matches ? 3 : 1) / (w.flip ? FLIP_TIME : SWAP_OUT);
  const now = performance.now(), parked = !S.tel || (S.tel.al > ALPHA_REST - 0.03 && S.tel.zb > 1e-3);
  if (w.flip && w.next && !w.prepared) { renderer.prepare(w.next.rec); w.prepared = true; }   // draw the other label while the disc is still down
  // A flip turns the disc over in plain sight, through edge-on at full speed: it may only start once the other side
  // is here (its preview is enough), or it would stall edge-on waiting for it. A slide-out can wait out of frame.
  const ready = !w.flip || w.prepared || now - w.t0 > 4000;
  const go = (now - w.t0) / 1000 > SWAP_WAIT && (parked || now - w.t0 > 2500) && ready && !S.resetting;
  if (w.failed && !w.swapped) {                 // nothing new to put on: bring back what was there
    w.p = Math.max(0, w.p - speed * dt);
    if (w.p === 0) {
      S.swap = null; send({ t: 'brake', on: false });
      markRecord(S.platterRec ?? null);
      if (S.pending !== S.drawnRec) S.pending = null;   // a record that arrived but never made it onto the platter
      if (S.pending) loadRecord(); else if (S.started) play(); else start();
      announce();
    }
  } else if (!w.swapped) {
    if (go) w.p = Math.min(1, w.p + speed * dt);
    if (w.p === 1 && w.next) {                  // out of frame: put the new disc there, label and all
      renderer.setRecord(w.next.rec, w.next.vis); S.drawnRec = w.next.rec;
      S.platterRec = w.meta; w.swapped = true; w.preview = !!w.next.preview; w.next = null;
    }
  } else {
    if (w.next && !w.next.preview) {            // the real record is in (the disc drawn so far was its preview)
      renderer.setRecord(w.next.rec, w.next.vis); S.drawnRec = w.next.rec;
      w.preview = false; w.next = null;
    }
    w.p = Math.max(0, w.p - speed * dt);
    if (w.p === 0 && w.preview) {               // down, but the audio is still downloading: wait here, hands off
      if (w.failed) { S.swap = null; send({ t: 'brake', on: false }); announce(); }
    } else if (w.p === 0) {                     // down on the spindle: hand the record to the engine and play
      S.swap = null; send({ t: 'brake', on: false });
      loadRecord(); start();
      announce();
    }
  }
  if (w.flip) {                                 // lift high, turn edge-on, swap the side there, turn on down
    // The turn speeds up all the way to edge-on (p = 1) and the way back mirrors it: since the sign flips with the
    // direction of p, the angular speed carries straight through the swap, one continuous half-turn, no stop edge-on.
    // It starts while the disc is still rising, so the lift and the turn blend instead of running one after the other.
    const up = ease(w.p / 0.55), turn = easeIn((w.p - 0.2) / 0.8) * Math.PI / 2;
    return [0, 0, FLIP_LIFT * up, (w.swapped ? -1 : 1) * turn, AZ0 + Math.PI / 2];   // about the line of sight: it turns like a coin, edge-on to us
  }
  // overlapping, so the disc never comes to rest between lifting off the spindle and sliding away: the slide starts
  // as the hole clears the spindle top (0.0115 m = 72% of LIFT, at p = 0.2) while the lift is still finishing
  const lift = ease(w.p / 0.3), slide = ease((w.p - 0.2) / 0.8);
  return [SLIDE_DIR[0] * SLIDE * slide, SLIDE_DIR[1] * SLIDE * slide, LIFT * lift, 0.05 * Math.sin(Math.PI * slide) * lift];
}

// ---------- deck readout: the red 7-segment display beside the buttons, and the green START/STOP light ----------
// While a record loads it shows how much is in (%); while the size is unknown or the engine warms up, a dash runs
// across; once playing, the speed (33.3 / 45.0); powered off and idle, it is dark.
const SEG = { 0: 0x3F, 1: 0x06, 2: 0x5B, 3: 0x4F, 4: 0x66, 5: 0x6D, 6: 0x7D, 7: 0x07, 8: 0x7F, 9: 0x6F, '-': 0x40, ' ': 0 };
const GREEN = [0.2, 1.0, 0.35];
function readout(now) {
  const L = window.__load, loading = L && !L.done && now - (L.t0 || now) > 150;
  if (loading && L.total > 0) {
    const s = String(Math.min(99, Math.floor(100 * L.got / L.total))).padStart(3, ' ');
    return [...s].map((c) => SEG[c]);
  }
  if (loading || (S.on && !S.started)) { const k = Math.floor(now / 140) % 3; return [0, 1, 2].map((i) => (i === k ? SEG['-'] : 0)); }
  if (!S.started) return [0, 0, 0];
  const s = (Math.round(S.rpm * 10) / 10).toFixed(1).replace('.', '');      // "333" or "450", the point after the 2nd digit
  return [SEG[s[0]], SEG[s[1]] | 0x80, SEG[s[2]]];
}
function startLed(now) {
  const k = !S.on ? 0.2 + 0.8 * (0.5 + 0.5 * Math.sin(now / 1000 * 3.2))   // waiting to be pressed: breathing
    : !S.started ? (Math.floor(now / 250) % 2 ? 1 : 0.15)                  // warming up: blinking
    : S.motor ? 1 : 0.1;                                                   // motor on / standby
  return GREEN.map((v) => v * 2.2 * k);
}

// ---------- frame loop ----------
let frame = 0;
// One failing part must never stop the frame loop: that froze the picture while the sound carried on.
// The first error is shown in the status line so it can be read off a phone.
const seen = new Set();
function guard(name, fn) {
  try { fn(); } catch (err) {
    if (seen.has(name)) return;
    seen.add(name); console.error(name, err); status(`${name} error: ${(err && err.message) || err}`);
  }
}
addEventListener('error', (e) => { if (!seen.size) { seen.add('page'); status(`error: ${e.message}`); } });
function tick() {
  requestAnimationFrame(tick);      // first, so nothing below can end the loop
  const t = S.tel, dt = t ? Math.min(0.1, (performance.now() - S.tRecv) / 1000) : 0;
  const now = performance.now(), fdt = Math.min(0.05, (now - (S.lastFrame || now)) / 1000); S.lastFrame = now;
  let discOff = null; guard('record change', () => { discOff = stepSwap(fdt); });
  S.zoom += (S.zoomT - S.zoom) * 0.12;
  S.lever = (S.lever ?? 1) + ((S.cue ? 1 : 0) - (S.lever ?? 1)) * Math.min(1, fdt * 14);   // the cue lever follows the lift bar
  S.press ||= { start: 0, speed: 0 };            // the deck buttons sink while held
  for (const k in S.press) S.press[k] += ((drag?.type === 'button' && drag.tap && drag.btn === k ? 1 : 0) - S.press[k]) * Math.min(1, fdt * 30);
  if (frame % 6 === 0 && S.on && !S.started) powerMsg();
  if (S.resetting) {
    S.az += (AZ0 - S.az) * 0.12; S.el += (EL0 - S.el) * 0.12;
    if (Math.abs(S.az - AZ0) < 1e-3 && Math.abs(S.el - EL0) < 1e-3) { S.az = AZ0; S.el = EL0; S.resetting = false; }
  }
  const moved = Math.abs(S.zoomT) > 0.01 || Math.abs(S.az - AZ0) > 0.01 || Math.abs(S.el - EL0) > 0.01;
  if (moved !== S.moved) { S.moved = moved; $('t-reset').hidden = !moved; }
  // Behind the Albums modal the deck is dimmed: draw at a third of the rate. Smooth mode halves fps while the motor runs.
  const behindModal = document.documentElement.classList.contains('albums-open');
  if (behindModal && !S.swap && frame++ % 3 !== 0) return;
  if (S.smooth && !behindModal && !S.swap && S.motor && frame++ % 2 !== 0) return;
  guard('render', () => {
    if (OG) renderer.draw({ thp: 2.2, al: alphaForRadius(0.108), zt: 0, zoom: 0, az: -0.5, el: 0.6, motor: true, rpm: 33.3333, bare: true, dist: 1.1, at: [0.021, -0.07, -0.093], ...window.__og });   // deck high in the frame: X overlays the bottom
    else renderer.draw({ thp: t ? t.thp + t.wp * dt : 0, al: t ? t.al : ALPHA_REST, zt: t ? t.zb + t.ze : 5e-3, zoom: S.zoom, az: S.az, el: S.el, motor: S.motor, rpm: S.rpm, discOff, lever: S.lever,
      press: S.press, startLed: startLed(now), seg: readout(now), ...gfxPass(discOff) });
  });
  const scopeEvery = S.smooth ? 4 : 2;
  if (frame++ % scopeEvery === 0 && S.hudOn && !behindModal) guard('groove view', drawScope);
  if (frame % 6 === 0) guard('readout', drawStats);
}
tick();
window.__rp = { S, get ctx() { return ctx; }, send, renderer, stylusXY, alphaForRadius, thetaForRadius, grooveRadius };   // debugging handle
