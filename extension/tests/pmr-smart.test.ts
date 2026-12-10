import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIRTUAL_MODELS,
  virtualModeForModelKey,
  resolveModeTransition,
  registerVirtualRouterProvider,
} from '../virtual-model.ts';
import { DEFAULT_POLICY, DEFAULT_WEIGHTS, normalizePolicy } from '../policy.ts';
import { computeLadders } from '../rungs.ts';
import { buildRoutes, selectForTier, type OmpModelLike } from '../ranking.ts';
import { allowDrainingForTier } from '../runtime.ts';
import type { OmpCredentialUsage } from '../telemetry.ts';
import type { NormalizedRoute } from '../types.ts';

// `pmr/smart` sits between `pmr/frontier` and `pmr/balanced`: frontier's lower
// subscription rungs (opus-ish, strong flash) and balanced's subscription rungs
// (sonnet, luna) come first — subscription capacity always beats a PAYG strong
// route (owner decision 2026-12-10) — then the PAYG strong rungs (strong-chinese,
// mistral-strong), then the balanced tail (best-available, healthy-free). It is
// additive: no existing tier's classes, weights or ladder order change (I1), and
// selector obeys the same managed-mode rules as every other pmr/* (N1-N4, N7).
// Weights: smart keeps balanced's facet weights. Smart is strong-classed but
// it is not a second apex tier — its tail is balanced's tail, so the balanced
// blend (agentic/general over coding, but less extreme than frontier's) fits it.

const SMART_CLASSES = ['opus-ish-sub', 'strong-flash-sub', 'sonnet-sub', 'luna-sub', 'strong-chinese', 'mistral-strong', 'best-available', 'healthy-free'];

test('pmr/smart registers as the second virtual selector, between frontier and balanced', () => {
  assert.deepEqual(VIRTUAL_MODELS.map((m) => m.id), ['frontier', 'smart', 'balanced', 'small', 'free']);
  assert.equal(VIRTUAL_MODELS.find((m) => m.id === 'smart')?.name, 'PMR: Smart');
  assert.equal(virtualModeForModelKey('pmr/smart'), 'smart');

  const calls: Array<{ name: string; config: Record<string, unknown> }> = [];
  registerVirtualRouterProvider({
    registerProvider(name: string, config: Record<string, unknown>) { calls.push({ name, config }); },
  });
  const models = calls[0].config.models as Array<{ id: string; name: string }>;
  assert.deepEqual(models.map((m) => m.id), ['frontier', 'smart', 'balanced', 'small', 'free']);
  assert.deepEqual(models.map((m) => m.name), ['PMR: Frontier', 'PMR: Smart', 'PMR: Balanced', 'PMR: Small', 'PMR: Free']);
});

test('pmr/smart enters managed mode from manual, stays managed after our own switch, and a manual pick leaves (N1, N3, N4)', () => {
  assert.equal(resolveModeTransition('manual', 'pmr/smart', undefined), 'smart');
  assert.equal(resolveModeTransition('balanced', 'pmr/smart', 'kilo/m1'), 'smart');
  assert.equal(resolveModeTransition('smart', 'pmr/smart', undefined), 'smart');
  // Our own switch: current == lastRouterSelected keeps the smart mode alive.
  assert.equal(resolveModeTransition('smart', 'openai-codex/gpt-6-sol', 'openai-codex/gpt-6-sol'), 'smart');
  // A concrete model we did not pick is an explicit opt-out.
  assert.equal(resolveModeTransition('smart', 'anthropic/claude-sonnet-5', 'kilo/m1'), 'manual');
  assert.equal(resolveModeTransition('smart', 'anthropic/claude-sonnet-5', undefined), 'manual');
  // Manual never re-activates except through a pmr/* selection.
  assert.equal(resolveModeTransition('manual', 'openai-codex/gpt-6-sol', 'openai-codex/gpt-6-sol'), 'manual');
});

