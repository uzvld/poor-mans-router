#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
AGENT_DIR="$TMP/agent profile"
FAKE_BIN="$TMP/bin"
LOG="$TMP/omp-calls.log"
mkdir -p "$AGENT_DIR" "$FAKE_BIN"
printf 'retry:\n  enabled: true\n' > "$AGENT_DIR/config.yml"

cat > "$FAKE_BIN/omp" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "config" && "${2:-}" == "path" ]]; then
  printf '%s\n' "$TEST_AGENT_DIR"
  exit 0
fi
if [[ "${1:-}" == "config" && "${2:-}" == "set" ]]; then
  printf '%q ' "$@" >> "$TEST_OMP_LOG"
  printf '\n' >> "$TEST_OMP_LOG"
  exit 0
fi
if [[ "${1:-}" == "--mode" && "${2:-}" == "rpc-ui" ]]; then
  # Stand-in for a long-lived rpc-ui session in the stale-process test below.
  sleep 30
  exit 0
fi
echo "unexpected omp invocation: $*" >&2
exit 2
FAKE
chmod +x "$FAKE_BIN/omp"
cat > "$FAKE_BIN/python3" <<'FAKEPYTHON'
#!/usr/bin/env bash
set -euo pipefail
printf '%q ' "$@" >> "$TEST_OMP_LOG"
printf '\n' >> "$TEST_OMP_LOG"
FAKEPYTHON
chmod +x "$FAKE_BIN/python3"

TEST_AGENT_DIR="$AGENT_DIR" TEST_OMP_LOG="$LOG" OMP_ROOT="$TMP/omp source" PATH="$FAKE_BIN:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup

DEST="$AGENT_DIR/extensions/adaptive-router"
[ -f "$DEST/index.ts" ]
[ -f "$DEST/failover.ts" ]
[ -f "$DEST/policy.yml" ]
grep -q 'reapply-omp-failover-patch.py' "$LOG"
grep -q -- '--apply' "$LOG"
[ ! -e "$DEST/state.json" ]
[ ! -d "$DEST/tests" ]
find "$AGENT_DIR/backups" -type f -name 'config.yml-pre-adaptive-router-*' -print -quit | grep -q config.yml-pre-adaptive-router

grep -q 'retry.usageAwareFallback true' "$LOG"
grep -q 'retry.usageReservePct 10' "$LOG"
grep -q 'retry.usageReservePolicy auto' "$LOG"
grep -q 'retry.waitForUsageReset false' "$LOG"
grep -q 'task.showResolvedModelBadge true' "$LOG"
! grep -q 'fallbackChains' "$LOG"
! grep -q 'OPENROUTER' "$LOG"

# Reinstall backs up existing extension outside extensions/ and does not break the destination.
printf 'sentinel\n' > "$DEST/sentinel.txt"
TEST_AGENT_DIR="$AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup
[ -f "$DEST/index.ts" ]
find "$AGENT_DIR/backups" -type f -name sentinel.txt -print -quit | grep -q sentinel.txt

# Uninstall removes only the extension and leaves the native OMP settings alone.
TEST_AGENT_DIR="$AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN:$PATH" bash "$ROOT/scripts/uninstall.sh"
[ ! -e "$DEST" ]

# --- Deploy lock (ROADMAP item 2) ---------------------------------------------

# Second fake omp: config set can be made to fail on demand, to exercise the
# lock-release-on-failure path without touching install.sh's real logic.
FAKE_BIN2="$TMP/bin2"
mkdir -p "$FAKE_BIN2"
cat > "$FAKE_BIN2/omp" <<'FAKE2'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "config" && "${2:-}" == "path" ]]; then
  printf '%s\n' "$TEST_AGENT_DIR"
  exit 0
fi
if [[ "${1:-}" == "config" && "${2:-}" == "set" ]]; then
  if [[ "${TEST_FAIL_CONFIG_SET:-0}" == "1" ]]; then
    echo "simulated config set failure" >&2
    exit 9
  fi
  exit 0
fi
echo "unexpected omp invocation: $*" >&2
exit 2
FAKE2
chmod +x "$FAKE_BIN2/omp"

LOCK_AGENT_DIR="$TMP/lock agent"
mkdir -p "$LOCK_AGENT_DIR"
LOCK_DIR="$LOCK_AGENT_DIR/extensions/.adaptive-router-deploy.lock"
LOCK_DEST="$LOCK_AGENT_DIR/extensions/adaptive-router"

