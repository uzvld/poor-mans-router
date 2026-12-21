import test from 'node:test';
import assert from 'node:assert/strict';
import { cooldownFromRetry, evaluateRouteHealth } from '../health.ts';
import { normalizeCodexBarProvider, normalizeOmpUsage } from '../telemetry.ts';

const NOW = 1_800_000_000_000;
const FRESH = NOW - 60_000;
const STALE = NOW - 16 * 60_000;

function report(credentialKey: string, fetchedAt: number, remainingFraction: number, resetsAt?: number) {
  return {
    provider: 'p',
    credentialKey,
    fetchedAt,
    windows: [{ id: 'window', shared: true, remainingFraction, resetsAt, status: remainingFraction <= 0 ? 'exhausted' : 'ok' }],
  };
}

function health(ompReports: any[], codexbar: any[] = [], local?: any) {
  return evaluateRouteHealth({ provider: 'p', modelId: 'm', free: false }, {
    ompReports,
    codexbar,
    local,
    reservePct: 10,
    now: NOW,
  });
}

test('normalization does not invent a fresh measurement timestamp', () => {
  const omp = normalizeOmpUsage({ reports: [{ provider: 'p', limits: [] }] });
  assert.equal(omp[0]?.fetchedAt, 0);
  const codexbar = normalizeCodexBarProvider({
    provider: 'p',
    usage: { primary: { usedPercent: 100 } },
  }, NOW);
  assert.equal(codexbar.fetchedAt, 0);
  const unavailable = normalizeCodexBarProvider({ provider: 'p', error: { message: 'unavailable' } }, NOW);
  assert.equal(unavailable.fetchedAt, 0);
});

test('ISO and numeric-string source timestamps are preserved', () => {
  const fetchedAt = Date.parse('2026-12-21T12:00:00Z');
  const generatedAt = Date.parse('2026-12-21T12:01:00Z');
  const resetsAt = Date.parse('2026-12-21T13:00:00Z');
  const reports = normalizeOmpUsage({
    generatedAt: new Date(generatedAt).toISOString(),
    reports: [
      {
        provider: 'p',
        fetchedAt: String(fetchedAt),
        limits: [{ scope: { shared: true }, window: { resetsAt: new Date(resetsAt).toISOString() }, amount: { remainingFraction: 0 }, status: 'exhausted' }],
      },
      { provider: 'p', limits: [] },
    ],
  });
  assert.equal(reports[0]?.fetchedAt, fetchedAt);
  assert.equal(reports[0]?.windows[0]?.resetsAt, resetsAt);
  assert.equal(reports[1]?.fetchedAt, generatedAt);
  const codexbar = normalizeCodexBarProvider({
    provider: 'p',
    usage: { updatedAt: fetchedAt, primary: { usedPercent: 1 } },
  }, NOW);
  assert.equal(codexbar.fetchedAt, fetchedAt);
});

test('numeric-string CodexBar reset timestamps remain allowance deadlines', () => {
  const fetchedAt = NOW - 60_000;
  const resetsAt = NOW + 60_000;
  const result = normalizeCodexBarProvider({
    provider: 'p',
    usage: {
      updatedAt: String(fetchedAt),
      primary: { usedPercent: 100, resetsAt: String(resetsAt) },
    },
  }, NOW);
  assert.equal(result.fetchedAt, fetchedAt);
  assert.equal(result.exhaustionScope, 'allowance');
  assert.equal(result.blockedUntil, resetsAt);
});

test('stale exhaustion is absence of data, not a fresh provider veto', () => {
  const result = health([report('p#1', STALE, 0, NOW + 60_000)]);
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'STALE');
  assert.equal(result.cooldownUntil, undefined);
});

test('a stale healthy account cannot make fresh exhaustion look fresh', () => {
  const result = health([
    report('p#1', STALE, 0.9),
    report('p#2', FRESH, 0, NOW + 60_000),
  ]);
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'UNKNOWN');
  assert.equal(result.cooldownUntil, undefined);
});

test('one fresh healthy account keeps the route available while another is exhausted', () => {
  const result = health([
    report('p#1', FRESH, 0, NOW + 60_000),
    report('p#2', FRESH, 0.9),
  ]);
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'FRESH');
});

test('cooldown requires a confirmed reset for every exhausted account', () => {
  const missingReset = health([
    report('p#1', FRESH, 0, NOW + 60_000),
    report('p#2', FRESH, 0),
  ]);
  assert.equal(missingReset.state, 'COOLDOWN');
  assert.equal(missingReset.cooldownUntil, undefined);

  const confirmed = health([
    report('p#1', FRESH, 0, NOW + 60_000),
    report('p#2', FRESH, 0, NOW + 120_000),
  ]);
  assert.equal(confirmed.cooldownUntil, NOW + 60_000);
});

test('small source clock skew is tolerated but future measurements are not', () => {
  const skewed = health([report('p#1', NOW + 30_000, 0.9)]);
  assert.equal(skewed.freshness, 'FRESH');
  const future = health([report('p#1', NOW + 120_000, 0)]);
  assert.equal(future.state, 'AVAILABLE');
  assert.equal(future.freshness, 'STALE');
});

