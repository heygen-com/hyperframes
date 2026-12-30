"""Exercise the local report with the two Actions artifact layouts."""

import gzip
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

SCRIPT = Path(__file__).with_name("compare_release_archives.py")
PACKAGES = sorted(json.loads(SCRIPT.with_name("package-size-budgets.json").read_text()))
VERSION = "0.10.81"


def archive(name, *, license_file=False, version=VERSION, mode=0o644, mtime=0):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:gz") as tar:
        files = {
            "package.json": json.dumps({"name": name, "version": version}).encode()
        }
        if license_file:
            files["LICENSE"] = b"license"
        for path, data in files.items():
            info = tarfile.TarInfo("package/" + path)
            info.size, info.mode, info.mtime = len(data), mode, mtime
            tar.addfile(info, io.BytesIO(data))
    return raw.getvalue()


class ReportTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.pr = {name: archive(name) for name in PACKAGES}
        self.release = self.pr.copy()
        del self.release["@hyperframes/cli"]
        self.release["hyperframes"] = archive("hyperframes")

    def report(self, expected=0):
        for filename, prefix, packages in [
            ("pr.zip", "", self.pr),
            ("release.zip", "npm/", self.release),
        ]:
            with zipfile.ZipFile(self.root / filename, "w") as z:
                for name, data in packages.items():
                    slug = name.lstrip("@").replace("/", "-")
                    z.writestr(f"{prefix}{slug}-{VERSION}.tgz", data)
        result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), VERSION, "pr.zip", "release.zip"],
            cwd=self.root,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, expected, result.stderr)
        return json.loads(result.stdout) if expected == 0 else result.stderr

    def test_same_tree_does_not_mean_same_tarballs(self):
        for name in PACKAGES:
            if name not in ("@hyperframes/cli", "@hyperframes/share"):
                self.release[name] = archive(name, license_file=True)
        report = self.report()
        self.assertEqual(report["identical"], 1)
        self.assertEqual(len(report["packages"]), 15)
        self.assertEqual(
            report["packages"]["hyperframes"]["changed"], ["package/package.json"]
        )
        self.assertEqual(
            report["packages"]["@hyperframes/core"]["added"], ["package/LICENSE"]
        )
        self.assertTrue(report["packages"]["@hyperframes/share"]["identical"])

    def test_exact_match_after_cli_rename(self):
        self.pr = self.release.copy()
        report = self.report()
        self.assertEqual(report["identical"], len(PACKAGES))
        self.assertTrue(
            all(row["pr"] == row["release"] for row in report["packages"].values())
        )

    def test_archive_metadata_and_file_modes_are_distinct(self):
        self.release["@hyperframes/core"] = archive("@hyperframes/core", mtime=42)
        self.release["@hyperframes/player"] = archive("@hyperframes/player", mode=0o755)
        packages = self.report()["packages"]
        self.assertTrue(packages["@hyperframes/core"]["archive_only"])
        self.assertEqual(
            packages["@hyperframes/player"]["mode_changed"], ["package/package.json"]
        )

    def test_missing_even_on_both_sides(self):
        for packages in [self.pr, self.release]:
            del packages["@hyperframes/core"]
        self.assertIn("missing", self.report(2))

    def test_duplicate_identity_under_different_filename(self):
        self.pr["other"] = self.pr["@hyperframes/core"]
        self.assertIn("duplicate", self.report(2))

    def test_invalid_header_after_valid_manifest(self):
        name = "@hyperframes/core"
        data = bytearray(gzip.decompress(archive(name, license_file=True)))
        data[1024] ^= 1
        self.pr[name] = gzip.compress(data)
        self.assertIn("tar terminator", self.report(2))

    def test_second_manifest_under_another_root(self):
        name = "@hyperframes/core"
        data = gzip.decompress(archive(name))
        extra = tarfile.TarInfo("other/package.json").tobuf()
        self.pr[name] = gzip.compress(data[:1024] + extra + data[1024:])
        self.assertIn("unexpected entry", self.report(2))

    def test_duplicate_zip_path_with_distinct_manifests(self):
        self.pr["hyperframes-core"] = self.pr.pop("@hyperframes/player")
        with self.assertWarnsRegex(UserWarning, "Duplicate name"):
            self.assertIn("duplicate tarball", self.report(2))

    def test_mixed_versions(self):
        self.pr["@hyperframes/core"] = archive("@hyperframes/core", version="0.10.80")
        self.assertIn("version", self.report(2))


if __name__ == "__main__":
    unittest.main()
