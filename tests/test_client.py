"""wacli v0.31.0 protocol fixtures. No binary, account or listening socket."""

import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from bridge.client import Client
from bridge.reader import Problem


PEER = "12025550101@s.whatsapp.net"
HEALTH = dict(version=1, nonce="a" * 32, scope="transport", connection_generation=2)
SENT = dict(ok=True, sent=True, to=PEER, id="MSG.123")


def response(data):
    payload = json.dumps({"success": True, "data": data, "error": None}).encode()
    return subprocess.CompletedProcess([], 0, stdout=payload)


class ClientTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.client = Client(self.root)
        self.client.deadline = time.time_ns() // 1_000_000 + 9000
        self.cli = self.enterContext(patch("bridge.client.subprocess.run"))
        self.socket = self.enterContext(patch("bridge.client.socket.socket"))
        self.stream = self.socket.return_value.__enter__.return_value

    def healthy(self):
        endpoint = self.enterContext(patch.object(self.client, "_socket_id", return_value=(1, 2, 3)))
        self.cli.return_value = response(HEALTH)
        self.assertTrue(self.client.health())
        self.assertEqual(self.cli.call_args.args[0][-2:], ["sync", "health"])
        return endpoint

    def test_auth_status_requires_normalized_jid_and_private_command(self):
        self.cli.return_value = response({"authenticated": True, "linked_jid": PEER})
        with patch.dict(os.environ, WACLI_ACCOUNT="other", PRIVATE_TOKEN="sensitive"):
            self.assertEqual(self.client.account(), PEER)
        command = self.cli.call_args.args[0]
        self.assertEqual(command[:6], [str(self.root / "wacli"), "--store", str(self.root / "store"),
                                       "--read-only", "--json", "--timeout"])
        self.assertEqual(command[-2:], ["auth", "status"])
        self.assertEqual(command[6], f"{round(1000 * self.cli.call_args.kwargs['timeout'])}ms")
        self.assertNotIn("WACLI_ACCOUNT", self.cli.call_args.kwargs["env"])
        self.assertNotIn("PRIVATE_TOKEN", self.cli.call_args.kwargs["env"])
        self.assertEqual(self.cli.call_args.kwargs["stderr"], subprocess.DEVNULL)
        for data in ({"authenticated": False, "linked_jid": PEER},
                     {"authenticated": True, "linked_jid": "unknown"}, {}):
            self.cli.return_value = response(data)
            self.assertEqual(self.client.account(), "")
        self.cli.side_effect = subprocess.TimeoutExpired("secret", 1)
        self.assertEqual(self.client.account(), "")

    def test_health_rejects_wrong_probe_or_unsafe_socket(self):
        self.client.endpoint = Mock()
        info = self.client.endpoint.lstat.return_value
        info.st_mode, info.st_uid = stat.S_IFSOCK | 0o666, os.getuid()
        self.assertFalse(self.client.health())
        info.st_mode, info.st_uid = stat.S_IFSOCK | 0o600, os.getuid() + 1
        self.assertFalse(self.client.health())
        self.cli.assert_not_called()
        info.st_uid = os.getuid()
        for change in ({"scope": "history"}, {"connection_generation": 0}, {"nonce": ""}):
            self.cli.return_value = response({**HEALTH, **change})
            self.assertFalse(self.client.health())

    def test_one_request_exact_text_no_preview_bounded_deadline(self):
        self.healthy()
        self.stream.recv.side_effect = [b'{"ok":true,', b'"sent":true,"to":"' + PEER.encode()
                                        + b'","id":"MSG.123","store_warning":"unavailable"}\n']
        text = 'hello\n🌊 --mention "someone"'
        self.assertEqual(self.client.send_text(PEER, text), SENT["id"])
        request = json.loads(self.stream.sendall.call_args.args[0])
        self.assertEqual(request["kind"], "text")
        self.assertEqual(request["message"], text)
        self.assertEqual(request["to"], PEER)
        self.assertIs(request["no_preview"], True)
        self.assertEqual(request["version"], 1)
        self.assertEqual(request["deadline_unix_ms"], self.client.deadline - 500)
        self.assertTrue(0 < request["timeout_ms"] <= 8500)
        self.stream.connect.assert_called_once_with(str(self.root / "store" / ".send.sock"))
        self.cli.assert_called_once()
        self.assertNotIn(text, self.cli.call_args.args[0])
        self.assertNotIn(PEER, self.cli.call_args.args[0])

    def test_socket_replaced_or_expired_no_submission(self):
        identity = self.healthy()
        identity.return_value = (4, 5, 6)
        with self.assertRaises(Problem):
            self.client.send_text(PEER, "hello")
        self.assertTrue(self.client.health())
        self.client.deadline = 1
        self.cli.reset_mock()
        self.assertFalse(self.client.health())
        self.assertEqual(self.client.account(), "")
        with self.assertRaises(Problem):
            self.client.send_text(PEER, "hello")
        with self.assertRaises(Problem):
            self.client.download(PEER, "abc")
        self.cli.assert_not_called()
        self.socket.assert_not_called()

    def test_wrong_receipt_and_timeout_never_retry(self):
        self.healthy()
        responses = [json.dumps({**SENT, **change}).encode() + b"\n" for change in
                     ({"ok": False}, {"to": "123@lid"}, {"sent": False}, {"id": PEER})]
        for reply in [*responses, b"", b"invalid\n", b"a" * 16384, TimeoutError()]:
            self.assertTrue(self.client.health())
            self.stream.reset_mock()
            self.stream.recv.side_effect = [reply]
            with self.assertRaisesRegex(Problem, "^outcome_unknown$"):
                self.client.send_text(PEER, "text")
            self.stream.sendall.assert_called_once()

    def test_upload_private_directory_and_exact_bytes_cleaned_on_timeout(self):
        self.healthy()
        observed = []

        def inspect(payload):
            request = json.loads(payload)
            self.assertEqual(request["kind"], "file")
            self.assertEqual(request["filename"], "document.txt")
            self.assertEqual(request["mime"], "text/plain")
            self.assertEqual(request["max_size_bytes"], 2 * 1024 * 1024)
            path = Path(request["file"])
            self.assertTrue(path.is_relative_to(self.root / "transfers"))
            self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(path.read_bytes(), b"contents")
            observed.append(path)

        self.stream.sendall.side_effect = inspect
        self.stream.recv.return_value = json.dumps(SENT).encode() + b"\n"
        self.assertEqual(self.client.send_file(PEER, "document.txt", b"contents"), SENT["id"])
        self.assertTrue(self.client.health())
        self.stream.recv.side_effect = TimeoutError()
        with self.assertRaises(Problem):
            self.client.send_file(PEER, "document.txt", b"contents")
        self.assertEqual(len(observed), 2)
        self.assertTrue(all(not item.parent.exists() for item in observed))

    def test_read_only_download_checks_receipt_and_local_file(self):
        for case in ("ok", "wrong_id", "wrong_size", "writable", "symlink", "too_large"):
            def read(command, **kwargs):
                self.assertIn("--read-only", command)
                self.assertIn("download", command)
                self.assertNotIn("--retry-on-phone", command)
                self.assertEqual(command[command.index("--max-size-mb") + 1], "2")
                output = Path(command[command.index("--output") + 1])
                self.assertTrue(output.is_relative_to(self.root / "transfers"))
                if case == "symlink":
                    output.symlink_to("missing")
                else:
                    output.write_bytes(b"data")
                size = {"wrong_size": 5, "too_large": 2097153}.get(case, 4)
                return response({"id": "wrong" if case == "wrong_id" else "abc", "chat": PEER,
                                 "bytes": size, "downloaded": True, "read_only": case != "writable",
                                 "recorded": False, "path": str(output)})

            self.cli.side_effect = read
            if case == "ok":
                self.assertEqual(self.client.download(PEER, "abc"), b"data")
            else:
                with self.subTest(case=case), self.assertRaisesRegex(Problem, "attachment_unavailable"):
                    self.client.download(PEER, "abc")
            self.assertEqual(list(self.client.transfers.iterdir()), [])
