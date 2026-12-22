import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRoutes, selectForTier } from '../ranking.ts';

const NOW = 1_800_000_000_000;
const ACTIVE = NOW + 60 * 60_000;

function incidentRoutes(localState: Record<string, any>, reports?: any[]) {
  const models = [
    'claude-sonnet-5-5',
    'claude-sonnet-5',
    'claude-sonnet-4-6',
    'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929',
  ].map((id) => ({ provider: 'anthropic', id, selector: `anthropic/${id}`, cost: { input: 1, output: 1 } }));
  models.push({ provider: 'openai-codex', id: 'gpt-5.6-luna', selector: 'openai-codex/gpt-5.6-luna', cost: { input: 1, output: 1 } });
  return buildRoutes(models, {
    ompReports: reports ?? [
      { provider: 'anthropic', credentialKey: 'anthropic#1', fetchedAt: NOW, windows: [] },
      { provider: 'openai-codex', credentialKey: 'openai-codex#1', fetchedAt: NOW, windows: [] },
    ],
    codexbar: [],
    localState,
    history: {},
    intel: {},
    reservePct: 10,
    now: NOW,
  });
}

test('model eligibility folds release aliases without folding providers or economic variants', async () => {
  const { modelEligibilityKey } = await import('../model-identity.ts');
  const dated = modelEligibilityKey('anthropic', 'claude-sonnet-4-5-20250929');
  assert.equal(modelEligibilityKey('anthropic', 'claude-sonnet-4-5'), dated);
  assert.equal(modelEligibilityKey('anthropic', 'claude-sonnet-4.5'), dated);
  assert.notEqual(modelEligibilityKey('openrouter', 'anthropic/claude-sonnet-4-5-20250929'), dated);
  assert.notEqual(modelEligibilityKey('anthropic', 'claude-sonnet-4-5:free'), dated);
  assert.notEqual(modelEligibilityKey('anthropic', 'claude-sonnet-4-5-pro'), dated);
});

test('the sanitized incident cannot retry a retired model through its dated alias', () => {
  const routes = incidentRoutes({
    'anthropic/claude-sonnet-5-5': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
    'anthropic/claude-sonnet-5': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
    'anthropic/claude-sonnet-4-6': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
    'anthropic/claude-sonnet-4-5-20250929': { cooldownUntil: ACTIVE, reason: '404 model not found', scope: 'model' },
  });
  const selection = selectForTier(routes, ['sonnet-sub', 'best-available'], { allowDraining: false });
  assert.equal(selection?.route.key, 'openai-codex/gpt-5.6-luna');
  assert.equal(routes.find((route) => route.key === 'anthropic/claude-sonnet-4-5')?.health.state, 'COOLDOWN');
});

test('fresh Anthropic exhaustion fails over to a healthy Codex subscription', () => {
  const routes = incidentRoutes({}, [
    {
      provider: 'anthropic', credentialKey: 'anthropic#1', fetchedAt: NOW,
      windows: [{ id: 'weekly', shared: true, remainingFraction: 0, resetsAt: NOW + 60_000, status: 'exhausted' }],
    },
    {
      provider: 'openai-codex', credentialKey: 'openai-codex#1', fetchedAt: NOW,
      windows: [{ id: 'weekly', shared: true, remainingFraction: 0.94, resetsAt: NOW + 60_000, status: 'ok' }],
    },
  ]);
  const selection = selectForTier(routes, ['sonnet-sub', 'best-available'], { allowDraining: false });
  assert.equal(selection?.route.key, 'openai-codex/gpt-5.6-luna');
  assert.equal(selection?.route.subscriptionLike, true);
});

test('no selection is returned after every eligible route is exhausted', () => {
  const routes = incidentRoutes({
    'anthropic/claude-sonnet-5-5': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
    'anthropic/claude-sonnet-5': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
    'anthropic/claude-sonnet-4-6': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
    'anthropic/claude-sonnet-4-5': { cooldownUntil: ACTIVE, reason: '404', scope: 'model' },
    'anthropic/claude-sonnet-4-5-20250929': { cooldownUntil: ACTIVE, reason: '404', scope: 'model' },
    'openai-codex/gpt-5.6-luna': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
  });
  assert.equal(selectForTier(routes, ['sonnet-sub', 'best-available'], { allowDraining: false }), undefined);
});

test('a route-scoped quota cooldown does not propagate to an alias', () => {
  const routes = incidentRoutes({
    'anthropic/claude-sonnet-4-5-20250929': { cooldownUntil: ACTIVE, reason: '429', scope: 'route' },
  });
  assert.equal(routes.find((route) => route.key === 'anthropic/claude-sonnet-4-5')?.health.state, 'AVAILABLE');
});

test('an old but working model remains eligible without an age-based blacklist', () => {
  const routes = incidentRoutes({});
  const old = routes.find((route) => route.key === 'anthropic/claude-sonnet-4-5');
  assert.equal(old?.health.state, 'AVAILABLE');
  const selection = selectForTier([old!], ['sonnet-sub'], { allowDraining: false });
  assert.equal(selection?.route.key, 'anthropic/claude-sonnet-4-5');
});

test('a permanent model veto is scoped to the reporting provider', () => {
  const routes = incidentRoutes({
    'anthropic/claude-sonnet-4-5-20250929': { cooldownUntil: ACTIVE, reason: '404', scope: 'model' },
  });
  const otherProvider = buildRoutes([
    { provider: 'openrouter', id: 'anthropic/claude-sonnet-4-5', selector: 'openrouter/anthropic/claude-sonnet-4-5' },
  ], {
    ompReports: [], codexbar: [], localState: {
      'anthropic/claude-sonnet-4-5-20250929': { cooldownUntil: ACTIVE, reason: '404', scope: 'model' },
    }, history: {}, intel: {}, reservePct: 10, now: NOW,
  });
  assert.equal(otherProvider[0]?.health.state, 'AVAILABLE');
  assert.equal(routes.find((route) => route.key === 'anthropic/claude-sonnet-4-5')?.health.state, 'COOLDOWN');
});
