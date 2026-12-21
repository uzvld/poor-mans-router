import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RouterStateStore } from '../state.ts';

// state.json is shared by every OMP process on the machine: the fresh process Multica spawns
// per attempt AND any long-lived interactive session that happens to be open. Each process
// loads the file once at session_start and writes its whole in-memory routes map back on
// every agent_end. Without a merge, a long-lived session's next save silently erases the
// cooldown a short-lived process just recorded, and the dead route is re-selected as if it
// had never failed (live 2026-09-19: no trinity entry at all in state.json despite 50
// logged 404s, while the file was being rewritten every few minutes by unrelated sessions).

function tmpStateFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pmr-state-')), 'state.json');
}

test('a stale process saving its own routes does not erase a cooldown another process persisted', () => {
  const file = tmpStateFile();
  fs.writeFileSync(file, JSON.stringify({ routes: {} }));

  const longLived = new RouterStateStore(file);
  longLived.load();

  const shortLived = new RouterStateStore(file);
  shortLived.load();
  const cooldownUntil = Date.now() + 15 * 60_000;
  shortLived.markCooldown('kilo/dead:free', cooldownUntil, 'model does not exist');
  shortLived.save();

  longLived.recordSuccess('anthropic/claude-sonnet-5');
  longLived.save();

  const reloaded = new RouterStateStore(file);
  reloaded.load();
  assert.equal(reloaded.get('kilo/dead:free')?.cooldownUntil, cooldownUntil, 'cooldown written by the other process was erased');
  assert.ok(reloaded.get('anthropic/claude-sonnet-5')?.lastSuccessAt, 'own write must still land');
});

test('a newer success from a stale process cannot erase an active cooldown', () => {
  const file = tmpStateFile();
  fs.writeFileSync(file, JSON.stringify({ routes: {} }));
  const now = Date.now();
  const longLived = new RouterStateStore(file);
  longLived.load();
  const shortLived = new RouterStateStore(file);
  shortLived.load();

  shortLived.markCooldown('p/m', now + 60_000, '429', now, 'route');
  shortLived.save();
  longLived.recordSuccess('p/m', now + 1);
  longLived.save();

  const reloaded = new RouterStateStore(file);
  reloaded.load();
  assert.equal(reloaded.get('p/m')?.cooldownUntil, now + 60_000);
});

test('a newer explicit cooldown can shorten an earlier deadline in the same scope', () => {
  const file = tmpStateFile();
  fs.writeFileSync(file, JSON.stringify({ routes: {} }));
  const now = Date.now();
  const first = new RouterStateStore(file);
  first.load();
  first.markCooldown('p/m', now + 60_000, 'heuristic 429', now, 'route');
  first.save();

  const second = new RouterStateStore(file);
  second.load();
  second.markCooldown('p/m', now + 30_000, 'confirmed reset', now + 1, 'route');
  second.save();

  const reloaded = new RouterStateStore(file);
  reloaded.load();
  assert.equal(reloaded.get('p/m')?.cooldownUntil, now + 30_000);
  assert.equal(reloaded.get('p/m')?.reason, 'confirmed reset');
});

test('a later cache write preserves newer per-account measurements', () => {
  const file = tmpStateFile();
  fs.writeFileSync(file, JSON.stringify({ routes: {} }));
  const now = Date.now();
  const fresh = new RouterStateStore(file);
  fresh.load();
  const stale = new RouterStateStore(file);
  stale.load();
  const reports = (fetchedAt: number) => [
    { provider: 'p', credentialKey: 'p#1', fetchedAt, windows: [] },
    { provider: 'p', credentialKey: 'p#2', fetchedAt, windows: [] },
  ];

  fresh.saveTelemetry({ ompReports: reports(now), codexbar: [] }, now);
  fresh.save();
  stale.saveTelemetry({ ompReports: reports(now - 1000).slice(0, 1), codexbar: [] }, now + 1000);
  stale.save();

  const reloaded = new RouterStateStore(file);
  reloaded.load();
  const cached = reloaded.telemetry(now + 1000);
  assert.equal(cached?.ompReports.length, 2);
  assert.ok(cached?.ompReports.every((report: any) => report.fetchedAt === now));
});

test('the newer per-route record wins when two processes wrote the same route', () => {
  const file = tmpStateFile();
  fs.writeFileSync(file, JSON.stringify({ routes: {} }));

  const a = new RouterStateStore(file);
  a.load();
  const b = new RouterStateStore(file);
  b.load();

  const t0 = 1_000_000;
  a.recordSuccess('kilo/x:free', t0);
  a.save();
  b.markCooldown('kilo/x:free', t0 + 60_000, 'later failure', t0 + 1);
  b.save();
  // a's in-memory view is older than what b persisted; a must not roll the route back.
  a.recordSuccess('other/y', t0 + 2);
  a.save();

  const reloaded = new RouterStateStore(file);
  reloaded.load();
  assert.equal(reloaded.get('kilo/x:free')?.cooldownUntil, t0 + 60_000);
});
