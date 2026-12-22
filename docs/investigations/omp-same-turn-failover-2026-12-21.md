# OMP same-turn failover: source proof, patch boundary, and evidence status

Date: 2026-12-21
Upstream examined: `can1357/oh-my-pi` 19.8.7, commit `7c8a13c7e317683bcf499451597fa3747227a342`
Status: local implementation and regression verification complete; real-provider acceptance evidence is still required.

## Incident constraint

Selecting a different model in `before_agent_start`, `agent_end`, or `session_stop` only affects subsequent work. It does not satisfy the incident requirement: after Anthropic returns 429 or a withdrawn model returns 404, the current task must continue on an available route without a user `Continue`, a new session, a replacement prompt, lost tool history, or repeated completed tools.

## Why the existing public extension API is insufficient

The conclusion is not that an extension cannot call `setModel`. It is that the existing public API cannot perform that switch as a safe transaction inside OMP's native retry policy.

1. **The existing notifications are observations, not candidate inputs.** `auto_retry_start`, `auto_retry_end`, `retry_fallback_applied`, and `retry_fallback_succeeded` report decisions already made by `TurnRecovery`. They cannot supply an ordered dynamic candidate list before the decision.
2. **`setModel` is not a retry transaction.** It has no expected-current-model token, no link to the failed assistant message, no retry-budget transfer, and no atomic continuation with the native saga. An extension calling it from a notification can race credential rotation or a second continuation and can bypass native context-fit and replay checks.
3. **The native hard-error gate requires a static candidate.** In `packages/coding-agent/src/session/turn-recovery.ts`, `isHardErrorFallbackEligible` returns true only when `retryFallbackChainKeys` / `findRetryFallbackCandidates` finds a configured chain entry. A hook located only inside that walk is never reached for a 404 with an empty static chain.
4. **The safe machinery already exists inside `TurnRecovery`.** `applyRetryFallbackCandidate` resolves the model and credential, preserves attribution, switches the provider session, reconciles the request head, and emits the fallback event. `#tryRetryModelFallback` applies suppression, no-op, context-window, credential, and request-surface checks. `#applyRetryPolicy` owns retry budgets, account rotation, reset handling, backoff, failed-turn removal, and `scheduleAgentContinue`.
5. **Duplicating those mechanisms in PMR would create two owners for one turn.** That is the specific failure mode the patch avoids. PMR must advise; OMP must switch and continue.

Therefore a minimal upstream hook is required. More extension-side retries or another `setModel` call would not prove safety and could duplicate side effects.

## Minimal patch

The carried diff is in `patches/omp-retry-fallback-candidates/change.patch`. It changes four OMP source files and adds one focused test file:

- `extensibility/extensions/types.ts` defines `retry_fallback_candidates` and its result.
- `extensibility/extensions/runner.ts` dispatches the result event. The first defined result wins; `undefined` abstains. Invalid results are reported and abstain.
- `session/agent-session.ts` connects the event to the current session's extension runner, including subagent sessions.
- `session/turn-recovery.ts` requests candidates inside the existing recovery policy and passes them through the existing candidate walk.

Result semantics:

- No handler, or a handler returning `undefined`, preserves legacy static-chain and retry behavior.
- A defined candidate array is authoritative for model selection for that failure; configured static chains are not appended.
- An empty array means managed model routes are exhausted. After native account/reset recovery has had its opportunity, a retryable error terminates with `No retry fallback candidates are available.` A hard error follows the existing terminal hard-error path.
- PMR returns `undefined` in manual mode and for unrecognized request-shape errors, so manual selection and native protocol handling retain OMP's existing behavior. Recognized route/quota/model errors receive their existing cooldown scopes. A generic 404 may fail over once, but without model-specific evidence it records only the failure and does not invent a permanent model veto.

## Safety order

The patch preserves the following order:

1. OMP records the provider failure and attempts native sibling-credential rotation or confirmed reset recovery.
2. Retry/fallback admission, abort, classifier, and replay-safety gates run. Replay-unsafe committed output is not offered to the advisor.
3. The advisor returns concrete selectors and the provider's parsed `Retry-After` value is available to it.
4. OMP deduplicates resolved model identities and applies its existing suppression, no-op, offline, context-fit, effort-ceiling, credential, and request-surface checks.
5. Only OMP applies the model switch. Its existing retry saga removes or preserves the failed turn as required and schedules the continuation.