test('smart policy: subscription rungs first, then PAYG strong, balanced facet weights, normalizable overrides', () => {
  assert.deepEqual(DEFAULT_POLICY.tiers.smart.classes, SMART_CLASSES);
  assert.deepEqual(normalizePolicy({}).tiers.smart.classes, SMART_CLASSES);
  assert.deepEqual(DEFAULT_WEIGHTS.smart, DEFAULT_WEIGHTS.balanced, 'smart keeps the balanced weights');
  assert.deepEqual(normalizePolicy({}).weights?.smart, DEFAULT_WEIGHTS.balanced);

  const overridden = normalizePolicy({
    tiers: { smart: { classes: ['x'] } },
    weights: { smart: { coding: 1, agentic: 0, general: 0 } },
  });
  assert.deepEqual(overridden.tiers.smart.classes, ['x']);
  assert.deepEqual(overridden.weights?.smart, { coding: 1, agentic: 0, general: 0 });

  const damaged = normalizePolicy({ weights: { smart: { coding: -1, agentic: 0, general: 0 } } });
  assert.deepEqual(damaged.weights?.smart, DEFAULT_WEIGHTS.balanced, 'a damaged smart weight set falls back to the shipped smart weights');
});

test('smart allows draining like balanced; frontier alone is denied degraded work', () => {
  assert.equal(allowDrainingForTier('frontier'), false);
  assert.equal(allowDrainingForTier('smart'), true);
  assert.equal(allowDrainingForTier('balanced'), true);
});

const NOW = Date.parse('2026-09-19T00:00:00.000Z');

function ompReport(provider: string, remainingFraction = 0.8): OmpCredentialUsage {
  return {
    provider,
    credentialKey: `${provider}#1`,
    fetchedAt: NOW,
    windows: [{
      id: '7d',
      shared: true,
      remainingFraction,
      resetsAt: NOW + 3_600_000,
      status: 'ok',
    }],
  };
}

// One healthy AVAILABLE route per smart rung, built through the real
// buildRoutes()/decorateClasses() pipeline so class membership is earned,
// not hand-stamped: sol subscription -> opus-ish-sub; subscription flash ->
// strong-flash-sub; Sonnet subscription -> sonnet-sub; Luna subscription ->
// luna-sub; PAYG DeepSeek V4 Pro -> strong-chinese; PAYG Mistral Large ->
// mistral-strong; PAYG Sonnet -> best-available only; free flash -> healthy-free.
const SMART_MODELS: OmpModelLike[] = [
  { provider: 'openai-codex', id: 'gpt-6-sol', selector: 'openai-codex/gpt-6-sol', cost: { input: 5, output: 25 } },
  { provider: 'openai-codex', id: 'gpt-6-luna', selector: 'openai-codex/gpt-6-luna', cost: { input: 1, output: 6 } },
  { provider: 'opencode-go', id: 'deepseek-v4.1-flash', selector: 'opencode-go/deepseek-v4.1-flash', cost: { input: 0.2, output: 0.8 } },
  { provider: 'anthropic', id: 'claude-sonnet-5', selector: 'anthropic/claude-sonnet-5', cost: { input: 3, output: 15 } },
  { provider: 'openrouter', id: 'deepseek/deepseek-v4-pro', selector: 'openrouter/deepseek/deepseek-v4-pro', cost: { input: 0.4, output: 1.6 } },
  { provider: 'openrouter', id: 'mistralai/mistral-large-2512', selector: 'openrouter/mistralai/mistral-large-2512', cost: { input: 2, output: 6 } },
  { provider: 'openrouter', id: 'claude-sonnet-5', selector: 'openrouter/claude-sonnet-5', cost: { input: 3, output: 15 } },
  { provider: 'kilo', id: 'deepseek/deepseek-v4-flash-0731:free', selector: 'kilo/deepseek/deepseek-v4-flash-0731:free', cost: {} },
];

function smartRoutes(): NormalizedRoute[] {
  return buildRoutes(SMART_MODELS, {
    ompReports: [ompReport('openai-codex'), ompReport('opencode-go'), ompReport('anthropic')],
    codexbar: [], localState: {}, history: {}, intel: {}, reservePct: 10, now: NOW,
    weights: DEFAULT_WEIGHTS.smart,
  });
}

