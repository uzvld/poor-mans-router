# Spec — Virtual-model routing semantics (`pmr/*`)

Status: **DRAFT for review**. Not approved for implementation.
Predecessor: `docs/design.md` §activation; supersedes the agent/modelRole-derived tier activation described there.
Input: design directive from the human partner (this session, 2026-09-19) + verified against OMP 18.2.6 binaries (`/opt/homebrew/Cellar/omp/18.2.6`).

---

## 0. Contract change in one sentence

The router **stops guessing which sessions it owns**. It owns a session if and only if the session's current model is one of five virtual selectors it registered itself; any manual selection of a concrete model is an explicit opt-out. (`pmr/smart`, between frontier and balanced, was added 2026-12-10 as an owner-approved activation-contract change; it obeys every rule below exactly like the other selectors.)

## 1. Verified platform facts (OMP 18.2.6, probed empirically 2026-09-19)

These were verified by reading the shipped binary and by live cold-start experiments (`/tmp/router-virtual-test`, fixtures inline in §10):

| # | Fact | Evidence |
|---|---|---|
| F1 | `pi.registerProvider(name, config, sourceId)` exists on the extension API and registers provider + static `models[]` into the live model registry; registration is deferred until the first registry refresh and then projected into `ctx.models.list()` / `/model` picker / `--model` resolution. | binary: `registerProvider(e,t,s)` → `pendingProviderRegistrations` → `t.registerProvider(...)` → `refreshRuntimeProviders()`; live test: `--model pmr/balanced` resolves and the TUI status shows `provider=pmr model=balanced`. |
| F2 | A runtime-registered provider that ships **static models** must pass `validateProviderConfiguration` (`sit`): `baseUrl` required, and `apiKey` (or `oauth`) required — `auth:"none"` does **not** exempt `runtime-register`. | `sit()` in binary; cold-start runs: first attempt threw `Provider router: "baseUrl" is required…`, second threw `Provider router: "apiKey" or "oauth" is required…` |
| F3 | A request that actually reaches a `pmr/*` model fails with OMP's connection error (`Unable to connect…`) and burns OMP's retry budget (we observed `auto_retry_start` with `maxAttempts:10`). | live cold-start test without mid-switch: 3 failed turns, then abort |
| F4 | `pi.setModel(modelObject)` performs the switch. Passing a **selector string** is broken in 18.2.6's extension wrapper (`runExtensionSetModel` calls `modelRegistry.getApiKey(t)` on the raw argument; a string has no `.provider` → returns `false` silently). The existing extension already does the right thing: `ctx.models.resolve(selector)` first. | binary `IUe(e,t)`; live: string → `false`, resolved object → `true` |
| F5 | `setModel` to a virtual `pmr/*` model **succeeds** when the registered provider carries a (dummy) `apiKey` — `hasConfiguredAuth` sees the runtime key. | live: switch back to `pmr/balanced` returned `true` in-process |
| F6 | `ctx.models.current()` reflects both `--model` and `pi.setModel`. | live tests |
| F7 | Cold start works: `omp --model pmr/balanced -p …` resolves the extension-registered model. The "cold start can't resolve dynamic extension models" concern was **not** observed for static `models[]` registered at extension load (registration happens before first model resolution in `-p` mode). | live cold-start matrix in §10 |

Consequence of F2+F3: the registration **must** include a syntactically valid `baseUrl` + `apiKey` that must **never be contacted**. This is a fail-open trap unless the router guarantees a switch away before any request. Mitigations in §4.

## 2. Virtual models

Exactly five, statically registered at extension load:

```text
pmr/frontier
pmr/smart
pmr/balanced
pmr/small
pmr/free
```

Provider registration (shape that passes F2):

```ts
pi.registerProvider('pmr', {
  name: 'Router (adaptive)',
  baseUrl: 'http://127.0.0.1:9',      // discard port; MUST never be contacted (see §4 guard)
  apiKey: 'not-a-key',                 // placeholder; satisfies validateProviderConfiguration
  models: [
    { id: 'frontier', name: 'PMR: Frontier', api: 'openai-completions', supportsTools: true },
    { id: 'smart', name: 'PMR: Smart', api: 'openai-completions', supportsTools: true },
    { id: 'balanced', name: 'PMR: Balanced', api: 'openai-completions', supportsTools: true },
    { id: 'small', name: 'PMR: Small', api: 'openai-completions', supportsTools: true },
    { id: 'free', name: 'PMR: Free', api: 'openai-completions', supportsTools: true },
  ],
}, 'pmr');
```

