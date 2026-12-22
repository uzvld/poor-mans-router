import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { claimFile, claimFileBlocking } from '../state.ts';

test('simultaneous process cooldowns wait for the state lock and both survive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmr-state-process-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ routes: {} }));
  const hash = createHash('sha256').update(file).digest('hex').slice(0, 16);
  const lock = path.join(os.tmpdir(), `pmr-state-${hash}.lock`);
  const release = claimFile(lock);
  assert.equal(typeof release, 'function');
  const moduleUrl = pathToFileURL(path.resolve('state.ts')).href;
  const source = `
    import { RouterStateStore } from ${JSON.stringify(moduleUrl)};
    const store = new RouterStateStore(process.env.PMR_TEST_STATE!);
    store.load();
    store.markCooldown(process.env.PMR_TEST_ROUTE!, 9_999_999_999_999, '429', 1000, 'route');
    store.save();
  `;
  const children = ['child/a', 'child/b'].map((route) => Bun.spawn(['bun', '-e', source], {
    cwd: process.cwd(),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 5_000,
    env: { ...process.env, PMR_TEST_STATE: file, PMR_TEST_ROUTE: route },
  }));

  try {
    await Bun.sleep(150);
    const waiting = children.map((child) => child.exitCode === null);
    release?.();
    const results = await Promise.all(children.map(async (child) => ({
      code: await child.exited,
      stderr: await new Response(child.stderr).text(),
    })));
    assert.deepEqual(waiting, [true, true]);
    for (const result of results) assert.equal(result.code, 0, result.stderr);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(saved.routes['child/a']);
    assert.ok(saved.routes['child/b']);
  } finally {
    release?.();
    for (const child of children) if (child.exitCode === null) child.kill();
    fs.rmSync(lock, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a blocking state claim does not fail open on lock errors', () => {
  assert.equal(typeof claimFile('\0'), 'function');
  assert.equal(claimFileBlocking('\0', 1), undefined);
});
