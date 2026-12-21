import type { HealthScope, RouteHealth } from './types.ts';
import type { CodexBarUsage, OmpCredentialUsage, UsageWindow } from './telemetry.ts';
import { modelEligibilityKey } from './model-identity.ts';
import { classifyModelId } from './policy.ts';

export interface LocalRouteState {
  scope?: HealthScope;
  cooldownUntil?: number;
  reason?: string;
  lastSuccessAt?: number;
  lastFailureAt?: number;
}

export interface RouteDescriptor {
  provider: string;
  modelId: string;
  free: boolean;
}

export interface HealthInputs {
  ompReports: OmpCredentialUsage[];
  codexbar: CodexBarUsage[];
  local?: LocalRouteState;
  reservePct: number;
  now: number;
  telemetryMaxAgeMs?: number;
}

export function resolveLocalRouteState(
  localState: Record<string, LocalRouteState | undefined>,
  provider: string,
  modelId: string,
  now: number,
): LocalRouteState | undefined {
  const key = `${provider}/${modelId}`;
  const exact = localState[key];
  let selected = exact?.cooldownUntil && exact.cooldownUntil > now ? exact : undefined;
  const identity = modelEligibilityKey(provider, modelId);
  for (const [candidateKey, state] of Object.entries(localState)) {
    if (candidateKey === key || state?.scope !== 'model' || !state.cooldownUntil || state.cooldownUntil <= now) continue;
    const separator = candidateKey.indexOf('/');
    if (separator < 0 || candidateKey.slice(0, separator) !== provider) continue;
    if (modelEligibilityKey(provider, candidateKey.slice(separator + 1)) !== identity) continue;
    if (!selected || state.cooldownUntil > (selected.cooldownUntil ?? 0)) selected = state;
  }
  return selected ?? exact;
}

function relevantWindows(report: OmpCredentialUsage, route: RouteDescriptor): UsageWindow[] {
  const families = new Set(classifyModelId(route.modelId));
  return report.windows.filter((window) => {
    if (window.shared) return true;
    if (window.tier) return families.has(window.tier.toLowerCase());
    return true;
  });
}

function isExhausted(window: UsageWindow): boolean {
  if (window.status === 'exhausted') return true;
  return typeof window.remainingFraction === 'number' && window.remainingFraction <= 0;
}

function credentialReadyAt(windows: UsageWindow[], now: number): number | undefined {
  const exhausted = windows.filter(isExhausted);
  if (!exhausted.length) return undefined;
  const resets = exhausted
    .map((w) => w.resetsAt)
    .filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > now);
  return resets.length === exhausted.length ? Math.max(...resets) : undefined;
}

interface ReportQuality {
  observed: boolean;
  usable: boolean;
  healthy: boolean;
  unknown: boolean;
  readyAt: number | undefined;
  scope?: HealthScope;
}

function reportQuality(report: OmpCredentialUsage, route: RouteDescriptor, reserveFraction: number, now: number): ReportQuality {
  const windows = relevantWindows(report, route);
  if (!windows.length) return { observed: false, usable: true, healthy: true, unknown: true, readyAt: undefined };
  const exhausted = windows.some(isExhausted);
  if (exhausted) {
    return {
      observed: true,
      usable: false,
      healthy: false,
      readyAt: credentialReadyAt(windows, now),
      unknown: false,
      scope: windows.some((window) => isExhausted(window) && window.tier) ? 'model' : 'account',
    };
  }

  const knownRemaining = windows
    .map((w) => w.remainingFraction)
    .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const statusKnown = windows.some((w) => typeof w.status === 'string' && w.status.length > 0);
  const unknown = knownRemaining.length === 0 && !statusKnown;
  const healthy = knownRemaining.length === 0 || knownRemaining.every((x) => x > reserveFraction);
  return {
    observed: !unknown,
    usable: true,
    healthy,
    unknown,
    readyAt: undefined,
    scope: windows.some((window) => window.tier) ? 'model' : 'account',
  };
}

const DEFAULT_TELEMETRY_MAX_AGE_MS = 15 * 60_000;
const TELEMETRY_CLOCK_SKEW_MS = 60_000;

function isFreshMeasurement(fetchedAt: number, now: number, maxAgeMs: number): boolean {
  return Number.isFinite(fetchedAt) && fetchedAt > 0 && fetchedAt <= now + TELEMETRY_CLOCK_SKEW_MS && now - fetchedAt <= maxAgeMs;
}

