import { afterAll, beforeAll, expect, it } from 'bun:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import adaptiveRouter from '../extension/index.ts';

const ompRoot = process.env.OMP_CHECKOUT;
const importOmp = (path: string) => import(pathToFileURL(join(ompRoot!, path)).href);
const modules = ompRoot ? await Promise.all([
  importOmp('packages/coding-agent/test/helpers/retry-fallback-harness.ts'),
  importOmp('packages/coding-agent/src/extensibility/extensions/loader.ts'),
  importOmp('packages/coding-agent/src/extensibility/extensions/runner.ts'),
  importOmp('packages/coding-agent/src/modes/runtime-init.ts'),
  importOmp('packages/coding-agent/src/session/session-manager.ts'),
  importOmp('packages/coding-agent/src/utils/event-bus.ts'),
]) : undefined;
const [harness, loader, runner, runtimeInit, sessionManager, eventBus] = modules ?? [];
const h = harness?.useRetryFallbackHarness();
const testCase = h ? it : it.skip;
let originalFetch: typeof fetch | undefined;

beforeAll(() => {
  if (!modules) return;
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network disabled for integration test'); };
});

afterAll(() => {
  if (originalFetch) globalThis.fetch = originalFetch;
});

testCase('real PMR factory advises the real OMP runner through a same-session 429 failover', async () => {
  const previousState = process.env.PMR_STATE_FILE;
  process.env.PMR_STATE_FILE = join(h.tempDir.path(), 'pmr-integration-state.json');
  try {
    const manager = sessionManager.SessionManager.inMemory();
    const runtime = new loader.ExtensionRuntime();
    const extension = await loader.loadExtensionFromFactory(
      (pi: any) => {
        const wrapped = new Proxy(pi, {
          get(target: any, property: string) {
            if (property === 'exec') return async () => ({ code: 1, stdout: '', stderr: '' });
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        adaptiveRouter(wrapped);
      },
      h.tempDir.path(),
      new eventBus.EventBus(),
      runtime,
      'pmr-integration',
    );
    for (const registration of runtime.pendingProviderRegistrations.splice(0)) {
      h.registry.registerProvider(registration.name, registration.config, registration.sourceId);
    }
    const virtual = h.registry.find('pmr', 'balanced');
    expect(virtual).toBeDefined();
    const extensionRunner = new runner.ExtensionRunner(
      [extension], runtime, h.tempDir.path(), manager, h.registry,
    );
    let failure: string | undefined;
    const run = h.fallback({
      model: virtual,
      respond: (model: any) => {
        if (failure === harness.sel(model)) {
          failure = undefined;
          return { throw: '429 usage_limit_reached' };
        }
        return { content: ['ok'] };
      },
      session: { sessionManager: manager, extensionRunner },
    });
    await runtimeInit.initializeExtensions(run.session, {
      reportSendError: (_action: string, error: Error) => { throw error; },
      reportRuntimeError: (error: any) => { throw new Error(error.error); },
    });

    await harness.turn(run.session, 'Bootstrap managed routing');
    const primary = harness.sel(run.session.model!);
    const sessionId = run.session.sessionManager.getSessionId();
    failure = primary;
    await harness.turn(run.session, 'Fail over inside this turn');
    const secondary = harness.sel(run.session.model!);

    expect(primary).not.toBe('pmr/balanced');
    expect(run.requested).toEqual([primary, primary, secondary]);
    expect(secondary).not.toBe(primary);
    expect(secondary.startsWith('pmr/')).toBe(false);
    expect(run.session.sessionManager.getSessionId()).toBe(sessionId);
    expect(run.events('retry_fallback_applied')).toMatchObject([{ from: primary, to: secondary }]);
    expect(harness.lastAssistant(run.session).stopReason).toBe('stop');
  } finally {
    if (previousState === undefined) delete process.env.PMR_STATE_FILE;
    else process.env.PMR_STATE_FILE = previousState;
  }
}, 30_000);