Naming is final (`pmr/*`), per partner decision: five tiers. `smart` sits between `frontier` and `balanced` — subscription rungs first (`opus-ish-sub`, `strong-flash-sub`, `sonnet-sub`, `luna-sub`), then the PAYG strong rungs (`strong-chinese`, `mistral-strong`), then the balanced tail (`best-available`, `healthy-free`) — with balanced's facet weights. A free subscription must not lose to a PAYG strong route in smart (owner decision 2026-12-10). `small` keeps its paid rungs and `free` is free-only by contract.

## 3. Routing-mode state machine

Per-session, in-memory (extension lifetime), **not persisted**:

```text
type RoutingMode = 'manual' | 'frontier' | 'smart' | 'balanced' | 'small' | 'free'
```

Transitions, evaluated on every `before_agent_start` (and on `session_start` for cold start), based **only** on `ctx.models.current()`:

| current model | prior state | new state | action |
|---|---|---|---|
| `pmr/frontier` | any | `frontier` | none yet (see below) |
| `pmr/smart` | any | `smart` | none |
| `pmr/balanced` | any | `balanced` | none |
| `pmr/small` | any | `small` | none |
| `key == lastRouterSelected` | frontier/smart/balanced/small/free | unchanged | **stay managed** (this was our own switch) |
| anything else | frontier/smart/balanced/small/free | `manual` | **do nothing, ever after** |
| anything | `manual` | `manual` | no action |
| anything | `manual` | `manual` | (only a `pmr/*` selection re-enters managed mode) |

Managed-mode routing action (per turn, unchanged from current ladder):

1. refresh telemetry (existing `refreshLive/History/Intel`);
2. `selectForTier(routes, policy.tiers[mode].classes, …)`;
3. if `selection.route.key !== currentKey`: `pi.setModel(ctx.models.resolve(selection.route.selector))`; on success set `lastRouterSelected = selection.route.key` and announce the switch (existing `announceSwitch` from BUG C work);
4. pressure message injection unchanged.

On `session_start`, if `ctx.models.current()` is a `pmr/*` model, mode is set accordingly and `lastRouterSelected = undefined`; the router switches to the concrete winner at the first `before_agent_start` (same as today's bootstrap, but triggered by explicit opt-in rather than guessed tier).

**Cold start (`--model pmr/balanced`)**: verified working in `-p` mode (F7). The first request still goes out with `current=pmr/balanced` unless the router switches **before** the first provider request. `before_agent_start` runs before the first request in a turn — same mechanism the current router already uses for its bootstrap switch (BUG C case 3b proved the switch lands before the request). The §4 guard covers the residual risk.

## 4. Fail-closed guard for the fake provider

If, for any reason, a request is about to be sent **to** `provider === 'router'` (switch failed, event ordering, host quirk), that request would hit `http://127.0.0.1:9` and fail with retries (F3). Guard:

- hook `before_provider_request`;
- if the session's current model provider is `pmr` (any `pmr/*` model; the code's `VIRTUAL_PROVIDER`): **abort the turn locally** with a clear, non-retryable error:
  `pmr: virtual model leaked to provider transport — this is a router bug; select a concrete model with /model`.
- No attempt to "fix" the request in-flight; fail closed, loud.

This converts the worst case from "burn 10 silent retries" (F3) into one immediate actionable error.

## 4a. Mid-run selection repair (BUG E, 2026-10-14)

A client may select a `pmr/*` model while a run is already in flight; Paseo's model picker does exactly this. OMP reads the session model once at the top of every agent-loop iteration, **before** the `context` and `turn_start` hooks, so a `setModel` issued from those hooks lands one request too late. Measured against a real OMP 18.10.2 run (`docs/investigations/bug-e-midrun-virtual-selection.md`), the hooks that still precede the read are `tool_result` (awaited) and `turn_end` (not awaited to completion, so it is a second line, not the primary one).

