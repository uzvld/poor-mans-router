import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, classifyModelId } from '../policy.ts';
import { buildRoutes, selectForTier } from '../ranking.ts';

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