test('smart: an available subscription beats an available PAYG strong route (owner decision 2026-12-10)', () => {
  const paygStrong: OmpModelLike[] = [
    { provider: 'openrouter', id: 'deepseek/deepseek-v4-pro', selector: 'openrouter/deepseek/deepseek-v4-pro', cost: { input: 0.4, output: 1.6 } },
    { provider: 'openrouter', id: 'mistralai/mistral-large-2512', selector: 'openrouter/mistralai/mistral-large-2512', cost: { input: 2, output: 6 } },
  ];
  const options = { allowDraining: allowDrainingForTier('smart'), preference: 'quality' as const };

  const sonnetRoutes = buildRoutes(
    [{ provider: 'anthropic', id: 'claude-sonnet-5', selector: 'anthropic/claude-sonnet-5', cost: { input: 3, output: 15 } }, ...paygStrong],
    { ompReports: [ompReport('anthropic')], codexbar: [], localState: {}, history: {}, intel: {}, reservePct: 10, now: NOW, weights: DEFAULT_WEIGHTS.smart },
  );
  const sonnet = selectForTier(sonnetRoutes, DEFAULT_POLICY.tiers.smart.classes, options);
  assert.equal(sonnet?.route.key, 'anthropic/claude-sonnet-5', 'sonnet-sub must win over PAYG strong-chinese/mistral-strong in smart');
  assert.equal(sonnet?.className, 'sonnet-sub');

  const lunaRoutes = buildRoutes(
    [{ provider: 'openai-codex', id: 'gpt-6-luna', selector: 'openai-codex/gpt-6-luna', cost: { input: 1, output: 6 } }, ...paygStrong],
    { ompReports: [ompReport('openai-codex')], codexbar: [], localState: {}, history: {}, intel: {}, reservePct: 10, now: NOW, weights: DEFAULT_WEIGHTS.smart },
  );
  const luna = selectForTier(lunaRoutes, DEFAULT_POLICY.tiers.smart.classes, options);
  assert.equal(luna?.route.key, 'openai-codex/gpt-6-luna', 'luna-sub must win over PAYG strong-chinese/mistral-strong in smart');
  assert.equal(luna?.className, 'luna-sub');
});

test('smart ladder: each rung wins over every lower rung while it has an AVAILABLE route (I1)', () => {
  const routes = smartRoutes();
  for (const route of routes) {
    assert.equal(route.health.state, 'AVAILABLE', `${route.key} must be AVAILABLE for this ladder test`);
  }
  const expected: Array<{ key: string; className: string }> = [
    { key: 'openai-codex/gpt-6-sol', className: 'opus-ish-sub' },
    { key: 'opencode-go/deepseek-v4.1-flash', className: 'strong-flash-sub' },
    { key: 'anthropic/claude-sonnet-5', className: 'sonnet-sub' },
    { key: 'openai-codex/gpt-6-luna', className: 'luna-sub' },
    { key: 'openrouter/deepseek/deepseek-v4-pro', className: 'strong-chinese' },
    { key: 'openrouter/mistralai/mistral-large-2512', className: 'mistral-strong' },
    { key: 'openrouter/claude-sonnet-5', className: 'best-available' },
    { key: 'kilo/deepseek/deepseek-v4-flash-0731:free', className: 'healthy-free' },
  ];
  let remaining = routes;
  for (const want of expected) {
    const sel = selectForTier(remaining, DEFAULT_POLICY.tiers.smart.classes, {
      allowDraining: allowDrainingForTier('smart'),
      preference: 'quality',
    });
    assert.ok(sel, `smart must select ${want.key} at rung ${want.className}`);
    assert.equal(sel!.route.key, want.key);
    assert.equal(sel!.className, want.className);
    remaining = remaining.filter((r) => r.key !== want.key);
  }
  assert.equal(
    selectForTier(remaining, DEFAULT_POLICY.tiers.smart.classes, { allowDraining: true, preference: 'quality' }),
    undefined,
    'with every smart route gone there is no selection',
  );
});

test('computeLadders builds the smart ladder and keeps every old tier ladder shipped without intel', () => {
  const ladders = computeLadders(DEFAULT_POLICY, smartRoutes());
  assert.deepEqual(ladders.smart.order, SMART_CLASSES);
  assert.deepEqual(ladders.frontier.order, DEFAULT_POLICY.tiers.frontier.classes);
  assert.deepEqual(ladders.balanced.order, DEFAULT_POLICY.tiers.balanced.classes);
  assert.deepEqual(ladders.small.order, DEFAULT_POLICY.tiers.small.classes);
  assert.deepEqual(ladders.free.order, DEFAULT_POLICY.tiers.free.classes);
});