# write_lock <pid> <age_seconds> <session> writes a lock dir the way install.sh
# would, but backdated by <age_seconds>, to drive the reclaim decision.
write_lock() {
  local pid="$1" age="$2" session="$3"
  local now started_epoch started_iso
  mkdir -p "$LOCK_AGENT_DIR/extensions"
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR"
  now="$(date -u +%s)"
  started_epoch=$((now - age))
  started_iso="$(date -u -r "$started_epoch" +%Y-%m-%dT%H:%M:%SZ)"
  printf '{"pid": %s, "session": "%s", "started_at": "%s"}\n' "$pid" "$session" "$started_iso" > "$LOCK_DIR/meta.json"
  printf '%s\n' "$started_epoch" > "$LOCK_DIR/.started_at_epoch"
}

echo "test: concurrent install refuses while a fresh lock is held"
write_lock "$$" 5 "concurrent-holder"
set +e
LOCK_OUT="$(TEST_AGENT_DIR="$LOCK_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup 2>&1)"
LOCK_STATUS=$?
set -e
[ "$LOCK_STATUS" -ne 0 ]
printf '%s\n' "$LOCK_OUT" | grep -q 'deploy lock'
printf '%s\n' "$LOCK_OUT" | grep -q 'concurrent-holder'
[ ! -e "$LOCK_DEST" ]
[ -d "$LOCK_DIR" ]
grep -q 'concurrent-holder' "$LOCK_DIR/meta.json"

echo "test: lock with a dead pid is reclaimed"
( : ) & DEAD_PID=$!
wait "$DEAD_PID" 2>/dev/null || true
write_lock "$DEAD_PID" 5 "dead-pid-holder"
set +e
LOCK_OUT="$(TEST_AGENT_DIR="$LOCK_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup 2>&1)"
LOCK_STATUS=$?
set -e
[ "$LOCK_STATUS" -eq 0 ]
printf '%s\n' "$LOCK_OUT" | grep -qi 'reclaim'
printf '%s\n' "$LOCK_OUT" | grep -q 'dead-pid-holder'
[ -f "$LOCK_DEST/index.ts" ]
[ ! -d "$LOCK_DIR" ]

echo "test: lock older than the stale window is reclaimed"
write_lock "$$" 700 "stale-age-holder"
set +e
LOCK_OUT="$(TEST_AGENT_DIR="$LOCK_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup 2>&1)"
LOCK_STATUS=$?
set -e
[ "$LOCK_STATUS" -eq 0 ]
printf '%s\n' "$LOCK_OUT" | grep -qi 'reclaim'
printf '%s\n' "$LOCK_OUT" | grep -q 'stale-age-holder'
[ -f "$LOCK_DEST/index.ts" ]
[ ! -d "$LOCK_DIR" ]

echo "test: lock directory absent after a successful install"
CLEAN_AGENT_DIR="$TMP/clean agent"
mkdir -p "$CLEAN_AGENT_DIR"
TEST_AGENT_DIR="$CLEAN_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup
[ -f "$CLEAN_AGENT_DIR/extensions/adaptive-router/index.ts" ]
[ ! -d "$CLEAN_AGENT_DIR/extensions/.adaptive-router-deploy.lock" ]

echo "test: lock directory absent after a failed install"
FAIL_AGENT_DIR="$TMP/fail agent"
mkdir -p "$FAIL_AGENT_DIR"
set +e
FAIL_OUT="$(TEST_AGENT_DIR="$FAIL_AGENT_DIR" TEST_FAIL_CONFIG_SET=1 PATH="$FAKE_BIN2:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup 2>&1)"
FAIL_STATUS=$?
set -e
[ "$FAIL_STATUS" -ne 0 ]
printf '%s\n' "$FAIL_OUT" | grep -q 'simulated config set failure'
[ ! -d "$FAIL_AGENT_DIR/extensions/.adaptive-router-deploy.lock" ]

# --- Stale rpc-ui process warning (Follow-up 2: stale in-memory code silently
# clobbers state.json via a plain overwrite; a redeploy alone cannot fix an
# already-running process, so the installer must say so loudly). Shims `pgrep`
# the same way `omp` is shimmed above: real ambient system processes (this very
# test run has plenty) must not make these tests flaky.

