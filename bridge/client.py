"""Bounded local adapter for the dedicated wacli v0.31.0 store."""

import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import tempfile
import time

from .actions import _FILE_LIMIT, _GROUP, _PERSON, _check_content, _file_type
from .reader import Problem


_MESSAGE_ID = re.compile(r"[A-Za-z0-9_.:-]{1,160}")


class Client:
    def __init__(self, root):
        self.root = Path(root).absolute()
        self.store = self.root / "store"
        self.transfers = self.root / "transfers"
        self.endpoint = self.store / ".send.sock"
        self.deadline = 0  # epoch milliseconds, assigned by the authenticated job loop
        self._healthy_socket = None

    def _budget(self):
        # Keep time for the local reply and the encrypted result upload.
        left = self.deadline - time.time_ns() // 1_000_000 - 500
        if left <= 0:
            raise Problem("deadline_exceeded")
        return left

    def _read(self, *args, cap_ms):
        timeout = min(self._budget(), cap_ms)
        command = [str(self.root / "wacli"), "--store", str(self.store), "--read-only",
                   "--json", "--timeout", f"{timeout}ms", *args]
        # Do not inherit wacli account selections, webhooks or relay credentials.
        env = {k: os.environ[k] for k in ("HOME", "LANG", "TMPDIR") if k in os.environ}
        try:
            result = subprocess.run(command, env=env, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=timeout / 1000, check=True)
            self._budget()
            if len(result.stdout) <= 16384:
                envelope = json.loads(result.stdout)
                if (isinstance(envelope, dict) and envelope.get("success") is True
                        and not envelope.get("error") and isinstance(envelope.get("data"), dict)):
                    return envelope["data"]
        except (OSError, subprocess.SubprocessError, ValueError, RecursionError):
            pass
        raise Problem("client_unavailable")

    def account(self):
        try:
            info = self._read("auth", "status", cap_ms=2500)
        except Problem:
            return ""
        jid = info.get("linked_jid")
        if info.get("authenticated") is True and isinstance(jid, str) and _PERSON.fullmatch(jid):
            return jid
        return ""

    def _socket_id(self):
        info = self.endpoint.lstat()
        if (not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077):
            raise Problem("connection_unavailable")
        return info.st_dev, info.st_ino, info.st_ctime_ns

    def health(self):
        self._healthy_socket = None
        try:
            self._budget()
            endpoint = self._socket_id()
            info = self._read("sync", "health", cap_ms=5000)
            if (info.get("scope") != "transport" or info.get("version") != 1
                    or type(info.get("connection_generation")) is not int
                    or info["connection_generation"] <= 0
                    or not isinstance(info.get("nonce"), str)
                    or not re.fullmatch("[a-f0-9]{32}", info["nonce"])
                    or self._socket_id() != endpoint):
                return False
            self._healthy_socket = endpoint
            return True
        except (OSError, Problem):
            return False

    def _send(self, jid, request):
        # wacli has no stdin option for text. Use its same-user v1 sync
        # delegation protocol (cmd/wacli/send_ipc.go) to keep all send data
        # out of process arguments. Never fall back to a second connection.
        expected, self._healthy_socket = self._healthy_socket, None
        try:
            left = self._budget()
            if (not (_PERSON.fullmatch(jid) or _GROUP.fullmatch(jid))
                    or not expected or self._socket_id() != expected):
                raise Problem("connection_unavailable")
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
                stream.settimeout(left / 1000)
                stream.connect(str(self.endpoint))
                if self._socket_id() != expected:
                    raise Problem("connection_unavailable")
                left = self._budget()
                request.update(version=1, to=jid, timeout_ms=left, deadline_unix_ms=self.deadline - 500)
                stream.settimeout(left / 1000)
                stream.sendall(json.dumps(request).encode() + b"\n")
                line = bytearray()
                while len(line) < 16384 and not line.endswith(b"\n"):
                    stream.settimeout(self._budget() / 1000)
                    part = stream.recv(16384 - len(line))
                    if not part:
                        break
                    line.extend(part)
                self._budget()
                reply = json.loads(line) if line.endswith(b"\n") else None
                if (isinstance(reply, dict) and reply.get("ok") is True and reply.get("sent") is True
                        and not reply.get("error") and reply.get("to") == jid
                        and isinstance(reply.get("id"), str) and _MESSAGE_ID.fullmatch(reply["id"])):
                    return reply["id"]
        except (OSError, ValueError, RecursionError, Problem):
            pass
        raise Problem("outcome_unknown")

    def send_text(self, jid, text):
        return self._send(jid, {"kind": "text", "message": text, "no_preview": True})

    def _directory(self):
        self._budget()
        self.transfers.mkdir(mode=0o700, exist_ok=True)
        info = self.transfers.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise Problem("attachment_unavailable")
        return tempfile.TemporaryDirectory(dir=self.transfers)

    def send_file(self, jid, filename, data):
        kind = _file_type(filename)
        _check_content(data, kind)
        try:
            with self._directory() as folder:
                path = Path(folder) / "upload"
                with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
                    f.write(data)
                return self._send(jid, {"kind": "file", "file": str(path), "filename": filename,
                                        "mime": kind[0], "as": "auto", "max_size_bytes": _FILE_LIMIT})
        except OSError:
            raise Problem("outcome_unknown") from None

    def download(self, jid, message_id):
        if not (_PERSON.fullmatch(jid) or _GROUP.fullmatch(jid)) or not _MESSAGE_ID.fullmatch(message_id):
            raise Problem("invalid_arguments")
        try:
            with self._directory() as folder:
                # --max-size-mb uses whole MiB. The reader checks metadata
                # first and we enforce the exact byte limit again here.
                target = str(Path(folder) / "download")
                data = self._read("media", "download", "--chat", jid, "--id", message_id,
                                  "--output", target, "--max-size-mb", str(_FILE_LIMIT // (1024 * 1024)),
                                  cap_ms=15000)
                size = data.get("bytes")
                if (data.get("chat") != jid or data.get("id") != message_id or data.get("path") != target
                        or data.get("downloaded") is not True or data.get("read_only") is not True
                        or data.get("recorded") is not False or type(size) is not int or not 0 < size <= _FILE_LIMIT):
                    raise Problem("attachment_unavailable")
                with os.fdopen(os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                    info = os.fstat(f.fileno())
                    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                            or info.st_nlink != 1 or info.st_size != size):
                        raise Problem("attachment_unavailable")
                    content = f.read(size + 1)
                    self._budget()
                    if len(content) == size:
                        return content
        except (OSError, Problem):
            pass
        raise Problem("attachment_unavailable")
