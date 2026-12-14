import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NormalizedRoute, RouterPolicy, Tier } from './types.ts';
import { DEFAULT_POLICY, DEFAULT_WEIGHTS, normalizePolicy } from './policy.ts';
import { fetchCodexBarUsage, fetchOmpUsage, type CodexBarUsage, type OmpCredentialUsage } from './telemetry.ts';
import { fetchOmpHistory, type HistoryMap } from './history.ts';
import {
  EMPTY_INTEL_CACHE,
  fetchOpenRouterIntel,
  intelRefreshDue,
  mergeIntelCache,
  resolveOpenRouterKey,
  canonicalModelSlug,
  intelAliases,
  type IntelCache,
  type IntelMap,
} from './openrouter-intel.ts';
import { buildRoutes, selectForTier, type SelectionResult } from './ranking.ts';
import { computeLadders, type ComputedLadder } from './rungs.ts';
import { cooldownFromProviderError, cooldownFromRetry, providerErrorMessage, isCredentialRejection, isPaidBalanceError, isRateOrQuotaError, type LocalRouteState } from './health.ts';
import { IntelStore, RouterStateStore } from './state.ts';
import { blendIntel, type BlendReport } from './bench-blend.ts';
import { LIVE_FETCHERS, recordAaSnapshot, refreshKeylessSources } from './bench-refresh.ts';
import { BenchStore, type BenchHistory } from './bench-store.ts';
import { BENCH_SOURCES } from './bench-types.ts';
import {
  FreeProbeGate,
  allowDrainingForTier,
  pressureForSelection,
  pressureMessage,
  switchMarker,
  holdMarker,
  failureMarker,
  normalizeRuntimeSelector,
  shouldRouteBeforeAgentStart,
  retryRoutingPolicy,
} from './runtime.ts';
import { formatRouteStatus, type BenchStatus, type StatusContributions } from './status.ts';
import { VIRTUAL_PROVIDER, registerVirtualRouterProvider, resolveModeTransition, virtualModeForModelKey, type ManagedMode, type RoutingMode } from './virtual-model.ts';
import { holdForRemoteCompaction } from './compaction-guard.ts';

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_FILE = join(EXTENSION_DIR, 'policy.yml');

/**
 * Per-machine runtime state. `PMR_STATE_FILE` lets a test point it at a scratch path, so a
 * developer's own routing history can never decide a unit test (AGENTS.md: tests never read it).
 */
function stateFilePath(): string {
  return process.env.PMR_STATE_FILE ?? join(EXTENSION_DIR, 'state.json');
}
const LIVE_TTL_MS = 2 * 60_000;
const LIVE_STALE_IF_ERROR_MS = 5 * 60_000;
const HISTORY_TTL_MS = 5 * 60_000;

type Timestamped<T> = { value: T; fetchedAt: number };

async function loadPolicy(): Promise<RouterPolicy> {
  const bun = (globalThis as any).Bun;
  if (!bun?.file || !bun?.YAML?.parse) return DEFAULT_POLICY;
  try {
    const text = await bun.file(POLICY_FILE).text();
    return normalizePolicy(bun.YAML.parse(text));
  } catch {
    return DEFAULT_POLICY;
  }
}

function modelKey(model: any): string | undefined {
  return model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;
}

function asModelLike(model: any) {
  return {
    provider: String(model.provider),
    id: String(model.id),
    selector: `${model.provider}/${model.id}`,
    name: typeof model.name === 'string' ? model.name : undefined,
    cost: model.cost ?? {},
  };
}

/**
 * OMP's retry events name no failed credential. Only OMP's own, complete view of the pool it
 * would use for this provider can say that no credential can serve it: every one of them
 * auth-blocked AND reported depleted by `health.model`. Anything missing, stale (the pool
 * generation moved), unreadable or slow answers `undefined`: the caller then stays with the
 * failed route and never guesses an account.
 */
const AUTH_HEALTH_TIMEOUT_MS = 250;

