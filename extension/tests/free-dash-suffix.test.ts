import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, classifyModelId, isFreeSelector } from '../policy.ts';
import { buildRoutes, modelFamily, selectForTier } from '../ranking.ts';

// Some providers name their free models with a trailing `-free` instead of the
// OpenRouter `:free` suffix (e.g. `opencode-go/muse-ember-1.1-free`). A `-free`
// suffix must classify the route as free so it enters the free tail classes and
// the `pmr/free` tier, instead of the paid `best-available` branch.
const LIVE_NOW = Date.parse('2026-09-19T00:00:00.000Z');
const DASH_FREE = {
  provider: 'opencode-go',
  id: 'muse-ember-1.1-free',
  selector: 'opencode-go/muse-ember-1.1-free',
  cost: {},
};

function dashFreeRoutes() {
  return buildRoutes([DASH_FREE], {
    ompReports: [], codexbar: [], localState: {}, history: {}, intel: {},
    reservePct: 10, now: LIVE_NOW,
  });
}

test('classifyModelId recognises a trailing -free suffix as free', () => {
  assert.ok(classifyModelId('opencode-go/muse-ember-1.1-free').includes('free'));
  assert.ok(classifyModelId('kilo/meituan/longcat-2.0-free').includes('free'));
});

test('classifyModelId does not treat a paid model or a mere -free substring as free', () => {
  assert.equal(classifyModelId('opencode-go/muse-ember-1.1').includes('free'), false);
  assert.equal(classifyModelId('opencode-go/muse-ember-1.1-freestyle').includes('free'), false);
});

test('isFreeSelector is bounded: freestyle/freebie names are not free', () => {
  for (const id of [
    'vendor/freestyle-model',
    'vendor/auto-freestyle',
    'vendor/freebie-model',
    'acme/model-freebie',
    'vendor/freedom-model',
  ]) {
    assert.equal(isFreeSelector(id), false, `${id} must not be a free selector`);
    assert.equal(classifyModelId(id).includes('free'), false, `${id} must not classify free`);
  }
});

test('isFreeSelector keeps the documented free forms', () => {
  for (const id of [
    'openrouter/nvidia/nemotron-3-ultra:free',
    'opencode-go/muse-ember-1.1-free',
    'kilo/kilo-auto/free',
    'openrouter/openrouter/free',
    'acme/auto-free',
  ]) {
    assert.equal(isFreeSelector(id), true, `${id} must be a free selector`);
  }
});

test('a freestyle-named paid route is not free and pmr/free never selects it', () => {
  const routes = buildRoutes(
    [{ provider: 'vendor', id: 'freestyle-model', selector: 'vendor/freestyle-model', cost: { input: 1, output: 4 } }],
    { ompReports: [], codexbar: [], localState: {}, history: {}, intel: {}, reservePct: 10, now: LIVE_NOW },
  );
  assert.equal(routes[0]?.free, false);
  assert.equal(routes[0]?.classes.includes('best-free'), false);
  const pick = selectForTier(routes, DEFAULT_POLICY.tiers.free.classes, { allowDraining: true, preference: 'value' });
  assert.equal(pick, undefined, 'pmr/free must not select a paid freestyle-named route');
});

test('a -free route inherits the base model intel and family (same model, dash spelling)', () => {
  const routes = buildRoutes(
    [{ provider: 'acme', id: 'agent-max-free', selector: 'acme/agent-max-free', cost: {} }],
    {
      ompReports: [], codexbar: [], localState: {}, history: {},
      intel: { 'acme/agent-max': { coding: 0.9, agentic: 0.8, intelligence: 0.7 } },
      reservePct: 10, now: LIVE_NOW,
    },
  );
  assert.equal(routes[0]?.free, true);
  assert.equal(routes[0]?.agenticScore, 0.8, '-free route must score the base slug agentic intel, not the neutral prior');
  assert.ok(routes[0]?.benchmarkPower !== undefined, '-free route must be measured by base slug intel');
  assert.equal(modelFamily('acme/agent-max-free'), modelFamily('acme/agent-max'));
  assert.equal(modelFamily('acme/agent-max:free'), modelFamily('acme/agent-max'));
});

test('buildRoutes marks a -free route free and puts it in the free tail classes', () => {
  const routes = dashFreeRoutes();
  assert.equal(routes.length, 1);
  const route = routes[0]!;
  assert.equal(route.free, true);
  assert.ok(route.classes.includes('best-free'));
  assert.ok(route.classes.includes('healthy-free'));
  assert.ok(route.classes.includes('healthy-free-fast'));
  assert.equal(route.classes.includes('best-available'), false);
});

test('pmr/free tier selects a -free route', () => {
  const routes = dashFreeRoutes();
  const pick = selectForTier(routes, DEFAULT_POLICY.tiers.free.classes, {
    allowDraining: true,
    preference: 'value',
  });
  assert.ok(pick, 'a -free route must be selectable in the free tier');
  assert.equal(pick!.route.key, 'opencode-go/muse-ember-1.1-free');
  assert.equal(pick!.route.free, true);
});

test('a -free:batch variant is still never a live candidate (I10)', () => {
  const routes = buildRoutes(
    [{ ...DASH_FREE, id: 'muse-ember-1.1-free:batch', selector: 'opencode-go/muse-ember-1.1-free:batch' }],
    {
      ompReports: [], codexbar: [], localState: {}, history: {}, intel: {},
      reservePct: 10, now: LIVE_NOW,
    },
  );
  assert.deepEqual(routes, []);
});
