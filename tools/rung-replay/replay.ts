// Investigation tool — differential replay for the data-derived rung order (see
// docs/investigations/finding-unclassified-model-names.md § "Prototype: rungs from a snapshot").
//
// Run from anywhere with Bun:  bun run tools/rung-replay/replay.ts
//
// Both arms of every comparison use the SAME intel snapshot; the only difference is the ladder,
// so a line that differs is caused by the rung order and nothing else. The fallback chain repeats
// the choice with the winner cooled down, which is what the order actually decides once the top
// rung has no capacity left.
//
// Snapshots default to the sanitised fixtures captured 2026-09-22. Override with:
//   PMR_MODELS, PMR_USAGE, PMR_CODEXBAR  — raw `omp models` / `omp usage` / `codexbar usage` JSON
//   PMR_INTEL                            — a Data API capture directory (benchmarks-coding.json,
//                                          benchmarks-agentic.json, classifications-task.json,
//                                          rankings-daily.json) or a single AA page payload
//   PMR_SNAPSHOT_DIR                   — bench capture dir (omp-models.json, omp-usage.json,
//                                          codexbar-usage.json, aa-intel.json + keyless sources,
//                                          blended like production currentBlend())
// Selection mirrors production per tier: routes are built with the tier's facet weights and
// selectForTier gets allowDrainingForTier + preference from extension/index.ts
// chooseForCurrentWork. The only omission is currentKey affinity (no live session here);
// it is identical for base and head, so a differing pick is caused by policy/code, not setup.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildRoutes, selectForTier, type RoutePreference } from '../../extension/ranking.ts';
import { DEFAULT_POLICY, DEFAULT_WEIGHTS } from '../../extension/policy.ts';
import { computeLadders, type ComputedLadder } from '../../extension/rungs.ts';
import { allowDrainingForTier } from '../../extension/runtime.ts';
import { blendIntel } from '../../extension/bench-blend.ts';
import { parseBenchlm } from '../../extension/bench-benchlm.ts';
import { parseEpoch } from '../../extension/bench-epoch.ts';
import { parseLmarena } from '../../extension/bench-lmarena.ts';
import { mergeOpenRouterIntel, normalizeBenchmarkRows, normalizeRankingRows, normalizeTaskClassifications } from '../../extension/openrouter-intel.ts';
import { normalizeOmpUsage, parseCodexBarRows } from '../../extension/telemetry.ts';
import type { BenchHistory } from '../../extension/bench-store.ts';
import type { IntelMap } from '../../extension/openrouter-intel.ts';
import type { OmpModelLike } from '../../extension/ranking.ts';
import type { NormalizedRoute, Tier } from '../../extension/types.ts';

interface BenchmarkRow {
  permaslug?: string;
  heuristic_openrouter_slug?: string | null;
  score?: number;
}

const FIXTURES = fileURLToPath(new URL('../../fixtures/', import.meta.url));
const SNAPSHOT_DIR = process.env.PMR_SNAPSHOT_DIR;
const MODELS_FILE = process.env.PMR_MODELS ?? (SNAPSHOT_DIR ? `${SNAPSHOT_DIR}/omp-models.json` : `${FIXTURES}live-omp-models-2026-09-22.json`);
const USAGE_FILE = process.env.PMR_USAGE ?? (SNAPSHOT_DIR ? `${SNAPSHOT_DIR}/omp-usage.json` : `${FIXTURES}live-omp-usage-2026-09-22.json`);
const CODEXBAR_FILE = process.env.PMR_CODEXBAR ?? (SNAPSHOT_DIR ? `${SNAPSHOT_DIR}/codexbar-usage.json` : `${FIXTURES}live-codexbar-2026-09-22.json`);
const INTEL_FILE = process.env.PMR_INTEL ?? (SNAPSHOT_DIR ? `${SNAPSHOT_DIR}/aa-intel.json` : `${FIXTURES}aa-bench-2026-09-22.json`);
const TIERS: Tier[] = ['frontier', 'smart', 'balanced', 'small', 'free'];

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function snapshotNow(): number {
  if (process.env.PMR_NOW) return Date.parse(process.env.PMR_NOW);
  if (SNAPSHOT_DIR) {
    try {
      const raw: unknown = readJson(USAGE_FILE);
      if (raw && typeof raw === 'object' && 'generatedAt' in raw) {
        if (typeof raw.generatedAt === 'number') return raw.generatedAt;
        if (typeof raw.generatedAt === 'string') return Date.parse(raw.generatedAt);
      }
    } catch { /* fall through to the default capture time */ }
  }
  return Date.parse('2026-09-22T22:00:00.000Z');
}
const NOW = snapshotNow();

