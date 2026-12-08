import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
export const checkoutRoot = resolve(packageRoot);

function executable(path: string, selector: string): string {
  if (!isAbsolute(path)) throw Error(`${selector} must name an absolute executable path`);
  try {
    // Preserve symlink paths so argv[0]-dispatching shims (e.g. mise) keep their name.
    const binary = resolve(path);
    if (!statSync(binary).isFile()) throw Error('not a regular file');
    accessSync(binary, constants.X_OK);
    return binary;
  } catch (error) {
    throw Error(`${selector} must name a regular executable: ${path} (${String(error)})`);
  }
}

/** The first regular executable named `streams` in an absolute `PATH` directory. */
function installedStreamsBin(path: string | undefined): string | null {
  for (const directory of (path ?? '').split(delimiter)) {
    try {
      return executable(join(directory, 'streams'), 'PATH');
    } catch {}
  }
  return null;
}

/**
 * Pin reporting and native subprocesses to one Rust CLI: `STREAMS_BIN_PATH`, then `streams`
 * on `PATH`, then this checkout's debug build.
 */
export function resolveStreamsBin(env: NodeJS.ProcessEnv = process.env): string {
  if (env.STREAMS_BIN_PATH !== undefined) {
    return executable(env.STREAMS_BIN_PATH, 'STREAMS_BIN_PATH');
  }
  const installed = installedStreamsBin(env.PATH);
  if (installed !== null) return installed;
  const binary = join(resolve(packageRoot, env.CARGO_TARGET_DIR ?? 'target'), 'debug', 'streams');
  try {
    return executable(binary, 'Checkout Rust CLI');
  } catch (error) {
    throw Error(`${String(error)}. Install streams on PATH with just install-cli, build this checkout with cargo build --locked --bin streams in ${packageRoot} (using the same CARGO_TARGET_DIR), or set STREAMS_BIN_PATH to an absolute Rust executable`);
  }
}
