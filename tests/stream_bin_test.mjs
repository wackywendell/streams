import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url);
const source = readFileSync(new URL('../extensions/stream-checkpoint/streams-bin.ts', import.meta.url), 'utf8');
async function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'streams-selector-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const module = join(root, 'extensions/stream-checkpoint/streams-bin.ts');
  mkdirSync(dirname(module), { recursive: true });
  writeFileSync(module, source);
  const { resolveStreamsBin } = await jiti.import(module);
  const executable = path => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
    return realpathSync(path);
  };
  return { root, select: resolveStreamsBin, executable };
}

test('selector import is inert; without PATH streams, the default ignores .venv and stale release binaries', async t => {
  const f = await fixture(t);
  const python = f.executable(join(f.root, '.venv/bin/streams'));
  f.executable(join(f.root, 'target/release/streams'));
  const empty = join(f.root, 'empty');mkdirSync(empty);
  assert.throws(() => f.select({ PATH: empty }), error => {
    assert.ok(error.message.includes(join(f.root, 'target/debug/streams')));
    assert.match(error.message, /cargo build --locked --bin streams/);
    assert.ok(!error.message.includes(python));
    return true;
  });
  const debug = f.executable(join(f.root, 'target/debug/streams'));
  assert.equal(f.select({ PATH: empty }), debug);
});

test('streams on PATH takes priority over the checkout debug build, skipping unusable entries', async t => {
  const f = await fixture(t);
  f.executable(join(f.root, 'target/debug/streams'));
  const unusable = f.executable(join(f.root, 'unusable/streams'));chmodSync(unusable, 0o600);
  const installed = f.executable(join(f.root, 'installed/streams'));
  const path = ['', 'relative', dirname(unusable), dirname(installed)].join(delimiter);
  assert.equal(f.select({ PATH: path }), installed);
});

test('Cargo target requests resolve against package root, never the caller cwd or default target', async t => {
  const f = await fixture(t);
  f.executable(join(f.root, 'target/debug/streams'));
  const requested = f.executable(join(f.root, 'custom target/debug/streams'));
  const cwd = process.cwd();
  process.chdir(dirname(f.root));
  try {
    assert.equal(f.select({ CARGO_TARGET_DIR: 'custom target' }), requested);
    assert.equal(f.select({ CARGO_TARGET_DIR: join(f.root, 'custom target') }), requested);
    assert.throws(() => f.select({ CARGO_TARGET_DIR: 'absent-target' }), /absent-target\/debug\/streams/);
  } finally { process.chdir(cwd); }
});

test('symlinked executables preserve their path so argv[0] shims dispatch correctly', async t => {
  const f = await fixture(t), binary = f.executable(join(f.root, 'bin/mise'));
  const shim = join(f.root, 'shims/streams');
  mkdirSync(dirname(shim), { recursive: true });
  symlinkSync(binary, shim);
  assert.equal(f.select({ PATH: dirname(shim) }), shim);
  assert.equal(f.select({ STREAMS_BIN_PATH: shim, CARGO_TARGET_DIR: 'absent' }), shim);
});

test('broken symlinks are skipped on PATH and rejected in STREAMS_BIN_PATH', async t => {
  const f = await fixture(t);
  const broken = join(f.root, 'broken/streams');
  mkdirSync(dirname(broken), { recursive: true });
  symlinkSync(join(f.root, 'missing-target'), broken);
  const installed = f.executable(join(f.root, 'installed/streams'));
  assert.equal(f.select({ PATH: [dirname(broken), dirname(installed)].join(delimiter) }), installed);
  assert.throws(() => f.select({ STREAMS_BIN_PATH: broken, PATH: dirname(installed) }), /STREAMS_BIN_PATH/);
});

test('invalid explicit selectors fail without trying Cargo, .venv or PATH', async t => {
  const f = await fixture(t), binary = f.executable(join(f.root, 'target/debug/streams'));
  const nonExecutable = f.executable(join(f.root, 'not executable'));chmodSync(nonExecutable, 0o600);
  f.executable(join(f.root, '.venv/bin/streams'));
  for (const value of ['', 'streams', resolve(f.root, 'missing'), f.root, nonExecutable]) {
      assert.throws(() => f.select({ STREAMS_BIN_PATH: value, PATH: dirname(binary) }), /STREAMS_BIN_PATH/);
  }
});