/** Boundary read #1: `omp models --json` is `{ models: [...] }`; fields are consumed via OmpModelLike. */
function modelCatalog(raw: unknown): OmpModelLike[] {
  if (!raw || typeof raw !== 'object' || !('models' in raw) || !Array.isArray(raw.models)) {
    throw new Error(`${MODELS_FILE}: expected { models: [...] }`);
  }
  const models = raw.models;
  return models as OmpModelLike[];
}

/** Boundary read #2: the benchmark payload is `{ coding: [...], agentic: [...] }`. */
function benchmarkRows(raw: unknown, kind: 'coding' | 'agentic'): BenchmarkRow[] {
  if (!raw || typeof raw !== 'object' || !(kind in raw)) return [];
  const rows = raw[kind];
  return Array.isArray(rows) ? (rows as BenchmarkRow[]) : [];
}

/**
 * Intel from the captured Data API directory (the production shape, run through the production
 * normalisers) or from the single-file Artificial Analysis page payload.
 */
/** Blend the AA cache with the snapshot's keyless sources, exactly as production does. */
function blendSnapshotIntel(aa: IntelMap): IntelMap {
  if (!SNAPSHOT_DIR) return aa;
  try {
    const rows = (name: string): unknown[] => {
      const raw: unknown = readJson(`${SNAPSHOT_DIR}/${name}`);
      if (!raw || typeof raw !== 'object' || !('rows' in raw) || !Array.isArray(raw.rows)) return [];
      return raw.rows;
    };
    const epochDir = `${SNAPSHOT_DIR}/epoch`;
    const epoch = Object.fromEntries(
      readdirSync(epochDir).filter((n) => n.endsWith('.csv') && !n.startsWith('._')).map((n) => [n, readFileSync(`${epochDir}/${n}`, 'utf8')]),
    );
    const history: BenchHistory = {
      lmarena: [parseLmarena({
        text: { overall: rows('lmarena-text-overall.json'), coding: rows('lmarena-text-coding.json'), hard_prompts: rows('lmarena-text-hard_prompts.json') },
        agent: rows('lmarena-agent.json'),
      }, 1)],
      epoch: [parseEpoch(epoch, 1)],
      benchlm: [parseBenchlm(readJson(`${SNAPSHOT_DIR}/benchlm-leaderboard.json`), 1)],
    };
    return blendIntel(aa, history).intel;
  } catch {
    return aa; // fail open to the AA cache, like production currentBlend()
  }
}

function loadIntel(path: string): IntelMap {
  if (!statSync(path).isDirectory()) {
    const raw: unknown = readJson(path);
    // AA cache shape ({ data: IntelMap, fetchedAt }): already normalised by production.
    if (raw && typeof raw === 'object' && 'data' in raw && raw.data && typeof raw.data === 'object') {
      return blendSnapshotIntel(raw.data as IntelMap);
    }
    return intelFromPayload(raw);
  }
  return mergeOpenRouterIntel(
    normalizeBenchmarkRows(readJson(`${path}/benchmarks-coding.json`), 'coding'),
    normalizeBenchmarkRows(readJson(`${path}/benchmarks-agentic.json`), 'agentic'),
    normalizeTaskClassifications(readJson(`${path}/classifications-task.json`)),
    normalizeRankingRows(readJson(`${path}/rankings-daily.json`)),
  );
}

// The Data API normaliser (openrouter-intel.ts normalizeBenchmarkRows) stores a benchmark index
// as a 0..1 fraction keyed by the model's OpenRouter slug; this mirrors that shape.
function intelFromPayload(raw: unknown): IntelMap {
  const intel: IntelMap = {};
  for (const kind of ['coding', 'agentic'] as const) {
    for (const row of benchmarkRows(raw, kind)) {
      if (typeof row.score !== 'number') continue;
      for (const slug of [row.permaslug, row.heuristic_openrouter_slug]) {
        if (typeof slug !== 'string') continue;
        const key = slug.toLowerCase();
        intel[key] = { ...(intel[key] ?? {}), [kind]: row.score / 100 };
      }
    }
  }
  return intel;
}

const models = modelCatalog(readJson(MODELS_FILE));
const ompReports = normalizeOmpUsage(readJson(USAGE_FILE));
const codexbar = parseCodexBarRows(readJson(CODEXBAR_FILE) as unknown[]);
const intel = loadIntel(INTEL_FILE);