FAKE_BIN3="$TMP/bin3"
mkdir -p "$FAKE_BIN3"
cp "$FAKE_BIN/omp" "$FAKE_BIN3/omp"
cat > "$FAKE_BIN3/pgrep" <<'FAKEPGREP'
#!/usr/bin/env bash
printf '%s\n' "4242"
FAKEPGREP
chmod +x "$FAKE_BIN3/pgrep"

FAKE_BIN4="$TMP/bin4"
mkdir -p "$FAKE_BIN4"
cp "$FAKE_BIN/omp" "$FAKE_BIN4/omp"
cat > "$FAKE_BIN4/pgrep" <<'FAKEPGREP2'
#!/usr/bin/env bash
exit 1
FAKEPGREP2
chmod +x "$FAKE_BIN4/pgrep"

echo "test: a running 'omp --mode rpc-ui' process triggers the stale-code warning"
WARN_AGENT_DIR="$TMP/warn agent"
mkdir -p "$WARN_AGENT_DIR"
WARN_OUT="$(TEST_AGENT_DIR="$WARN_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN3:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup 2>&1)"
printf '%s\n' "$WARN_OUT" | grep -q 'WARNING: long-lived'
printf '%s\n' "$WARN_OUT" | grep -q '4242'

echo "test: no running rpc-ui process means no stale-code warning"
CLEAN2_AGENT_DIR="$TMP/warn agent clean"
mkdir -p "$CLEAN2_AGENT_DIR"
CLEAN2_OUT="$(TEST_AGENT_DIR="$CLEAN2_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN4:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup 2>&1)"
! printf '%s\n' "$CLEAN2_OUT" | grep -q 'WARNING: long-lived'

# --- Warm-up loop (Follow-up 3): pmr/free must be pre-warmed after install so a real
# Multica turn never burns its whole attempt budget learning dead routes cold. ------

echo "test: warm-up retries pmr/free until it answers, then stops"
FAKE_BIN5="$TMP/bin5"
mkdir -p "$FAKE_BIN5"
WARMUP_COUNTER="$TMP/warmup-counter"
printf '0' > "$WARMUP_COUNTER"
cat > "$FAKE_BIN5/omp" <<FAKEOMP5
#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "config" && "\${2:-}" == "path" ]]; then
  printf '%s\n' "\$TEST_AGENT_DIR"
  exit 0
fi
if [[ "\${1:-}" == "config" && "\${2:-}" == "set" ]]; then
  printf '%q ' "\$@" >> "\$TEST_OMP_LOG"
  printf '\n' >> "\$TEST_OMP_LOG"
  exit 0
fi
if [[ "\${1:-}" == "-p" ]]; then
  n=\$(cat "$WARMUP_COUNTER")
  n=\$((n + 1))
  printf '%s' "\$n" > "$WARMUP_COUNTER"
  if [[ "\$n" -lt 3 ]]; then
    echo "404 The requested model does not exist."
    exit 1
  fi
  echo "PONG"
  exit 0
fi
echo "unexpected omp invocation: \$*" >&2
exit 2
FAKEOMP5
chmod +x "$FAKE_BIN5/omp"
WARMUP_AGENT_DIR="$TMP/warmup agent"
mkdir -p "$WARMUP_AGENT_DIR"
WARMUP_OUT="$(TEST_AGENT_DIR="$WARMUP_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN5:$PATH" bash "$ROOT/scripts/install.sh" 2>&1)"
printf '%s\n' "$WARMUP_OUT" | grep -q 'Warm-up done after 3 attempt(s)'
[ "$(cat "$WARMUP_COUNTER")" = "3" ]

echo "test: --skip-warmup skips the warm-up loop entirely"
printf '0' > "$WARMUP_COUNTER"
SKIP_AGENT_DIR="$TMP/warmup agent skip"
mkdir -p "$SKIP_AGENT_DIR"
SKIP_OUT="$(TEST_AGENT_DIR="$SKIP_AGENT_DIR" TEST_OMP_LOG="$LOG" PATH="$FAKE_BIN5:$PATH" bash "$ROOT/scripts/install.sh" --skip-warmup 2>&1)"
! printf '%s\n' "$SKIP_OUT" | grep -qi 'warm-up'
[ "$(cat "$WARMUP_COUNTER")" = "0" ]

echo "install.test.sh: all checks passed"
