# PMR resilience, catalog eligibility, and quota freshness (2026-12-21)

## Status

This report covers one combined PMR change. Implemented and locally verified are the catalog-alias veto, per-report freshness, family/account/subscription/provider scopes, cross-process state merging, CodexBar degradation, and fresh-versus-unknown eligibility within each class. Automatic continuation after a terminal provider error, a provider-native lifecycle catalog, and static generation floors are **not implemented**. The first two require the upstream decisions and work in §7 and §8; no static floors are proposed.

No live OMP session, launchctl service, or real CodexBar endpoint was available in the orchestrator sandbox. No independent subagent was available either. The review described below is a self-review, not independent review.

## Incident reproduced with sanitized data

The supplied incident contained three Sonnet 429 responses followed by two Sonnet 4.5 404 responses, while Codex and Kimi still had subscription capacity. The local reproduction uses only synthetic routes and timestamps:

| Route | Injected state | Required result |
| --- | --- | --- |
| `anthropic/claude-sonnet-5-5` | route-scoped 429 cooldown | excluded |
| `anthropic/claude-sonnet-5` | route-scoped 429 cooldown | excluded |
| `anthropic/claude-sonnet-4-6` | route-scoped 429 cooldown | excluded; 429 is not proof of retirement |
| `anthropic/claude-sonnet-4-5-20250929` | permanent model 404 | excluded |
| `anthropic/claude-sonnet-4-5` | undated alias of the retired route | excluded through the same provider-scoped model identity |
| `openai-codex/gpt-5.6-luna` | healthy subscription | selected |

Before the fix, the selection was `anthropic/claude-sonnet-4-5`. After the fix it is `openai-codex/gpt-5.6-luna`. The regression is `extension/tests/model-eligibility.test.ts` → `the sanitized incident cannot retry a retired model through its dated alias`.

The two referenced external diagnostic documents were not present in the sandbox, so this is a synthetic reproduction of the supplied table, not a claim that the original private logs were inspected.

## Root causes and implemented fixes

| Layer | Demonstrated cause | Fix boundary |
| --- | --- | --- |
| Catalog eligibility | Permanent vetoes were stored only under the exact `provider/model` key. Dated, undated, dotted, and dashed identifiers could retry the same retired model. | `model-identity.ts` defines a provider-scoped eligibility identity. Only permanent model failures propagate across release aliases. Economic variants, distinct SKUs, other providers, and route-scoped quota cooldowns do not propagate. Ranking still decides order only among eligible routes. |
| Generation policy | `sonnet` classification determined membership, while generation only affected comparison. No evidence justified a universal age blacklist. | No numeric floor was added. Dynamic fresh/unknown eligibility is implemented; the provider-native lifecycle catalog remains a separate proposal in §7. |
| OMP freshness | `evaluateRouteHealth` ignored every report's `fetchedAt`; normalization invented `Date.now()` when the source timestamp was absent. | Each report is evaluated independently with a 15-minute TTL and 60-second clock-skew allowance. Missing timestamps remain unknown (`0`), never fresh. |
| Cache freshness | Snapshot `observedAt` could make an old measurement look new in status and refresh decisions. | Collection time and measurement time are separate. Cache reload and `/route-status` use the original row timestamps. Per-account telemetry merges by measurement time, not by the latest cache write. |
| Account scopes | One healthy report could mask every other report regardless of age; one exhausted account could be collapsed into a provider verdict. | A fresh healthy account keeps the route available. All known accounts must be exhausted for a hard subscription cooldown. Incomplete or stale sibling data produces fail-open `UNKNOWN`, not a fabricated fresh verdict. Local runtime failures remain a hard veto. |
| Model scopes | `modelTier()` recognized only `fable`; equivalent Sonnet, Opus, Astra, and other family windows were ignored. | Relevant windows now use the existing provider-agnostic `classifyModelId()` tags. Health records `model`, `account`, `subscription`, `provider`, or honest route-local `route` scope. |
| Reset handling | A cooldown deadline could be computed even when only some exhausted accounts had a confirmed reset. | A deadline is emitted only when every exhausted account has a future reset. Otherwise the cooldown has no invented deadline. Fresh post-reset telemetry makes the route available again. |
| Parallel state | Read-merge-rename was not serialized. A newer success from a stale process could erase an active cooldown, and a later cache write could replace newer measurements. | State saves hold a strict cross-process lock. Active cooldowns survive newer records that omit them; newer explicit cooldowns win within their scope, and quota/route records cannot shorten a permanent model veto. Telemetry merges per credential/provider. Two real child processes prove that simultaneous cooldowns both survive. |
| CodexBar degradation | Every process could fall back to the CLI when the cache proxy was down. Unavailable telemetry could be confused with capacity. | CLI fallback uses a shared single-flight claim and releases it in `finally`. A peer holding the claim returns `undefined`, preserving cached data. Missing/unavailable telemetry remains `UNKNOWN`; stale exhaustion does not create a fresh veto. |
| Terminal failover | PMR learns some terminal errors only in `agent_end`; the public extension API cannot safely supply a dynamic candidate inside OMP's retry transaction. | No unsafe `agent_end`/`session_stop` retry was added. The minimum OMP-core proposal and source proof are in §8. |

