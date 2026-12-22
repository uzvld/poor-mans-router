import test from 'node:test';
import assert from 'node:assert/strict';
import { rankFailoverRoutes } from '../failover.ts';

function route(key: string, classes: string[], qualityScore = 0.5): any {
  const separator = key.indexOf('/');
  return {
    key,
    provider: key.slice(0, separator),
    modelId: key.slice(separator + 1),
    selector: key,
    classes,
    free: key.includes(':free'),
    subscriptionLike: classes.some((name) => name.endsWith('-sub')),
    price: { input: 1, output: 1 },
    health: { state: 'AVAILABLE', freshness: 'FRESH' },
    qualityScore,
    agenticScore: qualityScore,
    reliabilityScore: 0.5,
  };
}

test('failover candidates preserve absolute class order and in-class ranking', () => {
  const routes = [
    route('x/luna-old', ['luna-sub'], 0.4),
    route('y/chinese-best', ['chinese-flash-payg'], 1),
    route('x/luna-new', ['luna-sub'], 0.8),
    route('y/chinese-next', ['chinese-flash-payg'], 0.9),
  ];
  const ranked = rankFailoverRoutes(routes, ['luna-sub', 'chinese-flash-payg'], {}, 'x/failed');
  assert.deepEqual(ranked.candidates.map((candidate) => candidate.key), [
    'x/luna-new',
    'x/luna-old',
    'y/chinese-best',
    'y/chinese-next',
  ]);
  assert.equal(ranked.selection?.route.key, 'x/luna-new');
});

test('failover vetoes release aliases but keeps economic variants distinct', () => {
  const routes = [
    route('anthropic/claude-sonnet-4-5', ['sonnet-sub']),
    route('anthropic/claude-sonnet-4-5-20250929', ['sonnet-sub']),
    route('anthropic/claude-sonnet-4.5', ['sonnet-sub']),
    route('anthropic/claude-sonnet-4-5:free', ['best-free']),
    route('openai-codex/gpt-5.6-luna', ['luna-sub']),
  ];
  const ranked = rankFailoverRoutes(routes, ['sonnet-sub', 'best-free', 'luna-sub', 'best-available'], {}, 'anthropic/claude-sonnet-4-5');
  assert.deepEqual(ranked.candidates.map((candidate) => candidate.key), [
    'anthropic/claude-sonnet-4-5:free',
    'openai-codex/gpt-5.6-luna',
  ]);
});

test('failover keeps the same model on an independent provider eligible', () => {
  const routes = [
    route('anthropic/claude-sonnet-4-5', ['sonnet-sub']),
    route('openrouter/anthropic/claude-sonnet-4-5', ['best-available']),
    route('openai-codex/gpt-5.6-luna', ['luna-sub']),
  ];
  const ranked = rankFailoverRoutes(routes, ['sonnet-sub', 'luna-sub', 'best-available'], {}, 'anthropic/claude-sonnet-4-5');
  assert.deepEqual(ranked.candidates.map((candidate) => candidate.key), [
    'openai-codex/gpt-5.6-luna',
    'openrouter/anthropic/claude-sonnet-4-5',
  ]);
});

test('failover returns an authoritative empty result when no route is eligible', () => {
  const ranked = rankFailoverRoutes([], ['best-available'], {}, 'anthropic/claude-sonnet-4-5');
  assert.deepEqual(ranked.candidates, []);
  assert.equal(ranked.selection, undefined);
});
