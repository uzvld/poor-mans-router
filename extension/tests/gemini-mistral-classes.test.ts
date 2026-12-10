import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRoutes, selectForTier, type OmpModelLike } from '../ranking.ts';
import { DEFAULT_POLICY, classifyModelId, decorateClasses } from '../policy.ts';
import type { OmpCredentialUsage } from '../telemetry.ts';

// Owner request 2026-12-10: strong Google and Mistral models were landing only in
// `best-available`, although their AA intelligence is comparable to opus/astra.
// - Pro-class `gemini` text selectors carry the existing `opus-ish` tag, so a
//   subscription route decorates to `opus-ish-sub` (frontier/smart rung).
//   The PAYG limb is the documented boundary of unclassified-model-names: a
//   per-token seller is still `best-available` only, never `opus-ish-sub`.
//   Owner boundary (2026-12-10): pro-class only — flash, image, nano-banana,
//   embedding, tts and live variants never carry `opus-ish`.
// - Mistral strong tokens (large/medium/devstral/magistral) carry the new
//   `mistral-strong` class, inserted after `strong-chinese` in frontier and
//   smart. Small/ministral/flash variants never carry it.
// - Free variants keep the free tails: `decorateClasses` free branch deletes
//   the strong class just as it deletes `strong-chinese`.

const NOW = Date.parse('2026-09-19T00:00:00.000Z');
const FRONTIER_OPTIONS = { allowDraining: false, preference: 'quality' } as const;

function ompReport(provider: string, remainingFraction: number): OmpCredentialUsage {
  return {
    provider,
    credentialKey: `${provider}#1`,
    fetchedAt: NOW,
    windows: [{ id: '7d', shared: true, remainingFraction, resetsAt: NOW + 3_600_000, status: 'ok' }],
  };
}

function routesFor(models: OmpModelLike[], ompReports: OmpCredentialUsage[] = []) {
  return buildRoutes(models, {
    ompReports, codexbar: [], localState: {}, history: {}, intel: {}, reservePct: 10, now: NOW,
  });
}

test('gemini pro-class non-flash selectors carry opus-ish and decorate to opus-ish-sub on subscription', () => {
  for (const id of [
    'google/gemini-3.1-pro-preview',
    'openrouter/google/gemini-2.5-pro',
    'kilo/~google/gemini-pro-latest',
  ]) {
    assert.ok(classifyModelId(id).includes('opus-ish'), `${id} must carry the opus-ish token`);
    const classes = decorateClasses(classifyModelId(id), { free: false, subscriptionLike: true });
    assert.ok(classes.includes('opus-ish-sub'), `${id} must reach opus-ish-sub on a subscription route`);
  }
});

test('gemini image, nano-banana, embedding, tts, live and non-pro selectors never carry opus-ish', () => {
  for (const id of [
    'google/gemini-3-pro-image',
    'google/gemini-3-pro-image-preview',
    'google/gemini-nano-banana-2.1',
    'google/gemini-embedding-2-preview',
    'google/gemini-2.5-pro-tts',
    'google/gemini-live-2.5-pro',
    'google/gemini-4-argon',
    'opencode-go/gemini-4-argon-contributor',
  ]) {
    assert.equal(classifyModelId(id).includes('opus-ish'), false, `${id} must not carry opus-ish`);
    const classes = decorateClasses(classifyModelId(id), { free: false, subscriptionLike: true });
    assert.equal(classes.includes('opus-ish-sub'), false, `${id} must not reach opus-ish-sub on subscription`);
  }
});

test('gemini flash selectors never carry opus-ish and keep the flash classes', () => {
  for (const id of ['google/gemini-2.5-flash', 'google/gemini-3.1-flash-lite', 'kilo/google/gemini-3.5-flash']) {
    assert.equal(classifyModelId(id).includes('opus-ish'), false, `${id} must not be opus-ish`);
    const payg = decorateClasses(classifyModelId(id), { free: false, subscriptionLike: false });
    assert.ok(payg.includes('cheap-flash'), `${id} must stay cheap-flash on PAYG`);
    assert.equal(payg.includes('opus-ish-sub'), false, `${id} must not reach opus-ish-sub`);
    const sub = decorateClasses(classifyModelId(id), { free: false, subscriptionLike: true });
    assert.equal(sub.includes('opus-ish-sub'), false, `${id} must not reach opus-ish-sub on subscription either`);
  }
});

