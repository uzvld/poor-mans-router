#!/usr/bin/env python3
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

DEFAULT_METADATA = Path(__file__).resolve().parent.parent / "patches" / "omp-retry-fallback-candidates" / "patch.json"
PACKAGE_NAME = "@oh-my-pi/pi-coding-agent"


class PatchError(RuntimeError):
    pass


def digest_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def digest_file(path: Path) -> str | None:
    try:
        return digest_bytes(path.read_bytes())
    except FileNotFoundError:
        return None


def load_metadata(path: Path) -> tuple[dict, Path, bytes]:
    metadata = json.loads(path.read_text(encoding="utf-8"))
    patch_path = path.with_name("change.patch")
    patch = patch_path.read_bytes()
    actual = digest_bytes(patch)
    if actual != metadata.get("patchSha256"):
        raise PatchError(f"patch checksum mismatch: expected {metadata.get('patchSha256')}, got {actual}")
    for key in ("baseVersion", "baseFiles", "appliedFiles"):
        if key not in metadata:
            raise PatchError(f"metadata is missing {key}")
    if set(metadata["baseFiles"]) != set(metadata["appliedFiles"]):
        raise PatchError("baseFiles and appliedFiles must name the same paths")
    return metadata, patch_path, patch


def locate_package(omp_root: Path) -> tuple[Path, Path, int]:
    source_package = omp_root / "packages" / "coding-agent"
    if (source_package / "package.json").is_file():
        return source_package, omp_root, 1
    if (omp_root / "package.json").is_file():
        package = json.loads((omp_root / "package.json").read_text(encoding="utf-8"))
        if package.get("name") == PACKAGE_NAME:
            return omp_root, omp_root, 3
    raise PatchError(
        f"{omp_root} is not an OMP source checkout or an unpacked {PACKAGE_NAME} package; "
        "compiled-only binaries cannot be patched"
    )


def current_hashes(package_dir: Path, paths: set[str]) -> dict[str, str | None]:
    return {rel: digest_file(package_dir / rel) for rel in sorted(paths)}


def assess(package_dir: Path, metadata: dict) -> tuple[str, dict[str, str | None]]:
    paths = set(metadata["baseFiles"])
    current = current_hashes(package_dir, paths)
    if current == metadata["appliedFiles"]:
        return "applied", current
    if current == metadata["baseFiles"]:
        return "applicable", current
    return "drift", current


def git_apply(cwd: Path, patch_path: Path, strip: int, check: bool, reverse: bool = False) -> subprocess.CompletedProcess:
    command = ["git", "apply", "--whitespace=nowarn", f"-p{strip}"]
    if check:
        command.append("--check")
    if reverse:
        command.append("--reverse")
    command.append(str(patch_path))
    return subprocess.run(command, cwd=cwd, capture_output=True, text=True)


def ensure_applicable(cwd: Path, patch_path: Path, strip: int) -> None:
    result = git_apply(cwd, patch_path, strip, check=True)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise PatchError(f"git apply rejected the exact base files: {detail}")


def run(args: argparse.Namespace) -> str:
    metadata_path = Path(args.metadata).resolve()
    metadata, patch_path, _ = load_metadata(metadata_path)
    omp_root = Path(args.omp_root).expanduser().resolve()
    package_dir, apply_cwd, strip = locate_package(omp_root)
    package = json.loads((package_dir / "package.json").read_text(encoding="utf-8"))
    version = package.get("version")
    if version != metadata["baseVersion"]:
        raise PatchError(
            f"OMP version drift: patch targets {metadata['baseVersion']}, found {version}; "
            "rebase and retest the patch instead of overwriting upstream changes"
        )
    status, current = assess(package_dir, metadata)
    if status == "drift":
        changed = sorted(
            rel for rel in metadata["baseFiles"]
            if current.get(rel) != metadata["baseFiles"].get(rel)
            and current.get(rel) != metadata["appliedFiles"].get(rel)
        )
        pending = sorted(
            rel for rel in metadata["baseFiles"]
            if current.get(rel) == metadata["baseFiles"].get(rel)
            and metadata["baseFiles"].get(rel) != metadata["appliedFiles"].get(rel)
        )
        applied = sorted(
            rel for rel in metadata["baseFiles"]
            if current.get(rel) == metadata["appliedFiles"].get(rel)
            and metadata["baseFiles"].get(rel) != metadata["appliedFiles"].get(rel)
        )
        details = []
        if changed:
            details.append("unknown or missing files: " + ", ".join(changed))
        if pending and applied:
            details.append("partially applied files: " + ", ".join(pending + applied))
        raise PatchError("upstream drift refused; " + "; ".join(details))
    if status == "applied":
        return f"already applied: {metadata['name']} (OMP {version})"
    ensure_applicable(apply_cwd, patch_path, strip)
    if not args.apply:
        return f"applicable: {metadata['name']} (OMP {version}, base {metadata.get('baseCommit', 'unknown')})"
    result = git_apply(apply_cwd, patch_path, strip, check=False)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise PatchError(f"git apply failed: {detail}")
    _, applied = assess(package_dir, metadata)
    if applied != metadata["appliedFiles"]:
        rollback = git_apply(apply_cwd, patch_path, strip, check=False, reverse=True)
        if rollback.returncode != 0:
            raise PatchError("post-apply hash mismatch and automatic rollback also failed; inspect the OMP worktree")
        raise PatchError("post-apply hash mismatch; changes were rolled back")
    return f"applied: {metadata['name']} (OMP {version})"


def main() -> int:
    parser = argparse.ArgumentParser(description="Check or reapply PMR's versioned OMP same-turn failover patch")
    parser.add_argument("--omp-root", required=True, help="OMP source checkout or unpacked @oh-my-pi/pi-coding-agent package")
    parser.add_argument("--metadata", default=str(DEFAULT_METADATA), help=argparse.SUPPRESS)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="report applicable/applied/drift without writing (default)")
    mode.add_argument("--apply", action="store_true", help="apply only to the exact recorded base files")
    args = parser.parse_args()
    try:
        print(run(args))
        return 0
    except (PatchError, OSError, json.JSONDecodeError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