async function authBlockedUntil(ctx: ExtensionContext, route: NormalizedRoute): Promise<number | undefined> {
  const auth = ctx?.modelRegistry?.authStorage;
  if (typeof auth?.credentials?.list !== 'function' || typeof auth?.keys?.source !== 'function'
    || typeof auth?.health?.model !== 'function' || typeof auth?.blocks?.list !== 'function') return undefined;
  try {
    const generation = auth.credentials.generation;
    if (typeof generation !== 'number') return undefined;
    const source = auth.keys.source(route.provider);
    if (source?.kind !== 'oauth' && source?.kind !== 'api_key') return undefined;
    const listed = auth.credentials.list(route.provider);
    if (!Array.isArray(listed) || !listed.length) return undefined;
    // Only the row id, credential kind and login provenance are read; never key material.
    const rows = listed.map(row => ({
      id: row?.id, provider: row?.provider, type: row?.credential?.type, disabled: row?.disabledCause,
      login: row?.credential?.type === 'api_key' && row.credential.source === 'login',
    }));
    if (rows.some(row => !Number.isSafeInteger(row.id) || row.provider !== route.provider
      || (row.type !== 'oauth' && row.type !== 'api_key') || row.disabled != null)
      || new Set(rows.map(row => row.id)).size !== rows.length) return undefined;
    // OMP falls through from OAuth to a login API key when no OAuth account can serve; with both kinds
    // stored, one kind being blocked proves nothing about the other, so there is no conclusive answer.
    if (rows.some(row => row.type === 'api_key' && row.login) && rows.some(row => row.type === 'oauth')) return undefined;
    const pool = rows.filter(row => row.type === source.kind && (source.kind !== 'api_key' || row.login));
    if (!pool.length) return undefined;

    const poolBlockedUntil = (): number | undefined => {
      const blocks = auth.blocks.list(pool.map(row => row.id));
      if (!Array.isArray(blocks)) return undefined;
      const now = Date.now();
      const deadlines = pool.map(row => {
        const live = blocks.filter(block => block?.credentialId === row.id
          && block.providerKey === `${route.provider}:${row.type}` && block.blockScope === 'auth'
          && typeof block.blockedUntilMs === 'number' && Number.isFinite(block.blockedUntilMs) && block.blockedUntilMs > now);
        return live.length ? Math.max(...live.map(block => block.blockedUntilMs)) : undefined;
      });
      if (deadlines.some(deadline => deadline === undefined)) return undefined;
      return Math.min(...deadlines.filter((deadline): deadline is number => deadline !== undefined));
    };
    // Checking the blocks first means a pool with any unblocked credential never costs a usage fetch.
    if (poolBlockedUntil() === undefined) return undefined;
    const signal = AbortSignal.timeout(AUTH_HEALTH_TIMEOUT_MS);
    const { promise: timeout, resolve: timedOut } = Promise.withResolvers<undefined>();
    signal.addEventListener('abort', () => timedOut(undefined), { once: true });
    const health = await Promise.race([
      auth.health.model(route.provider, {
        modelId: route.modelId, sessionId: ctx.sessionManager?.getSessionId?.(),
        baseUrl: ctx.models.resolve(route.selector)?.baseUrl, reserveFraction: 0.1, signal,
      }),
      timeout,
    ]);
    if (auth.credentials.generation !== generation || auth.keys.source(route.provider)?.kind !== source.kind
      || health?.state !== 'depleted' || !Array.isArray(health.accounts)
      || health.accounts.length !== pool.length) return undefined;
    if (!pool.every(row => health.accounts.some(account => account?.credentialId === row.id
      && account.credentialType === row.type && account.state === 'depleted'))) return undefined;
    return poolBlockedUntil();
  } catch {
    return undefined;
  }
}

function sortStatusRoutes(routes: any[], selected?: string) {
  const stateRank: Record<string, number> = { COOLDOWN: 0, DRAINING: 1, AVAILABLE: 2 };
  return [...routes].sort((a, b) => {
    if (a.key === selected) return -1;
    if (b.key === selected) return 1;
    const rank = (stateRank[a.health.state] ?? 9) - (stateRank[b.health.state] ?? 9);
    return rank || a.key.localeCompare(b.key);
  });
}

