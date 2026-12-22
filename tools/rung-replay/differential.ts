import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const root = process.env.PMR_ROOT ?? process.cwd();
const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
const { buildRoutes, selectForTier } = await load('extension/ranking.ts');
const { DEFAULT_POLICY, DEFAULT_WEIGHTS } = await load('extension/policy.ts');
const { allowDrainingForTier } = await load('extension/runtime.ts');
const { normalizeOmpUsage, parseCodexBarRows } = await load('extension/telemetry.ts');
const read = (name: string) => JSON.parse(readFileSync(path.join(root, 'fixtures', name), 'utf8'));
const models = read('live-omp-models-2026-09-22.json').models;
const rawUsage = read('live-omp-usage-2026-09-22.json');
const ompReports = normalizeOmpUsage(rawUsage);
const codexbar = parseCodexBarRows(read('live-codexbar-2026-09-22.json'));
const intel = read('bench-2026-10-30/aa-intel.json').data;
const snapshotNow = Math.max(
  rawUsage.generatedAt,
  ...ompReports.map((report) => report.fetchedAt),
  ...codexbar.filter((row) => row.telemetryAvailable).map((row) => row.fetchedAt),
);
const now = process.env.PMR_NOW ? Date.parse(process.env.PMR_NOW) : snapshotNow;
const tiers = ['frontier', 'smart', 'balanced', 'small', 'free'];

for (const tier of tiers) {
  const routes = buildRoutes(models, {
    ompReports,
    codexbar,
    localState: {},
    history: {},
    intel,
    weights: DEFAULT_WEIGHTS[tier],
    reservePct: 10,
    now,
  });
  const options = {
    allowDraining: allowDrainingForTier(tier),
    preference: tier === 'small' ? 'speed' : tier === 'free' ? 'value' : 'quality',
  };
  const full = selectForTier(routes, DEFAULT_POLICY.tiers[tier].classes, options);
  console.log(`FULL ${tier} ${full?.route.key ?? '(none)'} [${full?.className ?? '(none)'}]`);
  for (const className of DEFAULT_POLICY.tiers[tier].classes) {
    const selection = selectForTier(routes, [className], options);
    console.log(`CLASS ${tier} ${className} ${selection?.route.key ?? '(none)'}`);
  }
  const health = routes.map((route) => `${route.key}=${route.health.state}/${route.health.freshness}`).sort().join('\n');
  console.log(`HEALTH ${tier} ${routes.length} ${createHash('sha256').update(health).digest('hex')}`);
}
