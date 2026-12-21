import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { LocalRouteState } from './health.ts';
import { boundIntelCache, mergeIntelCache, type IntelCache } from './openrouter-intel.ts';

interface StoredRouteState extends LocalRouteState {
  updatedAt?: number;
}

/**
 * Telemetry is cached on disk because Multica spawns a fresh OMP process per run:
 * an in-memory cache is always cold there, and the first turn must not wait for
 * `omp usage` plus the CodexBar CLI (~30 s observed) before routing.
 */
export interface TelemetrySnapshot {
  ompReports: unknown[];
  codexbar: unknown[];
}

interface PersistedState {
  routes: Record<string, StoredRouteState>;
  telemetry?: TelemetrySnapshot & { fetchedAt: number };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isIntelCache(value: unknown): value is IntelCache {
  if (!isPlainObject(value) || !isPlainObject(value.data)) return false;
  return typeof value.fetchedAt === 'number' && typeof value.lastAttemptAt === 'number'
    && (value.blockedUntil === undefined || typeof value.blockedUntil === 'number')
    && Object.values(value.data).every(isPlainObject);
}

/** A claim older than this belongs to a process that died mid-refresh (the five requests time out at 10 s). */
const CLAIM_STALE_MS = 60_000;

export function sharedLockPath(filename: string, namespace: string): string {
  const hash = createHash('sha256').update(filename).digest('hex').slice(0, 16);
  return path.join('/tmp', `pmr-${namespace}-${hash}.lock`);
}

export function claimFile(lock: string, now = Date.now(), failOpen = true): (() => void) | undefined {
  const token = `${process.pid}.${randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(lock, token, { flag: 'wx' });
        return () => {
          try {
            if (fs.readFileSync(lock, 'utf8') === token) fs.rmSync(lock, { force: true });
          } catch {}
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      let ageMs: number;
      try {
        ageMs = now - fs.statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      if (ageMs < CLAIM_STALE_MS) return undefined;
      fs.rmSync(lock, { force: true });
    }
    return undefined;
  } catch {
    return failOpen ? () => {} : undefined;
  }
}

export function claimFileBlocking(lock: string, timeoutMs = 65_000): (() => void) | undefined {
  const startedAt = Date.now();
  const waitArray = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const release = claimFile(lock, Date.now(), false);
    if (release) return release;
    if (Date.now() - startedAt >= timeoutMs) return undefined;
    Atomics.wait(waitArray, 0, 0, 5);
  }
}

/**
 * The OpenRouter Data API snapshot and its rate-limit block, shared by every OMP process on the
 * machine: the budget (500 requests/day) belongs to the account, not the process.
 *
 * Kept out of `state.json` on purpose. A long-lived `omp --mode rpc-ui` process keeps the code it
 * started with and rewrites `state.json` with only the fields that code knows (install.sh warns
 * about it), so an intel field there was erased within minutes of the 2026-10-09 install. This
 * file is written by intel-aware code only.
 */
export class IntelStore {
  constructor(private readonly filename: string) {}

  /** The sibling of a state file: `state.json` → `state.intel.json`. */
  static besideStateFile(stateFile: string): IntelStore {
    return new IntelStore(`${stateFile.replace(/\.json$/, '')}.intel.json`);
  }

  read(now = Date.now()): IntelCache | undefined {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
      return isIntelCache(raw) ? boundIntelCache(raw, now) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Merge with what a peer wrote since (newer snapshot, latest attempt, latest block) and replace
   * atomically. Read-merge-rename is not one atomic step; refreshes hold `claim()` around it, which
   * is what keeps two writers from racing.
   */
  save(cache: IntelCache, now = Date.now()): IntelCache {
    const disk = this.read(now);
    const merged = boundIntelCache(disk ? mergeIntelCache(cache, disk) : cache, now);
    fs.mkdirSync(path.dirname(this.filename), { recursive: true });
    const tmp = `${this.filename}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged));
    try {
      fs.renameSync(tmp, this.filename);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    return merged;
  }

  /**
   * Machine-wide right to spend one refresh: an exclusive-create lock file, the same idea as the
   * deploy lock. Returns the release function, or `undefined` while a live peer holds it. A peer
   * that read the file before this process's attempt landed would otherwise refetch in the same
   * tick (measured: three processes, 12 requests). Age comes from the lock's mtime, not its content,
   * so a peer caught between creating and writing it still counts as live. A lock that cannot be
   * used at all never throws: the refresh goes ahead unshared rather than not at all.
   *
   * The lock carries an owner token and a release removes only its own lock: a holder that stalled
   * past the stale age (sleep, SIGSTOP) must not delete the lock of the peer that reclaimed it.
   * Two peers reclaiming the same stale lock can still both get in; the re-check under the claim
   * (the stalled holder persisted its attempt first) is what keeps that from spending twice.
   */
  claim(now = Date.now()): (() => void) | undefined {
    return claimFile(`${this.filename}.lock`, now);
  }
}

