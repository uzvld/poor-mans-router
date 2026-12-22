import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import adaptiveRouter from '../index.ts';
import { RouterStateStore } from '../state.ts';

const sonnet = { provider: 'anthropic', id: 'claude-sonnet-5', cost: { input: 2, output: 10 } };
const kiloFree = { provider: 'kilo', id: 'deepseek/deepseek-v4-flash-0731:free', cost: { input: 0, output: 0 } };
const virtualBalanced = { provider: 'pmr', id: 'balanced', cost: { input: 0, output: 0 } };
let harnessId = 0;

function harness(currentModel: unknown, agentKind = 'main') {
  const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any>>>();
  const setModelCalls: unknown[] = [];
  const statePath = join(tmpdir(), `pmr-failover-${process.pid}-${++harnessId}.json`);
  rmSync(statePath, { force: true });
  let current = currentModel;
  const models = [sonnet, kiloFree, virtualBalanced];
  const pi: any = {
    setLabel() {},
    on(name: string, handler: (event: any, ctx: any) => Promise<any>) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand() {},
    registerProvider() {},
    async exec() { return { code: 1, stdout: '', stderr: '' }; },
    async setModel(model: unknown) {
      setModelCalls.push(model);
      current = model;
      return true;
    },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const ctx: any = {
    agent: { kind: agentKind, id: agentKind, name: agentKind, depth: agentKind === 'sub' ? 1 : 0 },
    models: {
      list: () => models,
      current: () => current,
      resolve: (selector: string) => models.find((model) => `${model.provider}/${model.id}` === selector),
    },
    sessionManager: { getBranch: () => [{ type: 'session_init' }], getSessionId: () => 'failover-test' },
    setTimeout() {},
    setInterval() {},
    modelRegistry: { getApiKeyForProvider: async () => undefined },
    ui: { notify() {} },
  };
  process.env.PMR_STATE_FILE = statePath;
  adaptiveRouter(pi);
  return {
    handlers,
    ctx,
    setModelCalls,
    statePath,
    setCurrent(model: unknown) { current = model; },
    async emit(name: string, event: any = {}) {
      const results = [];
      for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
      return results;
    },
  };
}

async function bootstrapManaged(h: ReturnType<typeof harness>): Promise<void> {
  await h.emit('session_start');
  await h.emit('before_agent_start');
  assert.equal(h.setModelCalls.length, 1);
  assert.equal((h.setModelCalls[0] as any).id, kiloFree.id);
}

test('managed failover advises OMP without switching models itself and stays managed after OMP applies it', async () => {
  const h = harness(virtualBalanced);
  await bootstrapManaged(h);
  const before = Date.now();
  const [decision] = await h.emit('retry_fallback_candidates', {
    currentModel: 'kilo/deepseek/deepseek-v4-flash-0731:free',
    errorMessage: '429 rate limit retry-after=60s',
    errorStatus: 429,
    retryAfterMs: 60_000,
  });
  assert.deepEqual(decision, { candidates: ['anthropic/claude-sonnet-5'] });
  assert.equal(h.setModelCalls.length, 1, 'the advisor must not call setModel');
  const store = new RouterStateStore(h.statePath);
  store.load();
  const cooldown = store.get('kilo/deepseek/deepseek-v4-flash-0731:free')?.cooldownUntil ?? 0;
  assert.ok(cooldown >= before + 60_000, 'Retry-After must be persisted');

  h.setCurrent(sonnet);
  await h.emit('retry_fallback_applied', {
    from: 'kilo/deepseek/deepseek-v4-flash-0731:free',
    to: 'anthropic/claude-sonnet-5',
  });
  const [exhausted] = await h.emit('retry_fallback_candidates', {
    currentModel: 'anthropic/claude-sonnet-5',
    errorMessage: '429 quota exhausted',
    errorStatus: 429,
  });
  assert.deepEqual(exhausted, { candidates: [] }, 'OMP ownership must not flip the session to manual');
  assert.equal(h.setModelCalls.length, 1);
});

test('manual mode abstains and leaves model selection untouched', async () => {
  const h = harness(sonnet);
  await h.emit('session_start');
  const [decision] = await h.emit('retry_fallback_candidates', {
    currentModel: 'anthropic/claude-sonnet-5',
    errorMessage: '429 quota exhausted',
    errorStatus: 429,
  });
  assert.equal(decision, undefined);
  assert.equal(h.setModelCalls.length, 0);
});

test('managed mode abstains on unrecognized request-shape errors', async () => {
  const h = harness(virtualBalanced);
  await bootstrapManaged(h);
  const [decision] = await h.emit('retry_fallback_candidates', {
    currentModel: 'kilo/deepseek/deepseek-v4-flash-0731:free',
    errorMessage: '400 invalid argument: request schema is unsupported',
    errorStatus: 400,
  });
  assert.equal(decision, undefined);
  assert.equal(h.setModelCalls.length, 1);
});

test('a generic 404 fails over once without inventing a permanent model veto', async () => {
  const h = harness(virtualBalanced);
  await bootstrapManaged(h);
  const [decision] = await h.emit('retry_fallback_candidates', {
    currentModel: 'kilo/deepseek/deepseek-v4-flash-0731:free',
    errorMessage: 'Not Found',
    errorStatus: 404,
  });
  assert.deepEqual(decision, { candidates: ['anthropic/claude-sonnet-5'] });
  const store = new RouterStateStore(h.statePath);
  store.load();
  const failed = store.get('kilo/deepseek/deepseek-v4-flash-0731:free');
  assert.equal(failed?.cooldownUntil, undefined);
  assert.equal(typeof failed?.lastFailureAt, 'number');
});

test('subagent sessions receive the same managed failover advice', async () => {
  const h = harness(virtualBalanced, 'sub');
  await bootstrapManaged(h);
  const [decision] = await h.emit('retry_fallback_candidates', {
    currentModel: 'kilo/deepseek/deepseek-v4-flash-0731:free',
    errorMessage: '404 model not found',
    errorStatus: 404,
  });
  assert.deepEqual(decision, { candidates: ['anthropic/claude-sonnet-5'] });
  assert.equal(h.setModelCalls.length, 1);
});
