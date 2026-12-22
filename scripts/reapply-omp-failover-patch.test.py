import difflib
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("reapply-omp-failover-patch.py")
BASE = b"export const value = 1;\n"
APPLIED = b"export const value = 2;\n"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class ReapplyPatchTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "package"
        self.root.mkdir()
        (self.root / "src").mkdir()
        (self.root / "package.json").write_text(json.dumps({"name": "@oh-my-pi/pi-coding-agent", "version": "1.2.3"}))
        (self.root / "src" / "example.ts").write_bytes(BASE)
        diff = "".join(difflib.unified_diff(
            BASE.decode().splitlines(keepends=True),
            APPLIED.decode().splitlines(keepends=True),
            fromfile="a/packages/coding-agent/src/example.ts",
            tofile="b/packages/coding-agent/src/example.ts",
        ))
        patch = f"diff --git a/packages/coding-agent/src/example.ts b/packages/coding-agent/src/example.ts\n{diff}".encode()
        self.metadata_dir = Path(self.temp.name) / "metadata"
        self.metadata_dir.mkdir()
        (self.metadata_dir / "change.patch").write_bytes(patch)
        self.metadata = self.metadata_dir / "patch.json"
        self.write_metadata()

    def tearDown(self) -> None:
        self.temp.cleanup()

    def write_metadata(self, version: str = "1.2.3") -> None:
        patch = (self.metadata_dir / "change.patch").read_bytes()
        self.metadata.write_text(json.dumps({
            "name": "fixture",
            "baseVersion": version,
            "baseCommit": "abc123",
            "patchSha256": sha(patch),
            "baseFiles": {"src/example.ts": sha(BASE)},
            "appliedFiles": {"src/example.ts": sha(APPLIED)},
        }))

    def run_script(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--omp-root", str(self.root), "--metadata", str(self.metadata), *args],
            capture_output=True,
            text=True,
        )

    def test_default_check_does_not_write(self) -> None:
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("applicable", result.stdout)
        self.assertEqual((self.root / "src" / "example.ts").read_bytes(), BASE)

    def test_apply_is_idempotent(self) -> None:
        first = self.run_script("--apply")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual((self.root / "src" / "example.ts").read_bytes(), APPLIED)
        second = self.run_script("--apply")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertIn("already applied", second.stdout)
        self.assertEqual((self.root / "src" / "example.ts").read_bytes(), APPLIED)
        check = self.run_script("--check")
        self.assertEqual(check.returncode, 0, check.stderr)
        self.assertIn("already applied", check.stdout)

    def test_unknown_drift_is_refused_without_writing(self) -> None:
        (self.root / "src" / "example.ts").write_bytes(b"export const value = 99;\n")
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 1)
        self.assertIn("drift refused", result.stderr)
        self.assertEqual((self.root / "src" / "example.ts").read_bytes(), b"export const value = 99;\n")

    def test_partial_application_is_refused(self) -> None:
        other = self.root / "src" / "other.ts"
        other.write_bytes(BASE)
        metadata = json.loads(self.metadata.read_text())
        metadata["baseFiles"]["src/other.ts"] = sha(BASE)
        metadata["appliedFiles"]["src/other.ts"] = sha(APPLIED)
        self.metadata.write_text(json.dumps(metadata))
        (self.root / "src" / "example.ts").write_bytes(APPLIED)
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 1)
        self.assertIn("drift refused", result.stderr)
        self.assertEqual((self.root / "src" / "example.ts").read_bytes(), APPLIED)
        self.assertEqual(other.read_bytes(), BASE)

    def test_version_drift_is_refused(self) -> None:
        self.write_metadata(version="9.9.9")
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 1)
        self.assertIn("version drift", result.stderr)
        self.assertEqual((self.root / "src" / "example.ts").read_bytes(), BASE)

    def test_patch_checksum_mismatch_is_refused(self) -> None:
        (self.metadata_dir / "change.patch").write_bytes(b"not the recorded patch\n")
        result = self.run_script("--apply")
        self.assertEqual(result.returncode, 1)
        self.assertIn("checksum mismatch", result.stderr)
        self.assertEqual((self.root / "src" / "example.ts").read_bytes(), BASE)


if __name__ == "__main__":
    unittest.main()