test('mistral strong tokens carry mistral-strong on PAYG and subscription routes', () => {
  for (const id of [
    'mistralai/mistral-large-2512',
    'mistralai/mistral-medium-3.1',
    'kilo/mistralai/devstral-2512',
    'mistralai/devstral-medium',
    'mistralai/magistral-medium',
  ]) {
    assert.ok(classifyModelId(id).includes('mistral-strong'), `${id} must carry mistral-strong`);
    for (const subscriptionLike of [false, true]) {
      const classes = decorateClasses(classifyModelId(id), { free: false, subscriptionLike });
      assert.ok(classes.includes('mistral-strong'), `${id} must keep mistral-strong (subscriptionLike=${subscriptionLike})`);
      assert.ok(classes.includes('best-available'), `${id} keeps the generic paid class too`);
    }
  }
});

test('mistral small, ministral and other weak tokens never carry mistral-strong', () => {
  for (const id of [
    'mistralai/mistral-small-3.1-24b-instruct',
    'mistralai/ministral-8b-2512',
    'mistralai/ministral-14b-2512',
    'mistralai/devstral-small',
    'mistralai/mistral-7b-instruct-v0.3',
    'mistralai/mistral-nemo',
  ]) {
    assert.equal(classifyModelId(id).includes('mistral-strong'), false, `${id} must not be mistral-strong`);
  }
});

test('mistral flash variants keep cheap-flash and never carry mistral-strong', () => {
  const id = 'mistralai/mistral-large-flash';
  assert.equal(classifyModelId(id).includes('mistral-strong'), false, `${id} must not be mistral-strong`);
  const payg = decorateClasses(classifyModelId(id), { free: false, subscriptionLike: false });
  assert.ok(payg.includes('cheap-flash'), `${id} must stay cheap-flash on PAYG`);
});

test('free gemini and mistral routes enter the free tail, not the strong classes', () => {
  const mistral = decorateClasses(classifyModelId('openrouter/mistralai/mistral-large-2512:free'), {
    free: true, subscriptionLike: false,
  });
  assert.ok(mistral.includes('best-free'), 'free mistral-large must be best-free');
  assert.equal(mistral.includes('mistral-strong'), false, 'free mistral-large must not keep mistral-strong');
  assert.equal(mistral.includes('best-available'), false, 'free mistral-large must not be best-available');

  const gemini = decorateClasses(classifyModelId('openrouter/google/gemini-2.5-pro:free'), {
    free: true, subscriptionLike: false,
  });
  assert.ok(gemini.includes('best-free'), 'free gemini-pro must be best-free');
  assert.equal(gemini.includes('opus-ish-sub'), false, 'free gemini-pro must not be opus-ish-sub');
});

test('mistral-strong sits after strong-chinese in frontier and smart, before their tails', () => {
  const frontier = DEFAULT_POLICY.tiers.frontier.classes;
  assert.equal(frontier.indexOf('mistral-strong'), frontier.indexOf('strong-chinese') + 1);
  assert.ok(frontier.indexOf('mistral-strong') < frontier.indexOf('best-free'), 'frontier mistral-strong must precede best-free');

  const smart = DEFAULT_POLICY.tiers.smart.classes;
  assert.equal(smart.indexOf('mistral-strong'), smart.indexOf('strong-chinese') + 1);
  assert.ok(smart.indexOf('mistral-strong') < smart.indexOf('best-available'), 'smart mistral-strong must precede best-available');
});

