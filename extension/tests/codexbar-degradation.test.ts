import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchCodexBarUsage } from '../telemetry.ts';
import { claimFile } from '../state.ts';

async function withoutCacheProxy(run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('cache proxy unavailable'); }) as any;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('a peer holding the CodexBar CLI claim prevents a duplicate CLI launch', async () => {
  await withoutCacheProxy(async () => {
    let execCalls = 0;
    const exec = { async exec() { execCalls++; return { code: 0, stdout: '[]' }; } };
    const result = await fetchCodexBarUsage(exec, { claimCli: () => undefined } as any);
    assert.equal(result, undefined);
    assert.equal(execCalls, 0);
  });
});

test('the CodexBar CLI claim is released after the fetch', async () => {
  await withoutCacheProxy(async () => {
    let released = false;
    const exec = { async exec() { return { code: 0, stdout: '[]' }; } };
    const result = await fetchCodexBarUsage(exec, {
      claimCli: () => () => { released = true; },
    } as any);
    assert.deepEqual(result, []);
    assert.equal(released, true);
  });
});

test('the shared file claim admits one writer and can be reacquired after release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmr-codexbar-claim-'));
  const lock = path.join(dir, 'codexbar.lock');
  const first = claimFile(lock);
  assert.equal(typeof first, 'function');
  assert.equal(claimFile(lock), undefined);
  first?.();
  const second = claimFile(lock);
  assert.equal(typeof second, 'function');
  second?.();
  fs.rmSync(dir, { recursive: true, force: true });
});