function stampOf(state: StoredRouteState): number {
  return state.updatedAt ?? state.lastFailureAt ?? state.lastSuccessAt ?? 0;
}

type StoredTelemetry = TelemetrySnapshot & { fetchedAt: number };

function mergeRouteStates(ours: StoredRouteState | undefined, theirs: StoredRouteState | undefined, now: number): StoredRouteState | undefined {
  if (!ours) return theirs;
  if (!theirs) return ours;
  const newer = stampOf(theirs) > stampOf(ours) ? theirs : ours;
  const older = newer === ours ? theirs : ours;
  const merged = { ...older, ...newer };
  const olderActive = older.cooldownUntil !== undefined && older.cooldownUntil > now;
  const newerHasCooldown = newer.cooldownUntil !== undefined;
  const olderModelVeto = olderActive && older.scope === 'model';
  const newerModelVeto = newerHasCooldown && newer.scope === 'model';
  if (olderActive && (!newerHasCooldown || (olderModelVeto && !newerModelVeto))) {
    merged.cooldownUntil = older.cooldownUntil;
    merged.reason = older.reason ?? merged.reason;
    merged.scope = older.scope ?? merged.scope;
  }
  return merged;
}

function telemetryTime(row: Record<string, unknown>): number {
  return typeof row.fetchedAt === 'number' && Number.isFinite(row.fetchedAt) ? row.fetchedAt : 0;
}

function mergeTelemetryRows(ours: unknown[], theirs: unknown[], kind: 'omp' | 'codexbar', preferTheirs: boolean): unknown[] {
  const rows = preferTheirs ? [...ours, ...theirs] : [...theirs, ...ours];
  const merged = new Map<string, unknown>();
  let invalid = 0;
  for (const value of rows) {
    if (!isPlainObject(value)) {
      merged.set(`invalid:${kind}:${invalid++}`, value);
      continue;
    }
    const provider = typeof value.provider === 'string' ? value.provider : '';
    const credential = kind === 'omp' && typeof value.credentialKey === 'string' ? value.credentialKey : '';
    if (!provider || (kind === 'omp' && !credential)) {
      merged.set(`invalid:${kind}:${invalid++}`, value);
      continue;
    }
    const key = `${kind}:${provider}:${credential}`;
    const existing = merged.get(key);
    if (!existing || !isPlainObject(existing)) {
      merged.set(key, value);
      continue;
    }
    const existingAvailable = kind === 'omp' || existing.telemetryAvailable === true;
    const candidateAvailable = kind === 'omp' || value.telemetryAvailable === true;
    if (candidateAvailable !== existingAvailable) {
      if (candidateAvailable) merged.set(key, value);
      continue;
    }
    if (telemetryTime(value) >= telemetryTime(existing)) merged.set(key, value);
  }
  return [...merged.values()];
}

function mergeTelemetrySnapshots(ours: StoredTelemetry | undefined, theirs: StoredTelemetry | undefined): StoredTelemetry | undefined {
  if (!ours) return theirs;
  if (!theirs) return ours;
  const preferTheirs = theirs.fetchedAt >= ours.fetchedAt;
  return {
    ompReports: mergeTelemetryRows(ours.ompReports, theirs.ompReports, 'omp', preferTheirs),
    codexbar: mergeTelemetryRows(ours.codexbar, theirs.codexbar, 'codexbar', preferTheirs),
    fetchedAt: Math.max(ours.fetchedAt, theirs.fetchedAt),
  };
}

export class RouterStateStore {
  private routes: Record<string, StoredRouteState> = {};
  private telemetrySnapshot: (TelemetrySnapshot & { fetchedAt: number }) | undefined;
  private readonly filename: string;
  private readonly lockFile: string;
  // Remembered so `save()` can re-apply the sweep after merging: a key this process already
  // collected must not be resurrected from a peer's older on-disk copy.
  private gc: { currentRoutes: Set<string>; maxAgeMs: number } | undefined;

  constructor(filename: string) {
    this.filename = filename;
    this.lockFile = sharedLockPath(filename, 'state');
  }

