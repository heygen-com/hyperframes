"""Report byte and file differences between two downloaded release artifacts."""

import argparse
import base64
import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile
import zipfile
import zlib

# Read npm archives in memory. Never extract files or open the much larger Lambda assets.
CLI = "@hyperframes/cli"
PUBLIC_CLI = "hyperframes"
MAX_PACKED = 32 * 1024**2
MAX_TAR = 128 * 1024**2


def inspect_archive(raw):
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as gz:
        data = gz.read(MAX_TAR + 1)
    if len(data) > MAX_TAR:
        raise ValueError("tar exceeds inspection limit")
    files = {}
    manifest = None
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
        for entry in tar:
            if not entry.isfile() or entry.sparse is not None or entry.size < 0:
                raise ValueError(f"unsupported entry {entry.name!r}")
            if (
                not entry.name.startswith("package/")
                or "\\" in entry.name
                or set(entry.name.split("/")) & {"", ".", ".."}
            ):
                raise ValueError(f"unexpected entry {entry.name!r}")
            if entry.name in files:
                raise ValueError(f"duplicate entry {entry.name!r}")
            payload = tar.extractfile(entry).read()
            files[entry.name] = (entry.mode, hashlib.sha256(payload).digest())
            if entry.name == "package/package.json":
                manifest = json.loads(payload)
        # tarfile can silently stop at a damaged header after a valid first member.
        tail = data[tar.offset :]
        if len(tail) < 2 * tarfile.BLOCKSIZE or any(tail):
            raise ValueError("missing or invalid tar terminator")
    if not isinstance(manifest, dict) or not isinstance(manifest.get("name"), str):
        raise ValueError("missing or invalid package manifest")
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode()
    return manifest, integrity, files


def inventory(path, version, expected, *, pr):
    prefix = "" if pr else "npm/"
    seen = set()
    packages = {}
    with zipfile.ZipFile(path) as bundle:
        for member in bundle.infolist():
            if not member.filename.endswith(".tgz"):
                continue
            if member.filename != prefix + member.filename.split("/")[-1]:
                raise ValueError(f"unexpected tarball path {member.filename!r}")
            if member.filename in seen:
                raise ValueError(f"duplicate tarball {member.filename!r}")
            seen.add(member.filename)
            if member.file_size > MAX_PACKED:
                raise ValueError(f"oversized tarball {member.filename!r}")
            manifest, integrity, files = inspect_archive(bundle.read(member))
            name = manifest["name"]
            if manifest.get("version") != version:
                raise ValueError(f"wrong version in {member.filename!r}")
            if pr and name == CLI:
                name = PUBLIC_CLI
            if name not in expected:
                raise ValueError(f"unexpected package {name!r}")
            if name in packages:
                raise ValueError(f"duplicate package {name!r}")
            packages[name] = (integrity, files)
    missing = expected - packages.keys()
    if missing:
        raise ValueError(f"missing packages in {path}: {sorted(missing)}")
    return packages


def compare(before, after):
    pr_hash, pr_files = before
    release_hash, release_files = after
    common = sorted(pr_files.keys() & release_files.keys())
    return {
        "identical": pr_hash == release_hash,
        "pr": pr_hash,
        "release": release_hash,
        "added": sorted(release_files.keys() - pr_files.keys()),
        "removed": sorted(pr_files.keys() - release_files.keys()),
        "changed": [
            name for name in common if pr_files[name][1] != release_files[name][1]
        ],
        "mode_changed": [
            name for name in common if pr_files[name][0] != release_files[name][0]
        ],
        "archive_only": pr_hash != release_hash and pr_files == release_files,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="exact npm version, e.g. 0.10.81")
    parser.add_argument("pr", help="release-tarballs.zip from PR CI")
    parser.add_argument("release", help="release-bundle.zip from the merged run")
    args = parser.parse_args()
    expected = set(
        json.loads(Path(__file__).with_name("package-size-budgets.json").read_text())
    )
    expected.remove(CLI)
    expected.add(PUBLIC_CLI)
    try:
        pr = inventory(args.pr, args.version, expected, pr=True)
        release = inventory(args.release, args.version, expected, pr=False)
    except (
        OSError,
        EOFError,
        ValueError,
        zipfile.BadZipFile,
        tarfile.TarError,
        zlib.error,
    ) as error:
        parser.error(str(error))
    packages = {name: compare(pr[name], release[name]) for name in sorted(expected)}
    identical = sum(row["identical"] for row in packages.values())
    print(
        json.dumps(
            {"version": args.version, "identical": identical, "packages": packages},
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