test('a local runtime failure outranks stale telemetry', () => {
  const result = health(
    [report('p#1', STALE, 0.9)],
    [],
    { cooldownUntil: NOW + 30_000, reason: '429', lastFailureAt: NOW },
  );
  assert.equal(result.state, 'COOLDOWN');
  assert.equal(result.cooldownUntil, NOW + 30_000);
});

test('stale CodexBar exhaustion is not a fresh veto', () => {
  const result = health([], [{
    provider: 'p',
    telemetryAvailable: true,
    exhausted: true,
    draining: false,
    paidBalanceKnown: false,
    fetchedAt: STALE,
    blockedUntil: NOW + 60_000,
  }]);
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'STALE');
});

test('CodexBar unavailability is unknown rather than exhausted', () => {
  const result = health([], [{
    provider: 'p',
    telemetryAvailable: false,
    exhausted: false,
    draining: false,
    paidBalanceKnown: false,
    fetchedAt: FRESH,
  }]);
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'UNKNOWN');
});

test('an OMP report without capacity windows does not erase CodexBar exhaustion', () => {
  const result = health(
    [{ provider: 'p', credentialKey: 'p#1', fetchedAt: FRESH, windows: [] }],
    [{
      provider: 'p',
      telemetryAvailable: true,
      exhausted: true,
      draining: false,
      paidBalanceKnown: false,
      fetchedAt: FRESH,
      blockedUntil: NOW + 60_000,
    }],
  );
  assert.equal(result.state, 'COOLDOWN');
  assert.equal(result.freshness, 'FRESH');
});

test('fresh OMP capacity outranks stale CodexBar exhaustion', () => {
  const result = health(
    [report('p#1', FRESH, 0.9)],
    [{
      provider: 'p',
      telemetryAvailable: true,
      exhausted: true,
      draining: false,
      paidBalanceKnown: false,
      fetchedAt: STALE,
    }],
  );
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'FRESH');
});

test('a fresh post-reset report makes the route available again', () => {
  const result = health(
    [report('p#1', FRESH, 0.9)],
    [],
    { cooldownUntil: NOW - 1, reason: 'quota reset', lastFailureAt: NOW - 60_000 },
  );
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'FRESH');
});

test('model-family quota windows apply only to the matching family', () => {
  for (const [tier, modelId, otherModel] of [
    ['sonnet', 'claude-sonnet-5', 'claude-opus-5'],
    ['opus', 'claude-opus-5', 'claude-sonnet-5'],
    ['astra', 'gpt-6-astra', 'gpt-5.6-luna'],
  ]) {
    const reports = [{
      provider: 'p',
      credentialKey: 'p#1',
      fetchedAt: FRESH,
      windows: [{ id: tier, shared: false, tier, remainingFraction: 0, resetsAt: NOW + 60_000, status: 'exhausted' }],
    }];
    const matching = evaluateRouteHealth({ provider: 'p', modelId, free: false }, {
      ompReports: reports, codexbar: [], reservePct: 10, now: NOW,
    });
    assert.equal(matching.state, 'COOLDOWN', tier);
    assert.equal(matching.scope, 'model', tier);
    const other = evaluateRouteHealth({ provider: 'p', modelId: otherModel, free: false }, {
      ompReports: reports, codexbar: [], reservePct: 10, now: NOW,
    });
    assert.notEqual(other.state, 'COOLDOWN', tier);
  }
});

test('a hintless 429 receives a bounded route cooldown', () => {
  const result = cooldownFromRetry('429 Too Many Requests', undefined, NOW);
  assert.equal(result?.cooldownUntil, NOW + 5 * 60_000);
});

test('a recent real success promotes unknown health only for a bounded TTL', () => {
  const recent = health([], [], { lastSuccessAt: NOW - 60_000 });
  assert.equal(recent.state, 'AVAILABLE');
  assert.equal(recent.freshness, 'FRESH');
  const expired = health([], [], { lastSuccessAt: NOW - 16 * 60_000 });
  assert.equal(expired.state, 'AVAILABLE');
  assert.equal(expired.freshness, 'UNKNOWN');
});

test('a recent real success can revalidate stale telemetry', () => {
  const result = health([report('p#1', STALE, 0.9)], [], { lastSuccessAt: NOW - 60_000 });
  assert.equal(result.state, 'AVAILABLE');
  assert.equal(result.freshness, 'FRESH');
});

test('real success never overrides an active cooldown or newer negative evidence', () => {
  const cooldown = health([], [], { cooldownUntil: NOW + 60_000, lastSuccessAt: NOW - 1000 });
  assert.equal(cooldown.state, 'COOLDOWN');
  const reports = [
    report('p#1', STALE, 0.9),
    report('p#2', FRESH, 0, NOW + 60_000),
  ];
  const olderSuccess = health(reports, [], { lastSuccessAt: FRESH - 1000 });
  assert.equal(olderSuccess.state, 'AVAILABLE');
  assert.equal(olderSuccess.freshness, 'UNKNOWN');
  const newerSuccess = health(reports, [], { lastSuccessAt: NOW - 30_000 });
  assert.equal(newerSuccess.state, 'AVAILABLE');
  assert.equal(newerSuccess.freshness, 'FRESH');
});