test('the shipped policy.yml tier ladders match the defaults', () => {
  const text = readFileSync(new URL('../policy.yml', import.meta.url), 'utf8');
  const classesOf = (tier: string): string[] => {
    const out: string[] = [];
    let inTier = false;
    for (const line of text.split('\n')) {
      const tierMatch = line.match(/^  (\w+):$/);
      if (tierMatch) {
        inTier = tierMatch[1] === tier;
        continue;
      }
      if (!inTier) continue;
      const item = line.match(/^\s+-\s+(\S+)\s*$/);
      if (item) out.push(item[1]);
      else if (/^\S/.test(line)) break;
    }
    return out;
  };
  for (const tier of ['frontier', 'smart', 'balanced', 'small'] as const) {
    assert.deepEqual(classesOf(tier), DEFAULT_POLICY.tiers[tier].classes, `${tier} ladder in policy.yml must match the defaults`);
  }
});

test('frontier reaches a PAYG mistral-large at the mistral-strong rung', () => {
  const routes = routesFor([
    { provider: 'openrouter', id: 'mistralai/mistral-large-2512', selector: 'openrouter/mistralai/mistral-large-2512', cost: { input: 2, output: 6 } },
  ]);
  const route = routes.find((r) => r.key === 'openrouter/mistralai/mistral-large-2512')!;
  assert.equal(route.health.state, 'AVAILABLE');
  assert.equal(route.subscriptionLike, false);
  const sel = selectForTier(routes, DEFAULT_POLICY.tiers.frontier.classes, FRONTIER_OPTIONS);
  assert.equal(sel?.route.key, 'openrouter/mistralai/mistral-large-2512');
  assert.equal(sel?.className, 'mistral-strong');
});

test('frontier reaches a subscription gemini-pro at opus-ish-sub ahead of a paid strong-chinese route', () => {
  const models: OmpModelLike[] = [
    { provider: 'google', id: 'gemini-3.1-pro-preview', selector: 'google/gemini-3.1-pro-preview', cost: { input: 2, output: 12 } },
    { provider: 'kilo', id: 'qwen/qwen-max', selector: 'kilo/qwen/qwen-max', cost: { input: 1.2, output: 6 } },
  ];
  const routes = routesFor(models, [ompReport('google', 0.8)]);
  const gemini = routes.find((r) => r.key === 'google/gemini-3.1-pro-preview')!;
  assert.equal(gemini.health.state, 'AVAILABLE');
  assert.equal(gemini.subscriptionLike, true);
  const sel = selectForTier(routes, DEFAULT_POLICY.tiers.frontier.classes, FRONTIER_OPTIONS);
  assert.equal(sel?.route.key, 'google/gemini-3.1-pro-preview');
  assert.equal(sel?.className, 'opus-ish-sub');
});

test('mistral-strong loses to strong-chinese and beats best-free in frontier (I1)', () => {
  const mistral: OmpModelLike = {
    provider: 'openrouter', id: 'mistralai/mistral-large-2512', selector: 'openrouter/mistralai/mistral-large-2512', cost: { input: 2, output: 6 },
  };
  const chinese: OmpModelLike = {
    provider: 'kilo', id: 'qwen/qwen-max', selector: 'kilo/qwen/qwen-max', cost: { input: 1.2, output: 6 },
  };
  const free: OmpModelLike = {
    provider: 'openrouter', id: 'nvidia/nemotron-3-ultra-550b-a55b:free', selector: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', cost: { input: 0, output: 0 },
  };

  const vsChinese = routesFor([mistral, chinese]);
  const selChinese = selectForTier(vsChinese, DEFAULT_POLICY.tiers.frontier.classes, FRONTIER_OPTIONS);
  assert.equal(selChinese?.route.key, 'kilo/qwen/qwen-max', 'strong-chinese rung must win over mistral-strong');
  assert.equal(selChinese?.className, 'strong-chinese');

  const vsFree = routesFor([mistral, free]);
  const selFree = selectForTier(vsFree, DEFAULT_POLICY.tiers.frontier.classes, FRONTIER_OPTIONS);
  assert.equal(selFree?.route.key, 'openrouter/mistralai/mistral-large-2512', 'mistral-strong rung must win over best-free');
  assert.equal(selFree?.className, 'mistral-strong');
});