export default function adaptiveRouter(pi: ExtensionAPI) {
  pi.setLabel("PMR — Poor Man's Router");
  registerVirtualRouterProvider(pi);

  const logger: any = (pi as any).logger ?? { info() {}, warn() {}, debug() {} };
  const state = new RouterStateStore(stateFilePath());
  const intelStore = IntelStore.besideStateFile(stateFilePath());
  const probeGate = new FreeProbeGate();
  const benchStore = BenchStore.besideStateFile(stateFilePath());

  let policy: RouterPolicy = DEFAULT_POLICY;
  let ompUsage: Timestamped<OmpCredentialUsage[]> = { value: [], fetchedAt: 0 };
  let codexbar: Timestamped<CodexBarUsage[]> = { value: [], fetchedAt: 0 };
  let history: Timestamped<HistoryMap> = { value: {}, fetchedAt: 0 };
  let intel: IntelCache = { ...EMPTY_INTEL_CACHE };
  // Benchmark evidence from four sources (bench-*.ts). The store is read at session start and after each
  // refresh, never on the turn path; the blend with the AA cache is derived once per change of its inputs.
  let benchHistory: BenchHistory = {};
  let benchRevisionKey = '';
  let blended: { intel: IntelMap; report?: BlendReport; key: string } | undefined;
  let benchRefresh: Promise<void> | undefined;
  // Rung order per tier, derived from the last snapshot that landed (see rungs.ts). Undefined
  // until a snapshot exists: the shipped ladder in policy.yml is the fallback, by contract.
  let ladders: Record<Tier, ComputedLadder> | undefined;
  let laddersIntelAt = '';
  let liveRefresh: Promise<void> | undefined;
  let historyRefresh: Promise<void> | undefined;
  let lastRoutedSelector: string | undefined;
  let routingMode: RoutingMode = 'manual';
  let lastRouterSelected: string | undefined;
  let retryActive = false;
  let nativeFallbackAppliedForRetry = false;
  // Set by `retry_fallback_applied` (fires before `auto_retry_start` on the same native
  // retry chain) so the cooldown/failure bookkeeping below can attribute the failure to
  // the route OMP actually just fell back FROM, not whatever the session is on now.
  let lastRetryFrom: string | undefined;
  // One notice per session: the hold is re-evaluated every turn, the human needs telling once.
  let remoteCompactionHoldAnnounced = false;
  let lastDecision: {
    tier: Tier;
    selection?: SelectionResult;
    routes: any[];
    at: number;
  } | undefined;

  const refreshLive = async (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && now - Math.max(ompUsage.fetchedAt, codexbar.fetchedAt) < LIVE_TTL_MS) return;
    if (liveRefresh) return liveRefresh;

    liveRefresh = (async () => {
      const [ompResult, cbResult] = await Promise.allSettled([
        fetchOmpUsage(pi as any),
        fetchCodexBarUsage(pi as any),
      ]);
      const fetchedAt = Date.now();

      if (ompResult.status === 'fulfilled' && ompResult.value.length) {
        ompUsage = { value: ompResult.value, fetchedAt };
      } else if (fetchedAt - ompUsage.fetchedAt > LIVE_STALE_IF_ERROR_MS) {
        ompUsage = { value: [], fetchedAt: 0 };
      }

      if (cbResult.status === 'fulfilled' && cbResult.value.length) {
        codexbar = { value: cbResult.value, fetchedAt };
      } else if (fetchedAt - codexbar.fetchedAt > LIVE_STALE_IF_ERROR_MS) {
        codexbar = { value: [], fetchedAt: 0 };
      }

      // Persist so the next process (Multica spawns one per run) can route
      // immediately instead of waiting ~30 s for `omp usage` + CodexBar.
      if (ompUsage.value.length || codexbar.value.length) {
        state.saveTelemetry({ ompReports: ompUsage.value, codexbar: codexbar.value }, fetchedAt);
        state.save();
      }
    })().catch((error) => {
      logger.warn('pmr live telemetry refresh failed', { error: String(error) });
    }).finally(() => {
      liveRefresh = undefined;
    });

    return liveRefresh;
  };

  const refreshHistory = async (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && now - history.fetchedAt < HISTORY_TTL_MS) return;
    if (historyRefresh) return historyRefresh;
    historyRefresh = fetchOmpHistory(pi as any)
      .then((value) => {
        if (Object.keys(value).length) history = { value, fetchedAt: Date.now() };
      })
      .catch((error) => logger.warn('pmr stats refresh failed', { error: String(error) }))
      .finally(() => { historyRefresh = undefined; });
    return historyRefresh;
  };

  // Persisting is best-effort: an unwritable intel file costs the sharing, never the snapshot.
  const persistIntel = (cache: IntelCache): IntelCache => {
    try {
      return intelStore.save(cache);
    } catch (error) {
      logger.warn('pmr could not persist OpenRouter intelligence', { error: String(error) });
      return cache;
    }
  };

  const mergeSharedIntel = (): void => {
    const shared = intelStore.read();
    if (shared) intel = mergeIntelCache(intel, shared);
  };

  // The Data API budget is per account (500 requests/day, five per refresh) and every OMP process on
  // the machine shares the intel file. A refresh starts from whatever snapshot or 429 block a peer
  // persisted, spends requests only under the machine-wide claim, and re-checks once it holds the
  // claim: a peer may have finished since the first read, and this process's own concurrent refresh
  // (session_start's and the first turn's timers can fire together) has already set `lastAttemptAt`
  // in memory, so it does not spend the requests twice even when the lock is unusable.
  const refreshIntelSnapshot = async (ctx: any): Promise<void> => {
    mergeSharedIntel();
    if (!intelRefreshDue(intel)) return;
    const apiKey = await resolveOpenRouterKey(ctx);
    if (!apiKey) return; // nothing attempted: nothing for a peer with a key to wait out
    const release = intelStore.claim();
    if (!release) return; // a peer is refreshing; its snapshot reaches us through the file
    try {
      mergeSharedIntel();
      const now = Date.now();
      if (!intelRefreshDue(intel, now)) return;
      intel = persistIntel({ ...intel, lastAttemptAt: now });
      intel = persistIntel(await fetchOpenRouterIntel(apiKey, intel, now));
    } finally {
      release();
    }
  };

  const loadBench = (): void => {
    try {
      benchHistory = benchStore.read().history;
      // Every retained source timestamp participates: a slow source may arrive after a newer peer.
      benchRevisionKey = JSON.stringify(BENCH_SOURCES.map((source) =>
        benchHistory[source]?.map((snapshot) => [snapshot.fetchedAt, snapshot.sourceVersion]) ?? []));
    } catch (error) {
      logger.warn('pmr could not read benchmark snapshots', { error: String(error) });
    }
  };

  /** The AA cache with the other sources blended in; the bare AA cache if the blend ever fails (fail open). */
  const currentBlend = (): { intel: IntelMap; report?: BlendReport } => {
    const key = `${intel.fetchedAt}|${benchRevisionKey}`;
    if (blended?.key !== key) {
      try {
        blended = { ...blendIntel(intel.data, benchHistory), key };
      } catch (error) {
        logger.warn('pmr benchmark blend failed', { error: String(error) });
        blended = { intel: intel.data, key };
      }
    }
    return blended;
  };

  // Fetches whatever is due and stores it. Needs no OpenRouter key, so it runs whether or not the AA refresh did,
  // and it is slow (LMArena paces its requests): only ever called from the background refresh path.
  const refreshBench = (): Promise<void> => {
    if (benchRefresh) return benchRefresh;
    benchRefresh = (async () => {
      const now = Date.now();
      await recordAaSnapshot(benchStore, intel, now);
      await refreshKeylessSources(benchStore, LIVE_FETCHERS, now, (message, detail) => logger.warn(message, detail));
      loadBench();
    })().catch((error) => {
      logger.warn('pmr benchmark refresh failed', { error: String(error) });
    }).finally(() => {
      benchRefresh = undefined;
    });
    return benchRefresh;
  };

  // Membership in a `*-sub` class needs OMP's subscription telemetry, and a ladder is derived once per
  // change of evidence. A persisted snapshot is available instantly while `omp usage` takes seconds, so
  // deriving now would profile routes with no subscription class and pin the shipped order until the next
  // snapshot: wait for the telemetry refresh already in flight. Rung order is never derived per turn, and
  // what it derives is sticky (the margin in rungs.ts only lets a rung climb when the evidence says so by
  // more than noise). Each tier is scored with its own weights, so each gets its own route list.
  const deriveLadders = async (ctx: any): Promise<void> => {
    if (liveRefresh) await liveRefresh;
    const revision = `${intel.fetchedAt}|${benchRevisionKey}`;
    if (laddersIntelAt === revision) return;
    ladders = computeLadders(policy, {
      frontier: currentRoutes(ctx, 'frontier'),
      smart: currentRoutes(ctx, 'smart'),
      balanced: currentRoutes(ctx, 'balanced'),
      small: currentRoutes(ctx, 'small'),
      free: currentRoutes(ctx, 'free'),
    }, ladders ? {
      frontier: ladders.frontier.order,
      smart: ladders.smart.order,
      balanced: ladders.balanced.order,
      small: ladders.small.order,
      free: ladders.free.order,
    } : {});
    laddersIntelAt = revision;
  };

  const refreshIntel = async (ctx: any): Promise<void> => {
    try {
      await refreshIntelSnapshot(ctx);
    } catch (error) {
      logger.warn('pmr OpenRouter intelligence refresh failed', { error: String(error) });
    }

    try {
      loadBench(); // snapshots a peer process or an earlier session already stored: no network
      await deriveLadders(ctx);
      await refreshBench();
      await deriveLadders(ctx); // a no-op unless a snapshot landed
    } catch (error) {
      logger.warn('pmr benchmark refresh failed', { error: String(error) });
    }
  };

  const currentRoutes = (ctx: any, tier: Tier = 'balanced') => {
    state.clearExpired();
    const models = ctx.models.list().filter((model: { provider: string }) => model.provider !== VIRTUAL_PROVIDER).map(asModelLike);
    return buildRoutes(models, {
      ompReports: ompUsage.value,
      codexbar: codexbar.value,
      localState: state.snapshot(),
      history: history.value,
      intel: currentBlend().intel,
      weights: policy.weights?.[tier] ?? DEFAULT_WEIGHTS[tier],
      reservePct: 10,
      now: Date.now(),
    });
  };

  const chooseForCurrentWork = (ctx: any, mode: ManagedMode) => {
    const routes = currentRoutes(ctx, mode);
    const classOrder = ladders?.[mode]?.order ?? policy.tiers[mode].classes;
    const selection = selectForTier(
      routes,
      classOrder,
      {
        allowDraining: allowDrainingForTier(mode),
        preference: mode === 'small' ? 'speed' : mode === 'free' ? 'value' : 'quality',
        // Same-family affinity for the model the session is already on (scoped tie-break only).
        currentKey: modelKey(ctx.models.current()),
      },
    );
    lastDecision = { tier: mode, selection, routes, at: Date.now() };
    return { routes, selection };
  };

  /** No snapshot for three days: the router is running on old evidence. */
  const BENCH_STALE_AFTER_MS = 72 * 3_600_000;

  const benchStatus = (now: number): BenchStatus[] => {
    const report = currentBlend().report;
    return BENCH_SOURCES.flatMap((source): BenchStatus[] => {
      const latest = benchHistory[source]?.at(-1);
      // AA refreshes every six hours; its daily snapshot in the store would make it look a day older.
      const fetchedAt = source === 'aa' ? intel.fetchedAt : (latest?.fetchedAt ?? 0);
      if (fetchedAt <= 0) return [];
      return [{
        source,
        sourceVersion: latest?.sourceVersion ?? source,
        ageMs: now - fetchedAt,
        ...(latest?.publishedAt ? { publishedAt: latest.publishedAt } : {}),
        models: report?.matched[source] ?? latest?.rows.length ?? 0,
        rebaselined: report?.rebaselined.includes(source) ?? false,
        stale: now - fetchedAt > BENCH_STALE_AFTER_MS,
      }];
    });
  };

  /** What each source said about the route the router chose, by the model's canonical key. */
  const selectedContributions = (route: { provider: string; modelId: string } | undefined): StatusContributions | undefined => {
    const report = currentBlend().report;
    if (!route || !report) return undefined;
    const model = intelAliases(canonicalModelSlug(route.provider, route.modelId)).find((alias) => report.byModel[alias]);
    const facets = model ? report.byModel[model] : undefined;
    if (!model || !facets) return undefined;
    const penalty = report.penalties[model];
    return { model, facets, ...(penalty ? { penalty } : {}) };
  };

  function markErrorCooldown(ctx: ExtensionContext, key: string, message: string, cooldown: LocalRouteState): void {
    if (!cooldown.cooldownUntil) return;
    const reason = cooldown.reason ?? 'provider error';
    state.markCooldown(key, cooldown.cooldownUntil, reason, cooldown.lastFailureAt);
    if (!isPaidBalanceError(message)) return;
    const routes = currentRoutes(ctx);
    const failed = routes.find((route) => route.key === key);
    // Do not broaden model-scoped quota failures or independent subscriptions.
    if (!failed || failed.free || failed.subscriptionLike) return;
    for (const route of routes) {
      if (route.provider === failed.provider && !route.free && route.key !== key) {
        if ((state.get(route.key)?.cooldownUntil ?? 0) > cooldown.cooldownUntil) continue;
        state.markCooldown(route.key, cooldown.cooldownUntil, reason, cooldown.lastFailureAt);
      }
    }
  }

  // A credential rejection cools the failed route (above). It reaches the provider's other
  // models only when OMP itself reports that no credential of the pool can serve them, so a
  // sibling account that can still serve is never penalised by a guess. Failing here must not
  // cost the caller its state save or the virtual-fallback repair that follows.
  async function widenCredentialCooldown(ctx: ExtensionContext, key: string, message: string, cooldown: LocalRouteState): Promise<void> {
    if (!cooldown.cooldownUntil || !isCredentialRejection(message)) return;
    try {
      const routes = currentRoutes(ctx);
      const failed = routes.find((route) => route.key === key);
      if (!failed || await authBlockedUntil(ctx, failed) === undefined) return;
      for (const route of routes) {
        if (route.provider !== failed.provider || route.key === key) continue;
        if ((state.get(route.key)?.cooldownUntil ?? 0) > cooldown.cooldownUntil) continue;
        state.markCooldown(route.key, cooldown.cooldownUntil, 'OMP reports every credential of this provider auth-blocked', cooldown.lastFailureAt);
      }
    } catch (error) {
      logger.warn('pmr could not widen a credential cooldown', { error: String(error) });
    }
  }

  pi.on('session_start', async (_event: any, ctx: any) => {
    policy = await loadPolicy();
    // policy.yml may have changed the class sets, so any ladder derived from the previous
    // policy is void; the next snapshot rebuilds it.
    ladders = undefined;
    laddersIntelAt = '';
    mergeSharedIntel(); // the AA cache an earlier session stored: the blend needs it as its reference from the first turn
    loadBench();
    state.load();
    const keys = new Set(ctx.models.list().map(modelKey).filter((x: string | undefined): x is string => !!x));
    state.garbageCollect(keys);
    state.save();

    // Last-known telemetry from an earlier process: good enough to route the first
    // turn from, and dropped once too old to act on (see RouterStateStore.telemetry).
    const cached = state.telemetry();
    if (cached) {
      if (cached.ompReports.length) ompUsage = { value: cached.ompReports as OmpCredentialUsage[], fetchedAt: cached.fetchedAt };
      if (cached.codexbar.length) codexbar = { value: cached.codexbar as CodexBarUsage[], fetchedAt: cached.fetchedAt };
    }

    // Do not stall session startup on optional telemetry; managed timers contain callback failures.
    ctx.setTimeout(async () => {
      await Promise.allSettled([refreshLive(true), refreshHistory(true), refreshIntel(ctx)]);
    }, 0);
    ctx.setInterval(() => refreshLive(false), LIVE_TTL_MS);
    ctx.setInterval(() => refreshHistory(false), HISTORY_TTL_MS);
    ctx.setInterval(() => refreshIntel(ctx), 15 * 60_000);

    logger.info('pmr started', { models: ctx.models.list().length });
  });

  // A successful router switch is announced in the transcript; a host without a UI
  // surface (or a notify that throws) must never turn a routing decision into a failed turn.
  function announceSwitch(ctx: any, from: string, to: string, reason?: string): void {
    try {
      ctx.ui?.notify?.(switchMarker(from, to, reason), 'info');
    } catch (error) {
      logger.warn('pmr could not announce model switch', { error: String(error) });
    }
  }

  // Same transcript channel as a switch: the user must see WHY the router stopped
  // routing this session, otherwise a held session looks like a broken router.
  function announceHold(ctx: any, current: string | undefined, wanted: string, reason?: string): void {
    try {
      ctx.ui?.notify?.(holdMarker(current ?? 'current model', wanted, reason), 'warn');
    } catch (error) {
      logger.warn('pmr could not announce the switch hold', { error: String(error) });
    }
  }

  // One routing pass: choose the ladder winner for `mode` and move the session onto it.
  // Shared by the turn-start hook and the mid-run repair so both obey the same
  // remote-compaction hold and leave the same bookkeeping behind.
  async function routeSession(
    ctx: ExtensionContext,
    currentKey: string | undefined,
    mode: ManagedMode,
  ): Promise<{ selection?: SelectionResult; held: boolean }> {
    const { selection } = chooseForCurrentWork(ctx, mode);
    if (!selection) return { held: false };
    const target = ctx.models.resolve(selection.route.selector);
    if (target && currentKey !== selection.route.key) {
      // BUG C guard: a remote compaction is provider-native. Switching away from the
      // provider that produced it replaces the whole conversation with a ~933-char
      // placeholder, so hold the session where it is and let the human decide.
      const held = holdForRemoteCompaction(ctx.sessionManager?.getBranch?.(), ctx.models.current(), target);
      if (held.hold) {
        if (!remoteCompactionHoldAnnounced) {
          remoteCompactionHoldAnnounced = true;
          announceHold(ctx, currentKey, selection.route.key, held.reason);
        }
        logger.info('pmr held a switch to preserve remote-compacted context', {
          from: currentKey, to: selection.route.key,
        });
        return { selection, held: true };
      }
      const changed = await pi.setModel(target);
      if (!changed) {
        logger.warn('pmr could not switch model', { selector: selection.route.selector });
        // A failed switch must not claim the target: the next turn retries.
        lastRouterSelected = undefined;
      } else {
        announceSwitch(ctx, currentKey, selection.route.key, selection.reason);
        lastRouterSelected = selection.route.key;
      }
    }
    lastRoutedSelector = selection.route.key;
    return { selection, held: false };
  }

  pi.on('before_agent_start', async (_event: any, ctx: any) => {
    const currentKey = modelKey(ctx.models.current());
    const previousMode = routingMode;
    routingMode = resolveModeTransition(previousMode, currentKey, lastRouterSelected);
    if (previousMode !== 'manual' && routingMode === 'manual') {
      logger.info('pmr opt-out: manual model selection', { currentKey });
    }
    if (routingMode === 'manual') return undefined;
    if (!shouldRouteBeforeAgentStart(retryActive)) return undefined;
    try {
      // Nothing here waits on the network: quota telemetry, history and public
      // intelligence are all ranking hints. The decision uses last-known data
      // (seeded from disk at session_start) and the refresh lands for later turns.
      ctx.setTimeout(() => refreshLive(false), 0);
      ctx.setTimeout(() => refreshHistory(false), 0);
      ctx.setTimeout(() => refreshIntel(ctx), 0);

      const { selection, held } = await routeSession(ctx, currentKey, routingMode === 'manual' ? 'balanced' : routingMode);
      if (held) return undefined;

      const pressure = pressureForSelection(selection);
      const content = pressureMessage(pressure);
      if (content) {
        return {
          message: {
            customType: 'pmr.resource-pressure',
            content,
            display: false,
            details: { pressure },
          },
        };
      }
    } catch (error) {
      logger.warn('pmr selection failed open', { error: String(error) });
      return undefined;
    }
    return undefined;
  });

  // BUG E (docs/investigations/bug-e-midrun-virtual-selection.md): a client may re-select a
  // pmr/* model while a run is in flight. OMP reads the model at the top of every loop
  // iteration, so the next provider request would reach the virtual provider and the leak
  // guard below would abort the turn. `tool_result` and `turn_end` are the hooks that still
  // run before that read (`turn_start` and `context` fire after it: one request too late).
  // Only a pmr/* current model is ever repaired. It is the explicit opt-in (N4), so a manual
  // session is untouched (N1), and a native retry keeps ownership of the model (spec §6).
  // Parallel tool calls run their `tool_result` hooks concurrently and `pi.setModel` awaits
  // credential lookups before the session model changes, so a second caller would still see
  // pmr/* and switch (and announce) again. Callers share one in-flight repair and each awaits
  // it: OMP must not issue the next request before the switch has landed.
  let repairInFlight: Promise<void> | undefined;
  function repairVirtualMidRun(ctx: ExtensionContext): Promise<void> {
    if (repairInFlight) return repairInFlight;
    const currentKey = modelKey(ctx.models.current());
    const mode = virtualModeForModelKey(currentKey);
    if (!mode || !shouldRouteBeforeAgentStart(retryActive)) return Promise.resolve();
    repairInFlight = (async () => {
      try {
        routingMode = mode;
        await routeSession(ctx, currentKey, mode);
      } catch (error) {
        logger.warn('pmr mid-run repair failed open', { error: String(error) });
      }
    })().finally(() => { repairInFlight = undefined; });
    return repairInFlight;
  }

  pi.on('tool_result', async (_event, ctx) => {
    await repairVirtualMidRun(ctx);
    return undefined;
  });

  pi.on('turn_end', async (_event, ctx) => {
    await repairVirtualMidRun(ctx);
  });

  // Fail-closed seatbelt (spec §4): the virtual provider's baseUrl is the discard
  // port, so a request issued while the session is still on a pmr/* model would
  // burn OMP's 10 silent auto-retries on a connection error. Abort the turn instead.
  // Detection uses the session's current model, not the payload's bare model id: a
  // real provider may legitimately ship a model called "balanced".
  //
  // This path never goes through OMP's native retry engine (no `auto_retry_start`,
  // no `retry_fallback_applied`), so it is the ONLY failure the ladder's normal
  // cooldown bookkeeping never sees. Left unrecorded, `lastRouterSelected` still
  // names a route the request never actually reached, and `evaluateRouteHealth`
  // has nothing marking it unhealthy — the very next `before_agent_start` derives
  // the identical winner from the same inputs and repeats forever: same switch
  // marker, same silent abort, no answer, no visible error, no back-off.
  const LEAKED_SWITCH_COOLDOWN_MS = 5 * 60_000;
  (pi as any).on('before_provider_request', async (_event: any, ctx: any) => {
    if (ctx?.models?.current?.()?.provider !== VIRTUAL_PROVIDER) return undefined;
    try {
      ctx.abort?.();
    } catch (error) {
      logger.warn('pmr guard could not abort the turn', { error: String(error) });
    }
    if (lastRouterSelected) {
      state.markCooldown(
        lastRouterSelected,
        Date.now() + LEAKED_SWITCH_COOLDOWN_MS,
        'switch to this route never reached the provider request (virtual model leak)',
      );
      state.save();
      lastRouterSelected = undefined;
    }
    try {
      ctx.ui?.notify?.(
        'pmr: virtual model leaked to provider transport — this is a router bug; select a concrete model with /model',
        'error',
      );
    } catch (error) {
      logger.warn('pmr guard could not announce the leak', { error: String(error) });
    }
    return undefined;
  });

  (pi as any).on('retry_fallback_applied', async (event: any) => {
    nativeFallbackAppliedForRetry = true;
    if (typeof event?.from === 'string') lastRetryFrom = normalizeRuntimeSelector(event.from);
    if (typeof event?.to === 'string') lastRoutedSelector = normalizeRuntimeSelector(event.to);
  });

  pi.on('auto_retry_start', async (event: any, ctx: any) => {
    retryActive = true;
    const message = String(event?.errorMessage ?? '');
    const rateOrQuota = isRateOrQuotaError(message);
    const retryDecision = retryRoutingPolicy(
      rateOrQuota,
      typeof event?.delayMs === 'number' ? event.delayMs : undefined,
      nativeFallbackAppliedForRetry,
    );
    const recoverVirtualFallback = nativeFallbackAppliedForRetry
      && routingMode !== 'manual'
      && lastRetryFrom === lastRouterSelected
      && lastRoutedSelector?.startsWith(`${VIRTUAL_PROVIDER}/`)
      && modelKey(ctx.models.current()) === lastRoutedSelector;
    nativeFallbackAppliedForRetry = false;

    const routeKey = lastRetryFrom ?? lastRoutedSelector ?? modelKey(ctx.models.current());
    lastRetryFrom = undefined;
    if (!routeKey) return;
    const routeCooldown = !rateOrQuota
      ? cooldownFromProviderError(message, Date.now(), routeKey.slice(routeKey.indexOf('/') + 1))
      : undefined;

    if (routeCooldown?.cooldownUntil) {
      markErrorCooldown(ctx, routeKey, message, routeCooldown);
      await widenCredentialCooldown(ctx, routeKey, message, routeCooldown);
    } else if (retryDecision.markRouteCooldown) {
      const cooldown = cooldownFromRetry(message, event?.delayMs, Date.now());
      if (cooldown?.cooldownUntil) {
        markErrorCooldown(ctx, routeKey, message, cooldown);
      } else {
        state.recordFailure(routeKey);
      }
    } else {
      // Zero-delay quota retries are usually OMP switching credentials inside the
      // same provider. Record the failed attempt but keep the route eligible.
      state.recordFailure(routeKey);
    }
    state.save();

    if (retryDecision.markRouteCooldown && rateOrQuota && lastDecision) {
      const failedRoute = lastDecision.routes.find((route) => route.key === routeKey);
      if (failedRoute?.free) {
        const alternates = probeGate.candidates(routeKey, lastDecision.routes, Date.now());
        if (alternates.length) {
          // Current OMP has no public out-of-band completion API. A v1 "probe" refreshes
          // live quota/catalog metadata in the background; the next real lightweight task
          // is the proof of model availability. No foreground inference request is burned.
          ctx.setTimeout(async () => {
            await refreshLive(true);
            logger.debug('pmr refreshed alternate free routes', {
              alternates: alternates.map((route) => route.key),
            });
          }, 0);
        }
      }
    }

    // Native role chains prepend their primary, which can itself be pmr/*.
    // Repair that managed transition before OMP schedules its continuation;
    // never rewrite shared settings, restart the turn, or intercept credential rotation.
    if (recoverVirtualFallback && routingMode !== 'manual') {
      const from = modelKey(ctx.models.current());
      const { selection } = chooseForCurrentWork(ctx, routingMode);
      if (!selection) return;
      const target = ctx.models.resolve(selection.route.selector);
      if (!target) return; // The existing transport guard remains fail-closed.
      const held = holdForRemoteCompaction(ctx.sessionManager?.getBranch?.(), ctx.models.resolve(routeKey), target);
      if (held.hold) {
        announceHold(ctx, routeKey, selection.route.key, held.reason);
        return;
      }
      try {
        if (await pi.setModel(target)) {
          lastRouterSelected = selection.route.key;
          lastRoutedSelector = selection.route.key;
          announceSwitch(ctx, from, selection.route.key, 'recovering virtual native fallback');
        }
      } catch (error) {
        logger.warn('pmr could not recover virtual native fallback', { error: String(error) });
      }
    }
  });

  pi.on('auto_retry_end', async () => {
    retryActive = false;
    nativeFallbackAppliedForRetry = false;
    lastRetryFrom = undefined;
  });


  // Final bookkeeping attributes only an actual assistant result; setup/judge
  // errors are not main-route failures. Native OMP owns all continuation.
  pi.on('agent_end', async (event: any, ctx: any) => {
    const messages: any[] = Array.isArray(event?.messages) ? event.messages : [];
    let last: any;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'assistant') { last = messages[i]; break; }
    }
    if (!last) return;
    const key = (last?.provider && last?.model ? `${last.provider}/${last.model}` : undefined)
      ?? modelKey(ctx.models.current())
      ?? lastRoutedSelector;
    if (!key) return;

    if (last?.stopReason !== 'error') {
      state.recordSuccess(key);
      state.save();
      return;
    }

    const message = providerErrorMessage(last);
    const now = Date.now();
    const cooldown = cooldownFromProviderError(message, now, last.model);
    if (cooldown?.cooldownUntil) {
      markErrorCooldown(ctx, key, message, cooldown);
      await widenCredentialCooldown(ctx, key, message, cooldown);
    } else {
      state.recordFailure(key, now);
    }
    state.save();
    try {
      ctx.ui?.notify?.(
        failureMarker(key, cooldown?.cooldownUntil ? cooldown.cooldownUntil - now : undefined, message.slice(0, 160) || 'provider error'),
        'warn',
      );
    } catch (error) {
      logger.warn('pmr could not announce the failed route', { error: String(error) });
    }
  });

  pi.registerCommand('route-status', {
    description: 'Show adaptive model routing state',
    handler: async (_args: string, ctx: any) => {
      if (routingMode === 'manual') {
        ctx.ui.notify('pmr: mode manual (opt-out — select pmr/* to re-enable)', 'info');
        return;
      }
      if (!lastDecision) {
        ctx.ui.notify('pmr: no routing decision yet', 'info');
        return;
      }
      const now = Date.now();
      const selected = lastDecision.selection?.route.key;
      const text = formatRouteStatus({
        tier: lastDecision.tier,
        mode: routingMode,
        ladder: ladders?.[lastDecision.tier]
          ? { source: ladders[lastDecision.tier].source, order: ladders[lastDecision.tier].order }
          : undefined,
        selected,
        reason: lastDecision.selection?.reason,
        routes: sortStatusRoutes(lastDecision.routes, selected),
        sources: {
          ompUsageAgeMs: ompUsage.fetchedAt ? now - ompUsage.fetchedAt : undefined,
          codexBarAgeMs: codexbar.fetchedAt ? now - codexbar.fetchedAt : undefined,
          openRouterIntelAgeMs: intel.fetchedAt ? now - intel.fetchedAt : undefined,
          openRouterIntelBlockedUntil: intel.blockedUntil && intel.blockedUntil > now ? intel.blockedUntil : undefined,
          historyAgeMs: history.fetchedAt ? now - history.fetchedAt : undefined,
          bench: benchStatus(now),
        },
        contributions: selectedContributions(lastDecision.routes.find((route) => route.key === selected)),
      });
      ctx.ui.notify(text, 'info');
    },
  });
}