function withLocal(
  health: RouteHealth,
  local: LocalRouteState | undefined,
  now: number,
  maxAgeMs: number,
  evidenceAt: number,
): RouteHealth {
  const merged = { ...health, lastSuccessAt: local?.lastSuccessAt, lastFailureAt: local?.lastFailureAt };
  const successAt = local?.lastSuccessAt;
  if (
    merged.state === 'AVAILABLE'
    && merged.freshness !== 'FRESH'
    && typeof successAt === 'number'
    && successAt >= evidenceAt
    && isFreshMeasurement(successAt, now, maxAgeMs)
  ) {
    return { ...merged, freshness: 'FRESH' };
  }
  return merged;
}

function matchingCodexBar(provider: string, rows: CodexBarUsage[]): CodexBarUsage[] {
  return rows.filter((row) => row.provider === provider && row.telemetryAvailable);
}

function combineCodexBar(
  route: RouteDescriptor,
  rows: CodexBarUsage[],
  now: number,
  maxAgeMs: number,
  respectPaidBalance = true,
): RouteHealth | undefined {
  const matching = matchingCodexBar(route.provider, rows);
  if (!matching.length) return undefined;
  const fresh = matching.filter((row) => isFreshMeasurement(row.fetchedAt, now, maxAgeMs));
  if (!fresh.length) return { state: 'AVAILABLE', freshness: 'STALE', reason: 'stale CodexBar telemetry ignored' };
  const complete = fresh.length === matching.length;
  const walletIndependentFree = route.free && (route.provider === 'openrouter' || route.provider === 'kilo');

  if (respectPaidBalance && !route.free) {
    const balances = fresh.filter((x) => x.paidBalanceKnown).map((x) => x.paidBalanceUsd ?? 0);
    if (complete && balances.length && balances.every((balance) => balance <= 0)) {
      return { state: 'COOLDOWN', freshness: 'FRESH', scope: 'provider', reason: 'paid balance exhausted' };
    }
  }

  if (!walletIndependentFree) {
    const exhausted = fresh.filter((x) => x.exhausted);
    const usable = fresh.filter((x) => !x.exhausted);
    if (exhausted.length && !usable.length) {
      if (!complete) {
        return {
          state: 'AVAILABLE',
          freshness: 'UNKNOWN',
          scope: 'account',
          reason: 'some CodexBar credentials are exhausted; other telemetry is stale',
        };
      }
      const resets = exhausted
        .map((x) => x.blockedUntil)
        .filter((x): x is number => typeof x === 'number' && x > now);
      const balanceExhausted = exhausted.some((x) => x.exhaustionScope === 'balance');
      return {
        state: 'COOLDOWN',
        freshness: 'FRESH',
        scope: balanceExhausted ? 'provider' : 'subscription',
        cooldownUntil: resets.length === exhausted.length ? Math.min(...resets) : undefined,
        reason: balanceExhausted ? 'CodexBar prepaid balance exhausted' : 'CodexBar quota exhausted',
      };
    }
  }

  const drainingRow = fresh.find((x) => !x.exhausted && x.draining);
  if (drainingRow) {
    return {
      state: 'DRAINING',
      freshness: 'FRESH',
      scope: drainingRow.drainingScope === 'balance' ? 'provider' : 'subscription',
      reason: drainingRow.drainingScope === 'balance'
        ? 'CodexBar pace will exhaust the prepaid balance'
        : 'CodexBar pace will not last to reset',
    };
  }
  return { state: 'AVAILABLE', freshness: 'FRESH', scope: 'subscription' };
}

