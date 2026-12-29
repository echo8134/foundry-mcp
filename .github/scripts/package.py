"""Build the installable Foundry archive and check the files Foundry will read."""
import json
import re
import subprocess
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def version(value):
    if not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", value):
        raise ValueError(f"Invalid release version: {value}")
    return tuple(map(int, value.split(".")))


def build(output, tag=None, base=None):
    pkg = json.loads(Path("package.json").read_bytes())
    lock = json.loads(Path("package-lock.json").read_bytes())
    manifest = json.loads(Path(".release-please-manifest.json").read_bytes())
    root = Path("module")
    module = json.loads((root / "module.json").read_bytes())
    current = version(module["version"])
    expected = "v" + module["version"]
    if tag is not None and tag != expected:
        raise ValueError(f"Expected {expected}, got {tag}")
    if base:
        previous = subprocess.check_output(["git", "show", f"{base}:.release-please-manifest.json"])
        if current <= version(json.loads(previous)["."]):
            raise ValueError("A release PR must advance the version")
    versions = {module["version"], pkg["version"], lock["version"], lock["packages"][""]["version"], manifest["."]}
    if len(versions) != 1:
        raise ValueError("Module, npm, lockfile and release versions disagree")

    releases = "https://github.com/echo8134/foundry-mcp/releases"
    if module["id"] != "foundry-mcp" or module["manifest"] != f"{releases}/latest/download/module.json":
        raise ValueError("Unexpected module ID or update URL")
    download = f"{releases}/download/{expected}/module.zip"
    if module["download"] != download:
        raise ValueError("Download URL must identify the tagged ZIP")
    data = (root / "module.json").read_bytes()
    output.mkdir(parents=True, exist_ok=True)
    (output / "module.json").write_bytes(data)
    paths = subprocess.check_output(["git", "ls-files", "-z", "--", "module/"])
    archive = output / "module.zip"
    with ZipFile(archive, "w") as bundle:
        for path in paths.decode().split("\0")[:-1]:
            name = Path(path).relative_to(root).as_posix()
            content = data if name == "module.json" else Path(path).read_bytes()
            entry = ZipInfo(name)
            entry.external_attr = 0o100644 << 16
            bundle.writestr(entry, content, compress_type=ZIP_DEFLATED)

    with ZipFile(archive) as bundle:
        if bundle.testzip() or bundle.read("module.json") != (output / "module.json").read_bytes():
            raise ValueError("Invalid archive or mismatched manifests")
        for path in module["esmodules"] + module.get("styles", []):
            bundle.getinfo(path)
        for language in module.get("languages", []):
            json.loads(bundle.read(language["path"]))


if __name__ == "__main__":
    build(Path(sys.argv[1]), *sys.argv[2:])