## Catalog and generation policy

The implemented policy has **no static numeric generation floors**. A floor based only on age would contradict the requirement not to exclude working models. In particular, Sonnet 4.6 returned 429 in the incident, not 404; a static “Sonnet >= 5” rule would discard a potentially working route without evidence.

| Family | Proposed minimum eligible generation |
| --- | --- |
| Anthropic Sonnet | No static number. Use the oldest generation explicitly marked `supported` by the provider-native catalog; until that metadata exists, use observed provider verdicts and real successes only. |
| Anthropic Opus / Fable | No numeric floor without provider lifecycle evidence. |
| OpenAI / Codex | No numeric floor. The incident's remaining Codex quota is capacity evidence, not evidence about model age. |
| Gemini / Mistral | No numeric floor without provider lifecycle evidence. |
| DeepSeek / Qwen / Kimi / MiniMax / GLM | No numeric floor; preserve independent provider and subscription scopes. |

The systemic catalog mechanism is:

1. Keep OMP's catalog as route inventory, not as proof that a provider still serves a model.
2. When approved, add a provider-native lifecycle snapshot with `supported`/`retired` metadata, source `fetchedAt`, a shared per-machine cache, and a single-flight refresh claim. Adding that telemetry source is a separate owner decision under `AGENTS.md`.
3. Compute a family floor only from entries explicitly marked `supported`. If lifecycle metadata is absent, the floor is undefined and age alone excludes nothing.
4. Map dated/undated and dotted/dashed release aliases to one eligibility identity within the reporting provider. Never fold economic variants or distinct SKUs.
5. Let a real successful request revalidate a route before a scheduled catalog refresh. A permanent provider verdict vetoes the alias group for the existing bounded cooldown; it is not a manual blacklist.
6. Keep generation comparison as a same-family tie-break, separate from eligibility.

### Eligibility versus ranking

Freshness is an explicit eligibility input without changing class priorities:

```text
for each class in the existing class order:
  choose among fresh eligible routes in this class
  if none exists, choose among fail-open unknown routes in this class
  never choose a vetoed route
```

`STALE` is treated as unknown, not as a fresh healthy measurement. A recent real success can promote an unknown or stale route for the same bounded TTL only when it is newer than the available provider evidence. It never clears an active cooldown. `DRAINING` and `allowDrainingForTier` keep their existing meanings. This preserves class order while preventing stale telemetry from winning as though it were fresh inside a class.

## OMP source proof and minimum failover proposal

