// Compiles native Swift MacRemote + OrbitCore and runs its built-in --selftest suite.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('native Swift OrbitCore policy, validation, proxy, OpenClaw and DDC selftests pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'macremote-test-'));
  const bin = join(dir, 'MacRemote');
  try {
    execFileSync('swiftc', ['-swift-version', '5', '-parse-as-library', 'launcher/MacRemote.swift', 'launcher/OrbitCore.swift', '-o', bin], { cwd: ROOT });
    const out = execFileSync(bin, ['--selftest'], { encoding: 'utf8' });
    assert.match(out, /^OK \(\d+ checks passed\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
