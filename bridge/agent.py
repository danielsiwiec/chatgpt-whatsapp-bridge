"""Backend for the signed transport. No HTTP listener or request logs."""
import json
import os
from pathlib import Path
import re
import subprocess
import time

from .actions import Inbox
from .client import Client
from .reader import Problem, Reader


def handle(inbox, line):
    try:
        job = json.loads(line)
        now = time.time_ns() // 1_000_000
        deadline = job["deadline"]
        if type(deadline) is not int or not now + 500 < deadline <= now + 20000:
            raise Problem("deadline_exceeded")
        inbox.client.deadline = deadline
        return {"data": inbox.run(job["op"], job["args"])}
    except Problem as exc:
        code = str(exc)
        if (code in ("ambiguous_contact", "contact_not_found")
                and job.get("op") in ("recent_messages", "prepare_whatsapp", "prepare_attachment")
                and isinstance(job.get("args"), dict) and "contact" in job["args"]):
            ambiguous = code == "ambiguous_contact"
            return {"data": {"resolution": "ambiguous" if ambiguous else "not_found",
                             "candidates": exc.choices if ambiguous else [],
                             "truncated": exc.truncated if ambiguous else False}}
        if re.fullmatch("[a-z][a-z0-9_]{0,63}", code):
            return {"error": code}
    except Exception:
        pass
    return {"error": "backend_unavailable"}


def run(root, send):
    inbox = Inbox(Reader(root / "store" / "wacli.db"), Client(root), allow_send=send)
    with subprocess.Popen([root / "Transport", "run"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as channel:
        try:
            while True:
                line = channel.stdout.readline(1_150_002)
                if not line.endswith(b"\n") or len(line) > 1_150_001:
                    return 1
                encoded = json.dumps(handle(inbox, line), ensure_ascii=False, separators=(",", ":")).encode()
                if len(encoded) > 1_149_000:
                    encoded = b'{"error":"reply_too_large"}'
                channel.stdin.write(encoded + b"\n")
                channel.stdin.flush()
        finally:
            if channel.poll() is None:
                channel.terminate()
