import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from package import build
from publish import draft, publish


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dist = Path(tmp.name)
        self.tag = "v" + json.loads(Path("package.json").read_bytes())["version"]
        self.head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()

    def test_build(self):
        build(self.dist, self.tag)
        archive = self.dist / "module.zip"
        first = archive.read_bytes()
        with ZipFile(archive) as bundle:
            manifest = bundle.read("module.json")
            self.assertEqual(manifest, (self.dist / "module.json").read_bytes())
            self.assertIn(f"/download/{self.tag}/module.zip", json.loads(manifest)["download"])
            self.assertIn("scripts/main.mjs", bundle.namelist())
            self.assertFalse(any(name.startswith(("e2e/", "node_modules/", ".github/")) for name in bundle.namelist()))
        build(self.dist, self.tag)
        self.assertEqual(first, archive.read_bytes())

    def test_missing_manifest_entry_is_rejected(self):
        manifest = Path("module/module.json")
        data = json.loads(manifest.read_bytes())
        data["esmodules"].append("scripts/missing.mjs")
        read = Path.read_bytes

        def changed(path):
            return json.dumps(data).encode() if path == manifest else read(path)

        with patch.object(Path, "read_bytes", changed), self.assertRaisesRegex(KeyError, "missing.mjs"):
            build(self.dist, self.tag)

    def test_wrong_tag_and_repeated_version(self):
        with self.assertRaisesRegex(ValueError, "Expected"):
            build(self.dist, "v99.99.99")
        with self.assertRaisesRegex(ValueError, "advance"):
            build(self.dist, self.tag, "HEAD")

    @patch("publish.api")
    def test_reject_published_duplicate_or_moved_tag(self, api):
        latest = {"tag_name": "v0.0.1"}
        release = {"draft": True, "tag_name": self.tag, "target_commitish": self.head}
        api.side_effect = [{"tag_name": self.tag}]
        with self.assertRaisesRegex(ValueError, "newer"):
            draft(self.tag)
        api.side_effect = [latest, [[release], [release]]]
        with self.assertRaisesRegex(ValueError, "exactly one"):
            draft(self.tag)
        api.side_effect = [latest, [[release]], {"object": {"type": "commit", "sha": "other"}}]
        with self.assertRaisesRegex(ValueError, "draft commit"):
            draft(self.tag)

    @patch("publish.api")
    @patch("publish.draft")
    def test_retry_only_uploads_missing_assets(self, get_draft, api):
        build(self.dist, self.tag)
        assets = [
            dict(name=p.name, digest="sha256:" + hashlib.sha256(p.read_bytes()).hexdigest())
            for p in (self.dist / "module.json", self.dist / "module.zip")
        ]
        release = {"id": 123, "target_commitish": self.head, "assets": assets}
        get_draft.side_effect = [dict(release, assets=assets[:1]), release]
        api.return_value = {"draft": False, "tag_name": self.tag, "html_url": "published"}
        with patch("publish.subprocess.check_output", return_value=self.head), patch("publish.subprocess.run") as run:
            publish(self.tag, self.dist)
            run.assert_called_once_with(["gh", "release", "upload", self.tag, self.dist / "module.zip"], check=True)
        api.assert_called_once_with("releases/123", "-X", "PATCH", "-F", "draft=false", "-f", "make_latest=true")

    @patch("publish.api")
    @patch("publish.draft")
    def test_conflicting_asset_stops_publication(self, get_draft, api):
        build(self.dist, self.tag)
        get_draft.return_value = {"target_commitish": self.head, "assets": [{"name": "module.zip", "digest": "other"}]}
        with self.assertRaisesRegex(ValueError, "contents differ"):
            publish(self.tag, self.dist)
        api.assert_not_called()

    @patch("publish.api")
    @patch("publish.draft")
    def test_incomplete_upload_is_never_published(self, get_draft, api):
        build(self.dist, self.tag)
        get_draft.return_value = {"id": 123, "target_commitish": self.head, "assets": []}
        with patch("publish.subprocess.check_output", return_value=self.head), patch("publish.subprocess.run"):
            with self.assertRaisesRegex(ValueError, "Uploaded assets"):
                publish(self.tag, self.dist)
        api.assert_not_called()