Inspected source: OMP `main` at commit `db511cfd1040dbd143464024291006b2e8c834c9`, package version `19.8.6`; the public release is [v19.8.6](https://github.com/can1357/oh-my-pi/releases/tag/v19.8.6).

### What the public extension API exposes

- [`extensions/types.ts` lines 2292–2295](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/extensibility/extensions/types.ts#L2292-L2295): retry events are notifications after native decisions; there is no dynamic fallback-candidate hook.
- [`extensions/types.ts` line 2551](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/extensibility/extensions/types.ts#L2551): public `setModel(model)` has no expected-current-model token and no continuation transaction.
- [`compact-handler.ts` lines 35–39](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/extensibility/extensions/compact-handler.ts#L35-L39): the extension wrapper awaits credential resolution and then unconditionally calls `session.setModel(model)`. A manual selection during that await can be overwritten.

### What OMP core already does correctly

- [`turn-recovery.ts` lines 2641–2700](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/session/turn-recovery.ts#L2641-L2700): native candidate selection checks authentication, context fit, usage, abort state, and whether the current model became stale during awaits.
- [`turn-recovery.ts` lines 2794–2806](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/session/turn-recovery.ts#L2794-L2806): native fallback application verifies the model after the switch and rolls back attribution when it did not land.
- [`turn-recovery.ts` lines 2086–2115](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/session/turn-recovery.ts#L2086-L2115): replay-unsafe output is rejected unless every emitted tool call is proven unexecuted.
- [`turn-recovery.ts` lines 3935–3962](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/session/turn-recovery.ts#L3935-L3962): continuation is generation-scoped and scheduled by native OMP, not by an extension callback.
- [`turn-recovery.ts` lines 3053–3079](https://github.com/can1357/oh-my-pi/blob/db511cfd1040dbd143464024291006b2e8c834c9/packages/coding-agent/src/session/turn-recovery.ts#L3053-L3079): hard-error fallback is limited to configured chains and replay-safe turns.

### Minimum necessary change

Add one extension-provider hook inside `TurnRecovery`, before a retryable or hard error becomes terminal:

```ts
interface RetryFallbackRequest {
  sessionId: string;
  attempt: number;
  from: Model;
  tried: readonly string[];
  error: { message?: string; status?: number; retryAfterMs?: number };
}

interface RetryFallbackCandidate {
  selector: string;
  reason?: string;
}

type RetryFallbackProvider = (
  request: RetryFallbackRequest,
) => Promise<readonly RetryFallbackCandidate[] | undefined>;
```

`undefined` means that the extension has no opinion, including manual mode. An empty list means that PMR has exhausted its eligible routes. PMR returns ordered concrete candidates only for managed main agents and subagents. OMP retains deduplication, tried-route suppression, credential resolution, context-fit and replay-safety checks, conditional model switching, retry budgets, and `scheduleAgentContinue`.

This avoids new sessions, replacement user prompts, global settings changes, and PMR-owned terminal resumption. Static virtual `pmr/*` chains are not a safe substitute: they affect manual sessions and native concrete candidates do not consume PMR's cooldown state.

The actual OMP-core patch belongs to the OMP repository and cannot be included in this PMR pull request. This PR contains the source proof and interface proposal only.

## Mandatory scenario matrix

| # | Scenario | Evidence | Status |
| --- | --- | --- | --- |
| 1 | Anthropic exhausted, Codex available | `model-eligibility.test.ts` → `fresh Anthropic exhaustion fails over to a healthy Codex subscription` | Pass |
| 2 | One Anthropic account exhausted, another available | `telemetry-freshness.test.ts` → `one fresh healthy account keeps the route available while another is exhausted` | Pass |
| 3 | One report stale, others exhausted | `telemetry-freshness.test.ts` → stale exhaustion and stale-healthy/fresh-exhausted cases | Pass; incomplete sibling data is `UNKNOWN`, not fresh |
| 4 | Catalog model returns provider 404 | Existing `health.test.ts` / `error-turn-cooldown.test.ts` plus the new alias replay | Unit pass; live provider proof blocked |
| 5 | Several identifiers of one retired model | `model-eligibility.test.ts` → dated/undated/dotted alias cases | Pass |
| 6 | 429 without `Retry-After` | `telemetry-freshness.test.ts` → `a hintless 429 receives a bounded route cooldown` | Pass |
| 7 | CodexBar unavailable | `telemetry-freshness.test.ts` and `codexbar-degradation.test.ts` | Pass; service restoration itself is blocked |
| 8 | Several agents receive 429 simultaneously | `state-process-concurrency.test.ts` and both new merge regressions in `state-concurrent-save.test.ts` | Pass with two real child processes |
| 9 | Error after tools in the middle of a task | OMP replay-safety source proof in §8 | **Blocked:** no OMP binary/live session; requires the core hook and real evidence |
| 10 | Every eligible route exhausted | `model-eligibility.test.ts` → `no selection is returned after every eligible route is exhausted` | Pass |
| 11 | Quota recovers after reset | `telemetry-freshness.test.ts` → fresh post-reset report; active-cooldown and shorter-confirmed-reset merge regressions | Pass |
| 12 | User manually selected a concrete model | Existing `managed-mode.test.ts` and `provider-error-routing.test.ts` | Pass in the full suite; no manual-mode change |

## Verification evidence

### RED → GREEN

The following tests were observed failing for the stated reason before their fixes:

- Six freshness failures, including invented timestamps, stale vetoes, incomplete reset confirmation, and OMP-without-windows masking CodexBar.
- Three catalog failures: the missing eligibility identity, the incident's undated alias selection, and provider-scoped alias veto.
- Two CodexBar single-flight failures.
- One family-scope failure covering Sonnet, Opus, and Astra.
- Two real-process failures: children ignored the state lock, and a blocking claim failed open on lock errors.
- Three merge failures: a stale newer success erased an active cooldown, a later cache write discarded newer per-account measurements, and an always-longest merge rejected a shorter confirmed reset.
- One timestamp-format failure and one implausible-future-cache failure.
- Four policy failures: in-class fresh preference, bounded real-success promotion, stale-route revalidation, and newer-negative-evidence handling.
- Two CodexBar normalization failures: unavailable rows received a fresh timestamp, and numeric-string reset deadlines were treated as balances.

All corresponding tests pass after the fixes. Twenty-two focused mutations were also rejected by the tests: OMP freshness, CodexBar freshness, timestamp normalization, timestamp formats, alias lookup, alias scope, family scope, reset confirmation, CodexBar claim, state lock, cache age, future cache acceptance, route merge, telemetry merge, shorter-reset handling, strict lock behavior, selector freshness preference, real-success promotion, real-success evidence checking, real-success TTL checking, unavailable CodexBar timestamps, and CodexBar reset parsing.

### Local gates

- `cd extension && bun test $(ls tests/*.test.ts | grep -v '/\._')` → **459 pass, 0 fail, 59 files**.
- `bun run test:sim` → **8 pass, 0 fail**.
- `bun tools/rung-replay/differential.ts` against `main` and this branch on the same sanitized snapshot → **5 full-tier selections, 29 per-class selections, and 5 health digests identical**. No unexplained selection or paid-route flip.
- `git diff --check` → clean.

### Environment-limited checks

- `bash scripts/install.test.sh` stops at the macOS-specific `date` invocation: `date: <epoch>: No such file or directory`.
- `bash scripts/install-bridge.test.sh` and `bash scripts/bootstrap.test.sh` stop at `cp: invalid option -- 'X'`.
- The same commands fail at the same platform operations on an archived clean `main`; these failures are not caused by this branch.
- `PATH=/tmp/pmr-tools:$PATH bash scripts/secret-scan.sh --all` → gitleaks 8.30.1 and regex gates clean across 265 files; the staged scan is also clean across 22 files. The binary was checksum-verified and installed only in the sandbox temporary directory.
- No `omp` or `codexbar` executable is installed in the sandbox, so real OMP probes and live CodexBar/launchctl diagnosis remain blocked.
- The sandbox refused changing `core.hooksPath`; repository hooks are therefore not enabled in this checkout. This was not bypassed.

## Required before calling the incident resolved

1. Decide whether to add the provider-native lifecycle source in §7; dynamic eligibility is implemented, but no lifecycle feed is claimed.
2. Approve and implement the OMP-core candidate hook in §8, then prove an actual model switch within one turn, including scenario 9 and subagents.
3. Supply sanitized `omp --version`, `omp models --json`, `omp usage --redact --json`, `omp stats --json`, CodexBar rows, and the launchctl service/log evidence needed to explain why ports 8080/8081 disappeared. Do not run `codexbar usage`, `dashboard`, or `guard` as part of that collection.
4. Install only after agreement, then capture provider payloads and `/route-status` proving the actual in-turn route sequence and that completed tools were not repeated.
5. Enable the repository hooks and obtain an independent review before delivery. The complete gitleaks scan has run locally; hook-enabled delivery and independent review are not claimed here.