- On `tool_result` and `turn_end`, if the current model is `pmr/*`, the router runs the same routing pass as `before_agent_start` and switches to the ladder winner of that virtual mode.
- Same rules as turn start: remote-compaction hold (BUG C), `lastRouterSelected` bookkeeping, the `[omp:pmr]` switch marker, and no action while a native retry owns the model (§6).
- Only a `pmr/*` current model is ever repaired. That is the explicit opt-in (§3), so a `manual` session is never touched.
- The §4 guard is unchanged and remains the backstop for a selection that lands after the last hook, or for a repair that cannot switch.

## 5. What is deleted from the current activation path

Everything that lets the router act **without** a `pmr/*` selection:

- `tierForSession` / `tierForRole` role-based tier inference (policy.ts:23–35) — delete from activation path;
- `policy.agentTiers` — delete (may remain as purely diagnostic metadata in `/route-status` if wanted, but has **no** routing authority);
- current-model→tier guessing (`classifyModelId` used for activation) — keep `classifyModelId` only for route decoration, it already is;
- default auto-routing on plain sessions — removed; a session started with a concrete model is `manual` forever;
- bootstrapModels (if any remain in runtime wiring).

`before_agent_start` becomes: resolve mode → if `manual`, return `undefined` immediately (no telemetry refresh is even needed; skip all refresh work in manual mode).

## 6. Native fallback stays intact

`manual` means "adaptive-router doesn't switch models". It does **not** disable OMP's own retry/`modelFallback` for the active turn — that's OMP core behavior (`retry.fallbackChains`), untouched by this change. Cooldowns recorded by `auto_retry_start` handling remain per-route state used only when the router is active.

**Virtual fallback exception (2026-09-24):** an already-managed session may receive
an OMP fallback from its own last selected concrete route to a virtual `pmr/*`
role primary. During `auto_retry_start`, before the next provider request, PMR
may replace that virtual target with the original tier's concrete winner.
This does not opt a manual session in, adopt the fallback's tier, override an
intervening selection, or bypass the remote-compaction guard. Virtual models are
never routing candidates. No eligible safe target means the existing §4 abort
guard still applies; no repair is attempted inside the provider-request hook.

Empty-wallet errors from paid PAYG routes also cool the provider's known paid
routes, preserving free routes and longer cooldowns. Subscription failures and
errors about a request needing more credits remain route-scoped. Native concrete
fallbacks, credential rotation and shared settings remain untouched.

A provider's `Model <id> has been deprecated` rejection is a permanent-model
failure, using the existing 24-hour route-scoped cooldown before virtual-fallback
repair chooses again. Deprecation of request parameters, future retirement
warnings, and unrelated HTTP 410 errors do not imply a retired model.
See [the deprecated-model retry investigation](investigations/deprecated-model-retry-loop.md).

Explicit `Model is unavailable` / `model is currently unavailable` rejections
also veto the route regardless of HTTP status. A retired-model notice in a failed
assistant's partial text is used only when it identifies that failed model;
successful prose is not provider-error evidence. Recognized expired-key and
transport failures receive a temporary per-route veto without assuming every
credential on the provider is broken.

**Terminal failures:** native OMP retains all continuation ownership. PMR learns
the failed route's health in `agent_end`, but does not switch models or enqueue
another turn there or in `session_stop`. If native fallback declines recovery,
the user must continue manually; the next routing pass excludes the vetoed route.
This applies uniformly to providers without changing session activation,
manual opt-out, credential rotation or remote-compaction protection. Unknown
request-shape/native-turn protocol errors are not blindly retried.
See [the provider-error investigation](investigations/provider-error-recovery-2026-11-01.md).

A later request to require automatic cross-provider continuation inside the current turn is analyzed in [the 2026-12-21 resilience investigation](investigations/pmr-resilience-2026-12-21.md). It requires an OMP-core candidate-provider hook; this section's no-terminal-resumption contract remains unchanged until that upstream implementation and live proof land.

## 7. Multica mapping

- Frontier agent → `model: pmr/frontier`
- Smart agent → `model: pmr/smart`
- Balanced agent → `model: pmr/balanced`
- Small agent → `model: pmr/small`
- Pinned agent → `model: anthropic/claude-sonnet-5` (etc.) — no bootstrap mappings.