export function evaluateRouteHealth(route: RouteDescriptor, input: HealthInputs): RouteHealth {
  const local = input.local;
  if (local?.cooldownUntil && local.cooldownUntil > input.now) {
    return {
      state: 'COOLDOWN',
      freshness: 'FRESH',
      scope: local.scope,
      cooldownUntil: local.cooldownUntil,
      reason: local.reason ?? 'runtime cooldown',
      lastSuccessAt: local.lastSuccessAt,
      lastFailureAt: local.lastFailureAt,
    };
  }

  const maxAgeMs = input.telemetryMaxAgeMs ?? DEFAULT_TELEMETRY_MAX_AGE_MS;
  const providerReports = input.ompReports.filter((r) => r.provider === route.provider);
  const evidenceAt = Math.max(
    0,
    ...providerReports.map((report) => report.fetchedAt),
    ...input.codexbar
      .filter((row) => row.provider === route.provider && row.telemetryAvailable)
      .map((row) => row.fetchedAt),
  );
  const withEvidence = (health: RouteHealth): RouteHealth => withLocal(health, local, input.now, maxAgeMs, evidenceAt);
  const freshReports = providerReports.filter((report) => isFreshMeasurement(report.fetchedAt, input.now, maxAgeMs));
  const results = freshReports.map((report) => reportQuality(report, route, input.reservePct / 100, input.now));
  const known = results.filter((result) => result.observed);
  const modelScoped = known.length > 0 && known.every((result) => result.scope === 'model');

  if (known.length) {
    if (known.some((result) => result.usable && result.healthy)) {
      return withEvidence({ state: 'AVAILABLE', freshness: 'FRESH', scope: modelScoped ? 'model' : 'account' });
    }

    const usable = known.filter((result) => result.usable);
    if (usable.length) {
      return withEvidence({
        state: 'DRAINING',
        freshness: known.length === providerReports.length ? 'FRESH' : 'UNKNOWN',
        scope: modelScoped ? 'model' : providerReports.length === 1 ? 'account' : 'subscription',
        reason: `OMP quota within ${input.reservePct}% reserve`,
      });
    }

    if (known.length === providerReports.length) {
      const resets = known
        .map((result) => result.readyAt)
        .filter((x): x is number => typeof x === 'number' && x > input.now);
      return withEvidence({
        state: 'COOLDOWN',
        freshness: 'FRESH',
        scope: modelScoped ? 'model' : providerReports.length === 1 ? 'account' : 'subscription',
        cooldownUntil: resets.length === known.length ? Math.min(...resets) : undefined,
        reason: modelScoped ? 'OMP model-family quota exhausted' : 'OMP quota exhausted across credentials',
      });
    }

    return withEvidence({
      state: 'AVAILABLE',
      freshness: 'UNKNOWN',
      scope: modelScoped ? 'model' : 'account',
      reason: 'some credentials are exhausted; other credential telemetry is stale or incomplete',
    });
  }

  const codex = combineCodexBar(route, input.codexbar, input.now, maxAgeMs);
  if (codex) return withEvidence(codex);

  if (providerReports.length) {
    return withEvidence({
      state: 'AVAILABLE',
      freshness: freshReports.length ? 'UNKNOWN' : 'STALE',
      reason: freshReports.length ? 'OMP reports contain no capacity measurement' : 'stale OMP telemetry ignored',
    });
  }

  return withEvidence({ state: 'AVAILABLE', freshness: 'UNKNOWN', reason: 'no live quota telemetry' });
}

// These messages reject continued paid use, not merely an oversized request.
// A bare 402 or "requires more credits" is not evidence of an empty shared wallet.
export function isPaidBalanceError(message: string): boolean {
  return /\badd credits to continue\b|\binsufficient account (?:funds|balance)\b/i.test(message);
}

export function isRateOrQuotaError(message: string): boolean {
  return isPaidBalanceError(message) || /(429|rate.?limit|quota|usage.?limit|too many requests|resource exhausted|credits? exhausted|payment required|insufficient credits?)/i.test(message);
}