console.log(`snapshot: ${SNAPSHOT_DIR ?? 'default fixtures'}; now=${new Date(NOW).toISOString()}`);

// Production builds one route list per tier because each tier is scored with its own
// facet weights (extension/index.ts currentRoutes/deriveLadders). Mirror that exactly,
// and derive each tier's ladder from its own list.
const routesByTier = {} as Record<Tier, NormalizedRoute[]>; // filled for every tier by the loop below
for (const tier of TIERS) {
  const weights = DEFAULT_POLICY.weights?.[tier] ?? DEFAULT_WEIGHTS[tier] ?? DEFAULT_WEIGHTS.balanced;
  routesByTier[tier] = buildRoutes(models, { ompReports, codexbar, localState: {}, history: {}, intel, weights, reservePct: 10, now: NOW });
}
const routes = routesByTier.balanced;
const ladders = computeLadders(DEFAULT_POLICY, routesByTier);
const measured = routes.filter((route) => route.benchmarkPower !== undefined).length;

console.log(`catalog routes: ${routes.length}; snapshot slugs: ${Object.keys(intel).length}; measured routes: ${measured}`);

function tierOptions(tier: Tier): { allowDraining: boolean; preference: RoutePreference } {
  // Mirrors extension/index.ts chooseForCurrentWork (allowDrainingForTier plus the
  // per-tier preference). Production also passes currentKey affinity; replay has no
  // session, so it is omitted — the same omission for base and head.
  return {
    allowDraining: allowDrainingForTier(tier),
    preference: tier === 'small' ? 'speed' : tier === 'free' ? 'value' : 'quality',
  };
}

function chain(tierRoutes: NormalizedRoute[], order: string[], tier: Tier, steps = 6): string[] {
  const working: NormalizedRoute[] = tierRoutes.map((route) => ({ ...route }));
  const picks: string[] = [];
  for (let step = 0; step < steps; step++) {
    const pick = selectForTier(working, order, tierOptions(tier));
    if (!pick) break;
    picks.push(`${pick.route.key} [${pick.className}]`);
    const index = working.findIndex((route) => route.key === pick.route.key);
    const winner = working[index];
    if (index < 0 || winner === undefined) break;
    working[index] = { ...winner, health: { ...winner.health, state: 'COOLDOWN' } };
  }
  return picks;
}

let changedTiers = 0;
for (const tier of TIERS) {
  const shipped = DEFAULT_POLICY.tiers[tier]?.classes as string[] | undefined;
  const ladder = ladders[tier] as ComputedLadder | undefined;
  if (!shipped || !ladder) {
    console.log(`\n=== ${tier} (head-only tier: absent at base)`);
    continue;
  }
  const tierRoutes = routesByTier[tier] ?? [];
  const sameOrder = shipped.join('>') === ladder.order.join('>');
  if (!sameOrder) changedTiers += 1;
  const options = tierOptions(tier);
  const w = DEFAULT_POLICY.weights?.[tier] ?? DEFAULT_WEIGHTS[tier] ?? DEFAULT_WEIGHTS.balanced;
  console.log(`\n=== ${tier} (${ladder.source})`);
  console.log(`  weights : coding=${w.coding} agentic=${w.agentic} general=${w.general}; allowDraining=${options.allowDraining} preference=${options.preference}`);
  console.log(`  shipped : ${shipped.join(' > ')}`);
  console.log(`  computed: ${ladder.order.join(' > ')}${sameOrder ? '   (unchanged)' : ''}`);
  const powers = Object.entries(ladder.powers).sort((a, b) => b[1] - a[1]);
  console.log(`  powers  : ${powers.map(([name, power]) => `${name}=${power.toFixed(3)}`).join(' ')}`);
  console.log(`  pinned  : ${ladder.unmeasured.join(' ') || '-'}`);
  const before = chain(tierRoutes, shipped, tier);
  const after = chain(tierRoutes, ladder.order, tier);
  for (let step = 0; step < Math.max(before.length, after.length); step++) {
    const b = before[step] ?? '(none)';
    const a = after[step] ?? '(none)';
    console.log(`  fallback ${step + 1}: ${b === a ? 'same     ' : 'DIFFERENT'} | before ${b} | after ${a}`);
  }
}

console.log(`\ntiers whose ladder changed: ${changedTiers} of ${TIERS.length}`);
