# OMP retry fallback candidates

Local PMR carry patch for `can1357/oh-my-pi` 19.8.7 at commit `7c8a13c7e317683bcf499451597fa3747227a342`. It is not an upstream-merged change.

- `change.patch` adds the `retry_fallback_candidates` result event and connects it to OMP's existing turn-recovery transaction.
- `patch.json` records the patch checksum and exact base/applied SHA-256 hashes for every target file.
- `../../scripts/reapply-omp-failover-patch.py` checks or applies the diff without staging files. It refuses version drift, unknown edits, and partial application.

Use `--check` after every OMP update. A drift refusal means the patch must be rebased and its tests rerun; do not force it onto different sources. See `../../docs/investigations/omp-same-turn-failover-2026-12-21.md` for the API proof, safety boundaries, and verification status.