function retryHintMs(message: string): number | undefined {
  const match = message.match(/(?:retry\s*[- ]?after|try\s+again\s+in|reset\s+in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?)?/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = (match[2] ?? 's').toLowerCase();
  if (unit.startsWith('ms')) return value;
  if (unit === 'm' || unit.startsWith('min')) return value * 60_000;
  if (unit === 'h' || unit.startsWith('hour')) return value * 60 * 60_000;
  return value * 1000;
}

export function cooldownFromRetry(message: string, delayMs: number | undefined, now = Date.now()): LocalRouteState | undefined {
  if (!isRateOrQuotaError(message)) return undefined;
  const hinted = retryHintMs(message) ?? 0;
  const eventDelay = typeof delayMs === 'number' && delayMs > 0 ? delayMs : 0;
  const cooldownMs = Math.max(hinted, eventDelay, hinted || eventDelay ? 0 : 5 * 60_000);
  return {
    scope: 'route',
    cooldownUntil: now + cooldownMs,
    lastFailureAt: now,
    reason: message.slice(0, 240),
  };
}

// A hard "this model does not exist" rejection is catalog drift (the provider removed or
// renamed the model OMP's own catalog still lists), not a transient rate/quota condition --
// `isRateOrQuotaError` never matches it. Left unclassified it falls through to
// `state.recordFailure`, which only records `lastFailureAt` and never changes
// `evaluateRouteHealth`'s AVAILABLE verdict, so the ladder re-derives and re-announces the
// identical dead route on every fresh process forever (2026-09-19 live incident:
// `docs/investigations/multica-repeated-switch-marker.md`).
export function isPermanentModelError(message: string, modelId?: string): boolean {
  // The quoted model id sits between "model" and the verdict and has no length bound
  // (`bytedance-seed/dola-seed-2.0-pro:free` is 41 chars with quotes; ids get longer).
  // Anthropic's retired-model 404 is `{"error":{"type":"not_found_error","message":"model: <id>"}}`;
  // other not_found_error resources (files, batches) must not cool a model route.
  // OpenCode's 410 ModelDeprecated names the retired id before "has been deprecated".
  // Require that verdict directly after the id, not incidental deprecated request fields.
  if (/model\b[^\n]*?\b(does not exist|not found)|no such model|unknown model|invalid model ?id|not_found_error"[^\n]*?"message"\s*:\s*"model:|\bmodel\s+\S+\s+has been deprecated\b/i.test(message)) return true;
  const verdict = /\b(?:is (?:currently )?unavailable|is no longer available|has been (?:retired|decommissioned))(?=[.!?]|$)/i.exec(message);
  if (!verdict) return false;
  const subject = message.slice(message.lastIndexOf('\n', verdict.index) + 1, verdict.index).trim();
  if (/\bmodel(?:\s+['"`]?[\w./:-]+['"`]?)?$/i.test(subject)) return true;
  if (!modelId) return false;
  // Compare display names and ids without provider-specific family lists:
  // "Claude Sonnet 4.6" and "claude-sonnet-4-6" identify the same failed route.
  const namedModel = subject.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return namedModel === modelId.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Catalog drift does not heal in minutes: on 2026-09-19 32 of the 52 `kilo/*:free` ids in
// OMP's catalog were absent from Kilo's live gateway, at least 5 of them ranked above the
// first live free route, and Multica gives a turn 4 fresh attempts. With a 15-minute
// cooldown that is one dead turn every 15 minutes, forever. One day matches the state
// store's GC window; a re-added model is picked up again the next day.
const PERMANENT_MODEL_ERROR_COOLDOWN_MS = 24 * 60 * 60_000;

export function cooldownFromPermanentModelError(message: string, now = Date.now(), modelId?: string): LocalRouteState | undefined {
  if (!isPermanentModelError(message, modelId)) return undefined;
  return {
    scope: 'model',
    cooldownUntil: now + PERMANENT_MODEL_ERROR_COOLDOWN_MS,
    lastFailureAt: now,
    reason: message.slice(0, 240),
  };
}

/** Only failed assistant output is provider evidence; successful prose is never a verdict. */
export function providerErrorMessage(value: unknown): string {
  if (!value || typeof value !== 'object' || !('stopReason' in value) || value.stopReason !== 'error') return '';
  const message = 'errorMessage' in value && typeof value.errorMessage === 'string' ? value.errorMessage : '';
  const modelId = 'model' in value && typeof value.model === 'string' ? value.model : undefined;
  if (!('content' in value) || !Array.isArray(value.content)) return message;
  const partial = value.content
    .filter((block): block is { type: 'text'; text: string } => !!block && typeof block === 'object'
      && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('');
  const subject = partial.split(/\s+(?:is|has)\b/i, 1)[0].replace(/^model\s+/i, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const identifiesFailedModel = modelId !== undefined
    && subject === modelId.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return identifiesFailedModel && isPermanentModelError(partial, modelId) ? `${message}\n${partial}` : message;
}

/** Recognized route failures only; request-shape and native-turn protocol errors need their own repair. */
export function cooldownFromProviderError(message: string, now = Date.now(), modelId?: string): LocalRouteState | undefined {
  const known = cooldownFromPermanentModelError(message, now, modelId) ?? cooldownFromRetry(message, undefined, now);
  if (known) return known;
  if (!/\b(?:API key|access token|credential)\b[^\n]*\b(?:expired|invalid|revoked)\b|api_key_expired|stream ended without a finish reason|socket connection was closed unexpectedly|connection (?:reset|refused)|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|request timed out/i.test(message)) return undefined;
  return { scope: 'route', cooldownUntil: now + 5 * 60_000, lastFailureAt: now, reason: message.slice(0, 240) };
}
