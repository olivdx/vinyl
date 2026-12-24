# vinyl-clone

A Next.js port of [rauchg/vinyl](https://github.com/rauchg/vinyl) (MIT, see `LICENSE`): a record player
simulated from the groove up. The music is cut into a spiral groove and a simulated stylus reads it back.
This version adds an **Albums** picker and an animated record change on the platter.

## Run

```bash
npm install
npm run dev        # http://localhost:3000
npm run build && npm start
```

Node 22+. Physics tests from the original still run: `npm test`, `npm run bench`.

## Adding an album

1. Make a folder in `albums/`, e.g. `albums/mck/`, with the songs (FLAC, MP3, WAV, M4A, OGG...) and the cover as
   `cover.jpg` or `cover.png`. Title, artist, song names and order come from the files' tags (or the file names).
2. Run `npm run albums` (needs ffmpeg/ffprobe on PATH). Each album is pressed as real LPs: as many sides as it needs
   at up to 20 minutes each, two sides to a disc, songs in order, sides as even as possible. A side that does not fit
   is cut quieter until it does. Only albums whose files changed are re-cut.
3. Reload the page: the album is under **Albums**.

Output: `public/vinyl/assets/<album>/<side>/` (the cut sides), `public/covers/<album>.jpg|png`, `public/vinyl/library.json`.
The source audio stays in `albums/` and is never served (it is git-ignored). Optional `albums/<folder>/album.json`:
`{ "title": "...", "by": "...", "sides": 4 }`.

### Serving the albums from Cloudflare R2

Set these in `.env` and `npm run albums` uploads what changed after cutting (`npm run r2` uploads on its own;
add `--dry` to only list, `--prune` to also delete sides no longer in the library):

```
NEXT_PUBLIC_ALBUMS_URL=https://<public bucket URL>/   # the page reads library.json, assets/, covers/ from here
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...                                  # R2 API token with Object Read & Write on the bucket
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=...
```

The bucket needs public access and a CORS rule allowing GET/HEAD from the site's origin, exposing `Content-Length`.

The built-in double LP (*Public Domain Sessions*) is defined in `public/vinyl/src/records.js`; to give it a cover,
drop an image in `public/covers/` and set `cover` on `ALBUM` there (e.g. `'/covers/collection.jpg'`).

## Playing it like a record

- Each album is shown as its discs and sides. Pick a side to put it on, or a song to drop the needle at its start.
- Click anywhere on the disc to put the needle down there; hovering shows which song is under the pointer.
- **Flip** (in Controls, or the F key) turns the record over. Changing to a side of another disc slides the disc
  off and the new one on; the other side of the same disc is flipped.

## Layout

- `app/`: the Next.js page. `page.tsx` is the original markup, `albums.tsx` the Albums button and modal,
  `engine-loader.tsx` starts the engine after hydration, `boot.ts` starts downloading the first record
  before anything else loads.
- `public/vinyl/src/`: the original engine, unbundled ES modules (WebGL2 deck, AudioWorklet physics,
  lathe and pressing worker). It is served as is because the worklet and worker are loaded by URL.
  Changes from upstream: paths under `/vinyl/`, the record shelf replaced by the Albums bridge
  (`window.vinyl`, `vinyl:state` / `vinyl:open-albums` events), the record-change animation
  (`stepSwap` in `main.js`, `discOff` in `render.js`), and a platter brake used during a change
  (`brake` in `engine-core.js` / `worklet.js`).
- `public/vinyl/assets/`, `public/vinyl/records/`: the precut records and their source audio
  (licences in the upstream README; *Summer: Presto* is CC BY-SA 4.0).
- `lathe.mjs`: re-cuts records into `public/vinyl/assets/` (`npm run lathe`, needs ffmpeg).

## WASM engine

The audio engine exists twice: in JavaScript (`engine-core.js`, `groove.js`) and in Rust (`wasm/`), built to
`public/vinyl/src/engine.wasm`. Rust does the per-sample work: the stylus, arm and platter physics, and the groove
walls as the tip feels them. Parameters, commands and telemetry stay in `engine.js`. Both give the same output bit
for bit, which `npm test` checks in Node. If only `test/golden.mjs` fails after a Node upgrade, most likely V8's
`Math` functions have changed, not the engine: record again with `node test/golden.mjs --update`.

- The page plays with WASM. The **engine** button in the readout (shown while the needle is down) switches to JS and
  back without stopping the music, and the choice is remembered.
- If `engine.wasm` does not arrive within 3 seconds, does not start, or fails while playing, the JS engine takes over.
- `engine.wasm` is committed, so only changing the Rust code needs Docker: `pnpm wasm` builds it, `pnpm wasm:check`
  checks that the committed file is what `wasm/` builds.

`node test/wasm-bench.mjs` times each callback (128 samples, 2.67 ms of sound at 48 kHz). On an i7-12700 with Node
26.14.0, 2026-12-24, median of 5 runs of 10 s, with node pinned to the performance cores (left alone, Windows moves it
to the efficiency cores, where both engines take up to twice as long):

| Stylus | Engine | Load | p50 ms | p99 ms | max ms |
|---|---|---|---|---|---|
| conical | JS | 8.2% | 0.140 | 0.763 | 2.130 |
| | WASM | 5.0% | 0.111 | 0.281 | 3.395 |
| elliptical | JS | 7.9% | 0.139 | 0.693 | 2.823 |
| | WASM | 4.8% | 0.110 | 0.237 | 2.920 |
| microline | JS | 7.6% | 0.139 | 0.638 | 1.994 |
| | WASM | 4.7% | 0.109 | 0.228 | 2.629 |

WASM is the default because its p99 is lower, but JS already had a p99 well inside the 2.67 ms on this machine. The
slowest callback is not better with WASM: it varies from run to run, in either engine's favour, and can go over. In the
browser the figures are coarse (Chrome and Edge 159 on Windows, timed with `Date.now`): a median DSP load of 9-11% with
WASM and 16-17% with JS. Firefox, Safari and phones were not checked. The first switch to JS after loading the page can
cost a few slow blocks.

Two faster variants are in the Rust code as Cargo features, but they are off and not shipped, because their output is
not exact. Change against the shipped build, same machine and date, conical / elliptical / microline:

| Variant | Mean time | p99 time | Audio error | Largest wall error, whole disc |
|---|---|---|---|---|
| `fast-simd`: groove walls in f32 | -7.0 / -6.3 / -7.3% | -26 / -25 / -25% | -126 / -109 / -97 dB | 2.3e-9 / 1.3e-8 / 1.3e-7 m |
| `fast-math`: `sin`, `cos`, `atan2`, `hypot` in Rust | -1.5 / -4.4 / -4.2% | +3 / -5 / -2% | -173 / -179 / -177 dB | 0 |
| both | -8.6 / -9.5 / -8.6% | -23 / -27 / -24% | -126 / -109 / -97 dB | 2.3e-9 / 1.3e-8 / 1.3e-7 m |

The limit for the walls was 1.4e-11 m. `fast-simd` and both together stay within it over 40 groove blocks (at most
1.1e-11 m) but not over the whole disc, where 26 / 15 / 3 of 9.39 million values are over. `fast-math` stays exact on
the walls, but gains less than the 5% asked for.

## Changing records

Pick a side or a song under **Albums** (or click the now-playing title). The arm parks, the platter brakes, the
disc lifts and slides out, the new one slides in and drops onto the spindle, then the needle goes down.
The engine only receives the new record once it is on the platter, so what you see is what plays.
Interaction with the deck is locked during the change.