  private read(): PersistedState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
      const routes = raw && typeof raw.routes === 'object' && raw.routes ? raw.routes : {};
      const cached = raw?.telemetry;
      const telemetry = cached && typeof cached.fetchedAt === 'number'
        && Array.isArray(cached.ompReports) && Array.isArray(cached.codexbar)
        ? cached
        : undefined;
      return telemetry ? { routes, telemetry } : { routes };
    } catch {
      return { routes: {} };
    }
  }

  load(): void {
    const disk = this.read();
    this.routes = disk.routes;
    this.telemetrySnapshot = disk.telemetry;
  }

  /**
   * Every OMP process on the machine shares this file -- the fresh one Multica spawns per
   * attempt and any long-lived interactive session -- and each loaded it once at
   * session_start. Writing the in-memory map back verbatim lets the stalest process erase
   * whatever its peers recorded since (a cooldown, most damagingly). Merge per route
   * instead, newest record wins; same for the telemetry snapshot.
   */
  save(): void {
    const release = claimFileBlocking(this.lockFile);
    if (!release) throw new Error('Timed out waiting for the router state lock');
    try {
      const disk = this.read();
      const now = Date.now();
      for (const [key, theirs] of Object.entries(disk.routes)) {
        const merged = mergeRouteStates(this.routes[key], theirs, now);
        if (merged) this.routes[key] = merged;
      }
      this.telemetrySnapshot = mergeTelemetrySnapshots(this.telemetrySnapshot, disk.telemetry);
      if (this.gc) this.sweep(this.gc.currentRoutes, now, this.gc.maxAgeMs);

      fs.mkdirSync(path.dirname(this.filename), { recursive: true });
      // Multiple OMP processes share this file. A fixed `.tmp` lets one process rename another
      // process's temp file and makes the loser throw ENOENT, dropping fresh telemetry entirely.
      // Unique temp names preserve atomic rename while allowing concurrent writers to merge the
      // current on-disk snapshot independently.
      const tmp = `${this.filename}.${process.pid}.${randomUUID()}.tmp`;
      const state: PersistedState = { routes: this.routes };
      if (this.telemetrySnapshot) state.telemetry = this.telemetrySnapshot;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, this.filename);
    } finally {
      release();
    }
  }

  saveTelemetry(snapshot: TelemetrySnapshot, now = Date.now()): void {
    this.telemetrySnapshot = { ompReports: snapshot.ompReports, codexbar: snapshot.codexbar, fetchedAt: now };
  }

  /** Last-known telemetry with its original age, or `undefined` once too old to act on. */
  telemetry(now = Date.now(), maxAgeMs = 15 * 60_000): (TelemetrySnapshot & { fetchedAt: number }) | undefined {
    const cached = this.telemetrySnapshot;
    if (!cached || cached.fetchedAt > now + 60_000 || now - cached.fetchedAt > maxAgeMs) return undefined;
    return { ompReports: cached.ompReports, codexbar: cached.codexbar, fetchedAt: cached.fetchedAt };
  }

  get(routeKey: string): StoredRouteState | undefined {
    return this.routes[routeKey];
  }

  snapshot(): Record<string, StoredRouteState> {
    return { ...this.routes };
  }

  markCooldown(routeKey: string, cooldownUntil: number, reason: string, now = Date.now(), scope?: LocalRouteState['scope']): void {
    const current = this.routes[routeKey] ?? {};
    this.routes[routeKey] = {
      ...current,
      scope: scope ?? current.scope,
      cooldownUntil,
      reason: reason.slice(0, 240),
      lastFailureAt: now,
      updatedAt: now,
    };
  }

  recordFailure(routeKey: string, now = Date.now()): void {
    const current = this.routes[routeKey] ?? {};
    this.routes[routeKey] = { ...current, lastFailureAt: now, updatedAt: now };
  }

  recordSuccess(routeKey: string, now = Date.now()): void {
    const current = this.routes[routeKey] ?? {};
    this.routes[routeKey] = { ...current, lastSuccessAt: now, updatedAt: now };
  }

  clearExpired(now = Date.now()): void {
    for (const [key, state] of Object.entries(this.routes)) {
      if (state.cooldownUntil && state.cooldownUntil <= now) {
        const { cooldownUntil: _c, reason: _r, scope: _s, ...rest } = state;
        this.routes[key] = { ...rest, updatedAt: now };
      }
    }
  }

  garbageCollect(currentRoutes: Set<string>, now = Date.now(), maxAgeMs = 24 * 60 * 60_000): void {
    this.gc = { currentRoutes, maxAgeMs };
    this.sweep(currentRoutes, now, maxAgeMs);
  }

  private sweep(currentRoutes: Set<string>, now: number, maxAgeMs: number): void {
    for (const [key, state] of Object.entries(this.routes)) {
      if (currentRoutes.has(key)) continue;
      if (now - stampOf(state) > maxAgeMs) delete this.routes[key];
    }
  }
}
