import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRoutes, selectForTier } from '../ranking.ts';
import { DEFAULT_WEIGHTS } from '../policy.ts';
import type { FacetWeights } from '../bench-types.ts';
import type { IntelMap } from '../openrouter-intel.ts';

// Owner intent (2026-12-10): the smartest models, at the best price per completed task.
// Class order still decides economics first (I1); inside a class the tier weights decide
// what "smart" means. Raising agentic + general above coding alone means a model that
// finishes multi-step work and reasons well beats a coding-benchmark leader, even when
// the leader is the cheaper route per token: fewer turns per task is the price that
// matters. Price still finishes the job after quality (see the equal-quality test).
const NOW = Date.parse('2026-09-19T00:00:00.000Z');

function pairRoutes(
  intel: Record<string, IntelMap[string]>,
  prices: Record<string, { input: number; output: number }>,
  weights: FacetWeights,
) {
  const models = Object.keys(intel).map((key) => {
    const [provider, ...rest] = key.split('/');
    const id = rest.join('/');
    return { provider, id, selector: key, cost: prices[key] ?? {} };
  });
  return buildRoutes(models, {
    ompReports: [], codexbar: [], localState: {}, history: {}, intel, reservePct: 10, now: NOW, weights,
  });
}

test('shipped weights: frontier and balanced lead on agentic/general, smart and free keep balanced weights, small unchanged', () => {
  assert.deepEqual(DEFAULT_WEIGHTS.frontier, { coding: 0.30, agentic: 0.45, general: 0.25 });
  assert.deepEqual(DEFAULT_WEIGHTS.balanced, { coding: 0.30, agentic: 0.40, general: 0.30 });
  assert.deepEqual(DEFAULT_WEIGHTS.smart, DEFAULT_WEIGHTS.balanced, 'smart keeps the balanced weights');
  assert.deepEqual(DEFAULT_WEIGHTS.free, DEFAULT_WEIGHTS.balanced, 'free keeps the balanced weights; its own value preference leads on agentic raw score');
  assert.deepEqual(DEFAULT_WEIGHTS.small, { coding: 0.40, agentic: 0.20, general: 0.40 }, 'small is the speed tier: its preference decides, weights only break ties');
  for (const tier of ['frontier', 'smart', 'balanced', 'small', 'free'] as const) {
    const w = DEFAULT_WEIGHTS[tier];
    assert.ok(Math.abs(w.coding + w.agentic + w.general - 1) < 1e-9, `${tier} weights sum to 1`);
  }
});

test('balanced in-class: the agentic/general leader beats a cheaper coding-only leader', () => {
  // Coder: coding 0.98 vs 0.63. Agent: agentic 0.80 vs 0.55, general 0.75 vs 0.50, at 3x token price.
  // Under the old balanced weights (coding 0.45) the coder's power was higher; agentic/general
  // at 0.40/0.30 must put the agent first: completing the task beats cheap tokens.
  const routes = pairRoutes(
    {
      'acme/coder-max': { coding: 0.98, agentic: 0.55, general: 0.50 },
      'acme/agent-max': { coding: 0.63, agentic: 0.80, general: 0.75 },
    },
    { 'acme/coder-max': { input: 1, output: 4 }, 'acme/agent-max': { input: 3, output: 12 } },
    DEFAULT_WEIGHTS.balanced,
  );
  const sel = selectForTier(routes, ['best-available'], { allowDraining: true, preference: 'quality' });
  assert.equal(sel?.route.key, 'acme/agent-max');
});

test('frontier in-class: the stronger general intelligence beats a coding-only leader', () => {
  // Coder: coding 0.98 vs 0.68, agentic roughly tied. Thinker: general 0.75 vs 0.35.
  // Frontier general weight 0.15 let the coder win; 0.25 must not.
  const routes = pairRoutes(
    {
      'acme/coder-max': { coding: 0.98, agentic: 0.60, general: 0.35 },
      'acme/thinker-max': { coding: 0.68, agentic: 0.68, general: 0.75 },
    },
    { 'acme/coder-max': { input: 1, output: 4 }, 'acme/thinker-max': { input: 3, output: 12 } },
    DEFAULT_WEIGHTS.frontier,
  );
  const sel = selectForTier(routes, ['best-available'], { allowDraining: true, preference: 'quality' });
  assert.equal(sel?.route.key, 'acme/thinker-max');
});

test('free tier stays agentic-first under the shipped free weights', () => {
  const models = [
    { provider: 'openrouter', id: 'vendor-a/popular-model:free', selector: 'openrouter/vendor-a/popular-model:free', cost: {} },
    { provider: 'openrouter', id: 'vendor-b/agentic-model:free', selector: 'openrouter/vendor-b/agentic-model:free', cost: {} },
  ];
  const routes = buildRoutes(models, {
    ompReports: [], codexbar: [], localState: {}, history: {},
    intel: {
      'vendor-a/popular-model': { coding: 0.9, agentic: 0.2, general: 0.9, popularity: 0.9 },
      'vendor-b/agentic-model': { coding: 0.3, agentic: 0.95, general: 0.3, popularity: 0.1 },
    },
    reservePct: 10, now: NOW, weights: DEFAULT_WEIGHTS.free,
  });
  const sel = selectForTier(routes, ['best-free'], { allowDraining: true, preference: 'value' });
  assert.equal(sel?.route.key, 'openrouter/vendor-b/agentic-model:free');
});

test('inside a class, price finishes after quality: equal measured quality picks the cheaper PAYG route', () => {
  const routes = pairRoutes(
    {
      'acme/dear-one': { coding: 0.7, agentic: 0.7, general: 0.7 },
      'acme/cheap-one': { coding: 0.7, agentic: 0.7, general: 0.7 },
    },
    { 'acme/dear-one': { input: 3, output: 12 }, 'acme/cheap-one': { input: 1, output: 4 } },
    DEFAULT_WEIGHTS.balanced,
  );
  const sel = selectForTier(routes, ['best-available'], { allowDraining: true, preference: 'quality' });
  assert.equal(sel?.route.key, 'acme/cheap-one');
});
