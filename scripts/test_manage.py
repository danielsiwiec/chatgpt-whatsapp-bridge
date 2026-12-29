"""Offline tests. Never run a helper, query a Keychain, or contact a service."""
import argparse
import base64
from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
import manage


class ManagementTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(io.StringIO()))
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.root = self.folder / "mock"
        self.root.mkdir(mode=0o700)
        (self.root / "python-path").write_text(sys.executable)
        self.enterContext(patch.multiple(manage, ROOT=self.root, AGENTS=self.folder / "jobs"))
        self.run = self.enterContext(patch.object(manage.subprocess, "run"))
        self.launch = self.enterContext(patch.object(manage, "launch"))
        self.loaded = self.enterContext(patch.object(manage, "loaded", return_value=False))
        self.status = self.enterContext(patch.object(manage, "local_status", return_value={
            "connected": True, "read_access": True,
        }))

    def test_enrollment_bound_to_origin_and_strict_fields(self):
        site = manage.origin("https://example.chatgpt.site")
        for invalid in (site + "/", site + "@example.invalid", site + ":8080", site + ".invalid",
                        site + "?key", site + "#fragment", "http://example.chatgpt.site"):
            with self.assertRaises(argparse.ArgumentTypeError):
                manage.origin(invalid)
        device = manage.make_device()
        self.assertEqual(str(uuid.UUID(device["device"])), device["device"])
        self.assertEqual(len(base64.b64decode(device["key"], validate=True)), 32)
        value = dict(device, origin=site, token="fixture", owner="fixture")
        self.assertEqual(json.loads(manage.encode_enrollment(site, value)), value)
        for record in (dict(value, extra=True), dict(value, origin="https://other.chatgpt.site"),
                       dict(value, token=None), dict(value, owner=""), device):
            with self.assertRaises(SystemExit):
                manage.encode_enrollment(site, record)
        with self.assertRaises(SystemExit):
            manage.unique([("a", "one"), ("a", "two")])

    def test_credentials_only_passed_to_transport_over_stdin(self):
        site = "https://example.chatgpt.site"
        device = manage.make_device()
        with patch.object(sys.stdin, "isatty", return_value=True), patch.object(
                manage.getpass, "getpass", side_effect=[json.dumps(device), "owner", "token"]):
            manage.enroll(site, False)
        args, kwargs = self.run.call_args
        self.assertEqual(args, ([self.root / "Transport", "enroll"],))
        self.assertEqual(json.loads(kwargs["input"]), dict(device, origin=site, owner="owner", token="token"))
        self.assertTrue(kwargs["input"].endswith(b"\n"))

    def test_pinned_download_and_exact_archive_member(self):
        archive = self.folder / "client.tar.gz"
        with tarfile.open(archive, "w:gz") as out:
            for name in ("wacli", "unrelated"):
                entry = tarfile.TarInfo(name)
                entry.size = 4
                out.addfile(entry, io.BytesIO(b"test"))
        with self.assertRaises(SystemExit):
            manage.install_client(self.folder, self.root)
        self.assertFalse((self.root / "wacli").exists())
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        with patch.object(manage, "ARCHIVE_SHA256", digest), patch.object(
                manage.subprocess, "check_output", return_value=b"wacli 0.31.0\n"):
            manage.install_client(self.folder, self.root)
        self.assertEqual((self.root / "wacli").read_bytes(), b"test")
        self.assertEqual((self.root / "wacli").stat().st_mode & 0o777, 0o700)
        self.assertFalse((self.root / "unrelated").exists())

    def test_default_read_only_and_policy_switch(self):
        self.assertFalse(manage.parse_args(["start"]).allow_send)
        self.assertTrue(manage.parse_args(["start", "--allow-send"]).allow_send)
        manage.start(False)
        before = manage.plist("agent").read_bytes()
        self.assertNotIn("--allow-send", plistlib.loads(before)["ProgramArguments"])
        self.assertEqual(manage.config("sync", False), manage.config("sync", True))
        with self.assertRaises(SystemExit):
            manage.start(True)
        self.assertEqual(manage.plist("agent").read_bytes(), before)
        manage.stop()
        manage.start(True)
        self.assertIn("--allow-send", plistlib.loads(manage.plist("agent").read_bytes())["ProgramArguments"])
        for kind in ("sync", "agent"):
            job = manage.config(kind, True)
            self.assertEqual(job["Umask"], 0o077)
            self.assertEqual(job["StandardOutPath"], "/dev/null")
            self.assertEqual(job["StandardErrorPath"], "/dev/null")

    def test_partial_startup_rolls_back_only_new_jobs(self):
        self.launch.side_effect = [True, False, True]
        with self.assertRaises(SystemExit):
            manage.start(True)
        self.launch.assert_called_with("bootout", manage.job("sync"))
        self.assertFalse(manage.plist("sync").exists())
        self.assertFalse(manage.plist("agent").exists())

    def test_foreign_jobs_and_links_are_untouched(self):
        self.loaded.return_value = True
        with self.assertRaises(SystemExit):
            manage.start(False)
        self.loaded.return_value = False
        manage.start(False)
        self.launch.reset_mock()
        for path in (manage.plist("agent"), manage.plist("sync")):
            original = path.read_bytes()
            path.write_bytes(plistlib.dumps({"Label": manage.LABEL + "other"}))
            with self.assertRaises(SystemExit):
                manage.stop()
            path.unlink()
            path.symlink_to(self.root / "python-path")
            with self.assertRaises(SystemExit):
                manage.stop()
            path.unlink()
            path.write_bytes(original)
        self.launch.assert_not_called()

    def test_linking_never_enables_sending_or_starts_agents(self):
        self.status.return_value = {"connected": False, "read_access": False}
        with self.assertRaises(SystemExit):
            manage.start(False)
        self.status.side_effect = [{"read_access": False}, {"read_access": True}]
        with patch.dict(os.environ, {"WACLI_STORE": "untrusted", "BRIDGE_DEVICE": "fixture"}):
            manage.link()
        self.run.assert_called_once()
        self.assertEqual(self.run.call_args.args, ([self.root / "Link"],))
        self.assertNotIn("WACLI_STORE", self.run.call_args.kwargs["env"])
        self.assertNotIn("BRIDGE_DEVICE", self.run.call_args.kwargs["env"])
        self.launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