Cold-start requirement from Multica (`omp -p --mode json --session <file> --model X`): verified in §10 test 2.

## 8. Invariants impact

| Invariant | Impact |
|---|---|
| I1–I10 | unchanged (ladder/comparator semantics untouched) |
| I11 | still true — router only calls `pi.setModel`; it now also *registers* a provider (registration creates no session/branch) |
| I12 | unchanged — the placeholder `apiKey` is a constant, not a secret; document that it is never a real credential |

New invariants to add tests for:

- **N1**: No turn is ever routed while mode is `manual` (mutation test: delete the mode check → red).
- **N2**: `pmr/*` never reaches a provider request (§4 guard → red by removing the guard).
- **N3**: A router `setModel` sets `lastRouterSelected` and the next turn with `current == lastRouterSelected` stays in managed mode.
- **N4**: A manual change to any non-`pmr/*`, non-`lastRouterSelected` model flips mode to `manual` and the router never switches again for the session lifetime.
- **N7**: A `pmr/*` selection that lands mid-run is resolved to a concrete model at the next `tool_result` / `turn_end`, before the next provider request (§4a; mutation test: let the repair act on a non-`pmr/*` current model → the N1 mid-run test goes red). The §4 guard aborts only when no repair was possible.

## 9. Known edge cases

1. **Manual selection of the exact model the router just chose** (`current == lastRouterSelected`) is indistinguishable from our own switch — by design; it stays managed. If the user wants manual control of that concrete model they must either pick a different concrete model first or pick `pmr/*` again. Documented UX cost of origin-free detection (accepted by the directive: "без ненадёжной попытки угадать происхождение каждого model-change event").
2. **Session resume**: mode is rebuilt from `current()` at first `before_agent_start` — a session resumed onto `pmr/balanced` is managed again; resumed onto a concrete model is manual. No persistence, no stale state.
3. **`/model` to another `pmr/*` tier mid-session**: allowed; mode re-targets, `lastRouterSelected` resets.
4. **BUG C legacy sessions** (remote-compacted on openai-codex): unaffected by this change; the compaction guard from the compaction decision (`remote` removed from `compaction.methodOrder`) prevents *new* non-portable compactions; legacy sessions pinned per earlier plan.
5. **Subagents/roles**: role-based models (`modelRoles`) select concrete models — those sessions are `manual` unless the user explicitly picks `pmr/*`. Multica agents get `pmr/*` via their model field (§7).
6. **Two extensions registering `router`**: name collision — second registration replaces (per-source `registerProvider` map); not a scenario we support, `adaptive-router` is single-writer installed.

## 10. Verification performed (live, OMP 18.2.6, 2026-09-19)

| # | Test | Result |
|---|---|---|
| 1 | Extension registers `router/{frontier,balanced,small}`; `--model pmr/balanced` cold start; request reaches provider `router` | resolved ✓; request **fails with connect error to 127.0.0.1:9** after retries (proves F3, guard needed) |
| 2 | Same cold start + mid-turn `setModel(resolved openrouter model)` before first request | first request goes out as `openrouter/~deepseek/deepseek-v4-flash-latest`, native fallback chain works (`nvidia/nemotron-3-ultra…:free` answered `REAL_OK`), `switched: true` (proves F1/F4/F6, and that the switch-before-request pattern works) |
| 3 | Manual `--model openrouter/~deepseek/…` with the virtual extension loaded | normal session, no router interference (`MANUAL_OK`) |

## 11. Out of scope (unchanged)

- Compaction behavior (fixed separately: `remote` already removed from `compaction.methodOrder` in user config today; see BUG C report).
- Class ladder / policy.yml semantics.
- Deploy lock (roadmap item 2).

## 12. Open questions for the reviewer

1. **`api` for the fake models**: we register `openai-completions` (any valid api string passes validation). Alternative: omit `api` on models and set it on the provider — same result. No functional difference since the endpoint is never contacted. **Default: keep as in §2.**
2. **`route-status` in manual mode**: show "manual (opt-out)" plus last decision, or nothing? **Default proposed: show mode + reason, no route list.**
3. Should `pmr/*` appear in `/model` picker grouped/labeled (F1 says yes, they appear automatically)? No action needed — cosmetic only.
