#!/usr/bin/env node
/**
 * Fail the desktop build when the bundled bridge sidecar is older than the bridge source.
 *
 * The sidecar (`src-tauri/binaries/duosub-bridge-<target-triple>`) is a prebuilt binary that
 * Tauri copies into the .app. Nothing regenerates it automatically, so a `tauri build` after
 * changing the bridge happily ships the OLD bridge inside a NEW desktop version — observed
 * for real: the 1.3.36 app still served the removed `/permissions/open-live-captions` route.
 *
 * mtime is a heuristic (same class as cargo's own freshness checks) but it is cheap and it
 * turns a silent stale-binary bug into a loud build error. Run `npm run build:bridge` first.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoDir = dirname(desktopDir);
const binariesDir = join(desktopDir, 'src-tauri', 'binaries');

let sidecars = [];
try {
  sidecars = readdirSync(binariesDir).filter((name) => name.startsWith('duosub-bridge'));
} catch {
  // Missing directory is the same failure as an empty one: no sidecar to bundle.
}
if (sidecars.length === 0) {
  console.error(
    `[bridge-sidecar] no duosub-bridge-* binary in ${binariesDir}\n` +
      '[bridge-sidecar] build + stage one first: npm run build:bridge && npm run stage:bridge',
  );
  process.exit(1);
}

const newest = (dir) => {
  let newestMs = 0;
  let newestPath = '';
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = newest(path);
      if (nested.ms > newestMs) {
        newestMs = nested.ms;
        newestPath = nested.path;
      }
    } else if (entry.isFile()) {
      const ms = statSync(path).mtimeMs;
      if (ms > newestMs) {
        newestMs = ms;
        newestPath = path;
      }
    }
  }
  return { ms: newestMs, path: newestPath };
};

const sources = [
  join(repoDir, 'bridge', 'src'),
  join(repoDir, 'bridge', 'Cargo.toml'),
  join(repoDir, 'vendor', 'wisp', 'crates'),
];
let sourceMs = 0;
let sourcePath = '';
for (const source of sources) {
  const found = statSync(source).isDirectory() ? newest(source) : { ms: statSync(source).mtimeMs, path: source };
  if (found.ms > sourceMs) {
    sourceMs = found.ms;
    sourcePath = found.path;
  }
}

let stale = false;
for (const sidecar of sidecars) {
  const sidecarMs = statSync(join(binariesDir, sidecar)).mtimeMs;
  if (sidecarMs < sourceMs) {
    stale = true;
    console.error(
      `[bridge-sidecar] ${sidecar} is older than the bridge source:\n` +
        `[bridge-sidecar]   sidecar: ${new Date(sidecarMs).toISOString()}\n` +
        `[bridge-sidecar]   source:  ${sourcePath} (${new Date(sourceMs).toISOString()})\n` +
        '[bridge-sidecar] rebuild + restage it: npm run build:bridge && npm run stage:bridge',
    );
  }
}

if (stale) process.exit(1);

// A plain `cp` of the bridge binary looks fresh by mtime but dies at launch with
// "Library not loaded: @rpath/libonnxruntime…" because it lacks the rpaths that
// scripts/stage-bridge-sidecar.sh adds. Check the load commands too, not just the age.
if (process.platform === 'darwin') {
  // `@loader_path/../Resources` is where the ASR dylibs live inside the .app: without it the
  // sidecar starts but dyld cannot load libonnxruntime (the env fallback does not apply to
  // @rpath names).
  const required = ['@loader_path', '@loader_path/../Resources', '/usr/lib/swift'];
  for (const sidecar of sidecars) {
    const loadCommands = execFileSync('otool', ['-l', join(binariesDir, sidecar)], { encoding: 'utf8' });
    const rpaths = [...loadCommands.matchAll(/cmd LC_RPATH[\s\S]*?path ([^\s(]+)/g)].map((m) => m[1]);
    const missing = required.filter((rpath) => !rpaths.includes(rpath));
    if (missing.length > 0) {
      console.error(
        `[bridge-sidecar] ${sidecar} is missing rpath(s): ${missing.join(', ')}\n` +
          '[bridge-sidecar] stage it with the script that adds them: npm run stage:bridge',
      );
      process.exit(1);
    }
  }
}

console.log(`[bridge-sidecar] fresh: ${sidecars.join(', ')}`);