PMR does not call `setModel`, create a session, restart a prompt, or schedule a continuation from the advisor. Its candidate ranking repeatedly applies the existing `selectForTier` policy, preserving absolute class order and in-class comparators. Dated, dotted, and dashed release aliases of the failed provider/model are vetoed; economic variants remain distinct under the existing class policy, and the same model on an independent provider remains eligible. Remote-compaction holds remain in force.

## Regression evidence

RED was captured before implementation:

- OMP: four expected behavioral failures (dynamic 429, dynamic 404, authoritative empty result, subagent), while abstention and replay-safety controls passed.
- PMR: managed and subagent advisors returned no decision and the ordered-ranking module was absent; manual mode passed.

GREEN evidence against the modified OMP source:

- 11 focused tests cover 429, hard 404, authoritative exhaustion, legacy abstention, `Retry-After`, native sibling-account precedence, repeated-advice cycle suppression, completed-tool continuity, replay-unsafe output, extension-event ordering, and subagent identity.
- The completed-tool case records requests `Sonnet → Sonnet(429) → Mini`, exactly one tool execution, exactly one retained tool result, and one fallback event in the same prompt.
- 507 tests pass across the focused suite plus `agent-session-retry-fallback`, `turn-recovery-replay-unsafe`, `extensions-runner`, and `task/subagent-retry-fallback`; one existing test is skipped.
- TypeScript reports no errors in 6,341 files; focused oxlint reports no warnings or errors.
- A clean `git archive` of the base commit plus only `change.patch` passes all 11 focused tests. Source-checkout and unpacked-package application are both idempotent; unknown drift is refused.
- The reapplier has six self-contained tests covering check-only behavior, idempotence, unknown drift, partial application, version drift, and checksum mismatch.
- Five targeted mutations were rejected: disabling advice, bypassing event ordering, removing the release-alias veto, folding economic variants, and bypassing drift refusal. Restored files pass the focused tests and frozen-hash check.

PMR's focused tests prove that the advisor returns candidates without calling `setModel`, persists `Retry-After`, stays managed after OMP applies the fallback, abstains in manual mode, and advises subagents. The complete PMR suite passes 468 tests, and all 8 sanitized snapshot simulations pass. `scripts/routing-differential.ts` reports byte-identical baseline/working switches and transcript markers for Frontier, Smart, Balanced, Small, and Free. `scripts/omp-pmr-integration.test.ts` loads the real PMR factory into OMP's real extension runner and passes against both the working checkout and the clean base-plus-patch archive: managed bootstrap is followed by `primary → primary(429) → different concrete route` in one session with a matching fallback event. Install, bootstrap, and bridge-install gates pass; the Linux runs use temporary shims for the test scripts' existing macOS `date -r` and `cp -X` calls.

## Verification boundary and remaining acceptance evidence

The sandbox has no authenticated Anthropic/Codex subscription session and no installed user OMP runtime to modify. The tests above execute real OMP source with scripted provider streams; they are not real-provider evidence and must not be presented as such.

Before calling the incident resolved, an approved installation must capture sanitized evidence from a real OMP session:

1. Anthropic returns 429 while Codex has quota; the same session and turn continues on Codex without `Continue`.
2. A withdrawn model returns 404, including in a subagent, and the same task continues on an eligible route.
3. A tool completes before the provider error; its execution count remains one and its result appears once in the next provider payload.
4. Manual model selection remains manual, independent accounts rotate natively, and exhausted routes produce a readable terminal error.
5. Provider payloads, model-change events, session/turn identifiers, and tool counts are saved with credentials, account identifiers, workspace paths, and other PII removed.

Do not exhaust a real quota, burn paid routes, or run a load test merely to manufacture this evidence. Use an approved provider sandbox or an already planned real-work validation.

Upstream access for this session is read-only, and OMP's contribution rules require maintainer discussion for a behavioral change. The patch is therefore carried by PMR and is explicitly **not upstream-merged**.
