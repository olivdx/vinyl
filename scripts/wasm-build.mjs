// Build public/vinyl/src/engine.wasm from wasm/ with the Rust toolchain in compose.yaml. Needs Docker, not Rust.
//   pnpm wasm                                     build and install
//   pnpm wasm:check                               build, and exit 1 if the committed file differs
//   pnpm wasm --features <list> --out <path>      build a variant somewhere else
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url)), src = join(root, 'public/vinyl/src');
const fail = (msg) => { console.error(`wasm: ${msg}`); process.exit(1); };
const { values: { check, features, out: outArg } } = parseArgs({ options: { check: { type: 'boolean' }, features: { type: 'string' }, out: { type: 'string' } } });
if (features && !outArg) fail('--features needs --out: engine.wasm is always the plain build');
const out = outArg ? resolve(outArg) : join(src, 'engine.wasm');

// One Compose project, so one /target volume, per checkout: cargo compares timestamps, and with a shared volume
// it could take another checkout's build for its own.
const project = `vinyl-wasm-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
const tmpName = `.engine-${process.pid}.wasm`, tmp = join(src, tmpName);
const build = 'out=$1; shift; cargo build --release --locked "$@" && cp /target/wasm32-unknown-unknown/release/engine.wasm "/out/$out"';
const args = ['compose', '-p', project, '-f', join(root, 'compose.yaml'), 'run', '--rm', '-T', '--build', 'wasm',
  'sh', '-c', build, 'sh', tmpName, ...(features ? ['--features', features] : [])];

let error;
try {
  // Compose would otherwise read .env for its own substitutions
  const r = spawnSync('docker', args, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1' } });
  if (r.error) error = `cannot run docker (${r.error.message})`;
  else if (r.status !== 0) error = 'build failed';
  else if (!check) copyFileSync(tmp, out);           // a copy, so on Linux the file belongs to the user and not to root
  else if (!readFileSync(tmp).equals(readFileSync(out))) error = `${out} is not what wasm/ builds; run pnpm wasm and commit it`;
} catch (e) { error = e.message; } finally { rmSync(tmp, { force: true }); }
if (error) fail(error);
console.log(check ? `wasm: ${out} is up to date` : `wasm: built ${out} (${readFileSync(out).length} bytes)`);
