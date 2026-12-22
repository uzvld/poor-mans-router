import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import current from '../extension/index.ts';
import { RouterStateStore } from '../extension/state.ts';
import { normalizeOmpUsage, parseCodexBarRows } from '../extension/telemetry.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const baselineRoot = process.env.PMR_BASELINE_ROOT;
if (!baselineRoot) throw new Error('PMR_BASELINE_ROOT must point to an archived baseline checkout');
const { default: baseline } = await import(pathToFileURL(join(baselineRoot, 'extension/index.ts')).href);
const read = (name: string) => JSON.parse(readFileSync(join(root, 'fixtures', name), 'utf8'));
const models = read('models.json').models;
const modes = ['frontier', 'smart', 'balanced', 'small', 'free'] as const;
const virtual = modes.map((id) => ({ provider: 'pmr', id, cost: {} }));
const now = Date.now();
const raw = read('omp-usage.json');
raw.generatedAt = now;
const reports = normalizeOmpUsage(raw).map((row) => ({ ...row, fetchedAt: now }));
const codexbar = parseCodexBarRows(read('codexbar-usage.json')).map((row) => ({ ...row, fetchedAt: now }));
const scratch = mkdtempSync(join(tmpdir(), 'pmr-routing-differential-'));

async function run(factory: any, mode: string, statePath: string) {
  const store = new RouterStateStore(statePath);
  store.saveTelemetry({ ompReports: reports, codexbar }, now);
  store.save();
  process.env.PMR_STATE_FILE = statePath;
  const handlers = new Map<string, Function[]>();
  const switches: string[] = [];
  const notices: string[] = [];
  let active: any = virtual.find((model) => model.id === mode);
  const pi: any = {
    setLabel() {},
    on(name: string, handler: Function) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand() {},
    registerProvider() {},
    async exec() { return { code: 1, stdout: '', stderr: '' }; },
    async setModel(model: any) {
      active = model;
      switches.push(`${model.provider}/${model.id}`);
      return true;
    },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const ctx: any = {
    models: {
      list: () => [...models, ...virtual],
      current: () => active,
      resolve: (selector: string) => [...models, ...virtual].find((model) =>
        model.selector === selector || `${model.provider}/${model.id}` === selector),
    },
    sessionManager: { getBranch: () => [], getSessionId: () => `diff-${mode}` },
    setTimeout() {},
    setInterval() {},
    modelRegistry: { getApiKeyForProvider: async () => undefined },
    ui: { notify(text: string) { notices.push(text); } },
  };
  factory(pi);
  for (const handler of handlers.get('session_start') ?? []) await handler({}, ctx);
  for (const handler of handlers.get('before_agent_start') ?? []) await handler({}, ctx);
  return { mode, switches, notices };
}

try {
  for (const mode of modes) {
    const before = await run(baseline, mode, join(scratch, `before-${mode}.json`));
    const after = await run(current, mode, join(scratch, `after-${mode}.json`));
    const identical = JSON.stringify(before) === JSON.stringify(after);
    console.log(JSON.stringify({ mode, identical, before, after }));
    if (!identical) process.exitCode = 1;
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
