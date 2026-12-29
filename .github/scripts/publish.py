"""Resume a single draft without replacing an uploaded file or moving a tag."""
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

from package import version


def api(path, *args):
    repo = os.environ["GITHUB_REPOSITORY"]
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{repo}/{path}", *args]))


def draft(tag):
    current = version(tag.removeprefix("v"))
    if not tag.startswith("v") or current <= version(api("releases/latest")["tag_name"].removeprefix("v")):
        raise ValueError(f"{tag} must be newer than the latest published release")
    pages = api("releases?per_page=100", "--paginate", "--slurp")
    matches = [r for page in pages for r in page if r["tag_name"] == tag]
    if len(matches) != 1 or not matches[0]["draft"]:
        raise ValueError(f"Expected exactly one unpublished draft for {tag}")
    release = matches[0]
    ref = api(f"git/ref/tags/{tag}")["object"]
    if ref["type"] != "commit" or ref["sha"] != release["target_commitish"]:
        raise ValueError(f"{tag} does not point at the draft commit")
    return release


def publish(tag, directory):
    release = draft(tag)
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    if release["target_commitish"] != head:
        raise ValueError("The checkout does not match the draft")
    expected = {
        name: "sha256:" + hashlib.sha256((directory / name).read_bytes()).hexdigest()
        for name in ("module.json", "module.zip")
    }
    existing = {asset["name"]: asset["digest"] for asset in release["assets"]}
    if not existing.items() <= expected.items():
        raise ValueError("The draft has unexpected assets or their contents differ")
    missing = [directory / name for name in expected if name not in existing]
    if missing:
        subprocess.run(["gh", "release", "upload", tag, *missing], check=True)

    fresh = draft(tag)
    uploaded = {asset["name"]: asset["digest"] for asset in fresh["assets"]}
    if fresh["id"] != release["id"] or fresh["target_commitish"] != head or uploaded != expected:
        raise ValueError("Uploaded assets do not match the build")
    result = api(f"releases/{release['id']}", "-X", "PATCH", "-F", "draft=false", "-f", "make_latest=true")
    if result["draft"] or result["tag_name"] != tag:
        raise ValueError("GitHub did not publish the expected release")
    print(result["html_url"])


if __name__ == "__main__":
    if len(sys.argv) == 2:
        print(draft(sys.argv[1])["target_commitish"])
    else:
        publish(sys.argv[1], Path(sys.argv[2]))
