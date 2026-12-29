"""Offline contract tests for one enrolled WhatsApp inbox."""

import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

from bridge.actions import Inbox
from bridge.reader import Problem, Reader
from tests.test_reader import ALICE, UNKNOWN, fixture


CHAT = "wa_" + "a" * 32
ACCOUNT = "12025550102@s.whatsapp.net"
PEER = "12025550101@s.whatsapp.net"
TARGET = {"contact": "Ann"}
TEXT = "Dinner at six?\n🍜"
FILE = b"Hello, Ann!\n"


def encoded(content):
    return base64.b64encode(content).decode("ascii")


def submission(draft):
    return {key: draft[key] for key in ("draft_id", "chat_id", "text", "filename", "sha256")
            if key in draft}


class ActionsTest(unittest.TestCase):
    def setUp(self):
        self.reader = Mock()
        self.reader.route.return_value = dict(chat_id=CHAT, jid=PEER, name="Ann Doe", members=[], saved_contact=True)
        self.client = Mock()
        self.client.health.return_value = True
        self.client.account.return_value = ACCOUNT
        self.client.send_text.return_value = "msg1"
        self.client.send_file.return_value = "msg2"
        self.inbox = Inbox(self.reader, self.client, allow_send=True)
        self.call = self.inbox.run

    def prepare(self, text=TEXT):
        return self.call("prepare_whatsapp", {**TARGET, "text": text})

    def prepare_file(self, name="note.txt", data=FILE):
        return self.call("prepare_attachment", {**TARGET, "filename": name, "data": encoded(data)})

    def test_status_unpaired_or_no_store_never_fetches_messages(self):
        self.client.account.return_value = ""
        self.assertFalse(self.call("connection_status", {})["connected"])
        self.reader.check.assert_not_called()
        self.client.account.return_value = ACCOUNT
        self.reader.check.side_effect = Problem("store_unavailable")
        self.assertFalse(self.call("connection_status", {})["read_access"])
        self.reader.check.side_effect = None
        status = self.call("connection_status", {})
        self.assertTrue(status["read_access"] and status["connected"] and status["writes_enabled"])
        self.assertNotIn(ACCOUNT, json.dumps(status))
        self.reader.read.assert_not_called()

    def test_read_only_by_default(self):
        inbox = Inbox(self.reader, self.client)
        self.assertFalse(inbox.run("connection_status", {})["writes_enabled"])
        for op in ("prepare_whatsapp", "send_whatsapp", "prepare_attachment", "send_attachment"):
            with self.assertRaisesRegex(Problem, "writes_disabled"):
                inbox.run(op, {})
        self.reader.route.assert_not_called()
        self.reader.read.return_value = {"messages": []}
        for op in ("recent_messages", "search_whatsapp", "conversation_history",
                   "unread_messages", "find_conversations"):
            args = {"limit": 4}
            self.assertEqual(inbox.run(op, args), {"messages": []})
            self.reader.read.assert_called_with(op, args)
        with self.assertRaises(Problem):
            inbox.run("arbitrary", {})

    def test_prepare_resolves_saved_name_without_exposing_addresses(self):
        draft = self.prepare()
        self.assertEqual(uuid.UUID(draft["draft_id"]).version, 4)
        self.assertEqual(draft["confirmation_name"], "Ann Doe")
        self.assertEqual(draft["destination_hint"], "…0101")
        self.assertTrue(draft["saved_contact"])
        self.assertFalse(draft["unverified_display_name"])
        self.assertEqual(draft["expires_in_seconds"], 180)
        self.assertNotIn("@", json.dumps(draft))
        self.client.send_text.assert_not_called()
        result = self.call("send_whatsapp", submission(draft))
        self.assertEqual(result, dict(chat_id=CHAT, draft_id=draft["draft_id"],
                                     message_id="msg1", status="submitted"))
        self.client.send_text.assert_called_once_with(PEER, TEXT)
        self.assertEqual(self.reader.route.call_count, 2)

    def test_partial_profile_name_review_and_recheck_for_both_draft_types(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "synthetic.db"
            db = fixture(path)
            try:
                run = Inbox(Reader(path), self.client, allow_send=True).run
                for kind, details in (("whatsapp", {"text": TEXT}),
                                      ("attachment", {"filename": "note.txt", "data": encoded(FILE)})):
                    db.execute("UPDATE chats SET name='Gáry M. Peña' WHERE jid=?", (UNKNOWN,))
                    db.commit()
                    chat = run("recent_messages", {"contact": "Gar pe"})["messages"][0]["chat_id"]
                    draft = run("prepare_" + kind, {"contact": "Gary", **details})
                    self.assertEqual(draft["chat_id"], chat)
                    self.assertTrue(draft["unverified_display_name"])
                    self.assertFalse(draft["saved_contact"])
                    self.assertEqual(draft["destination_hint"], "…0456")
                    self.assertEqual(draft["confirmation_name"], "Unverified WhatsApp name “Gáry M. Peña” (…0456)")
                    self.assertNotIn("@", json.dumps(draft))
                    db.execute("UPDATE chats SET name='Gary Other' WHERE jid=?", (UNKNOWN,))
                    db.commit()
                    with self.assertRaisesRegex(Problem, "recipient_changed"):
                        run("send_" + kind, submission(draft))
                    with self.assertRaisesRegex(Problem, "draft_unavailable"):
                        run("send_" + kind, submission(draft))
                self.client.send_text.assert_not_called()
                self.client.send_file.assert_not_called()
            finally:
                db.close()

    def test_profile_impersonation_cannot_bypass_disambiguation(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "synthetic.db"
            db = fixture(path)
            try:
                run = Inbox(Reader(path), self.client, allow_send=True).run
                draft = run("prepare_whatsapp", {"contact": "Ali", "text": TEXT})
                db.execute("UPDATE chats SET name='Alice Lee' WHERE jid=?", (UNKNOWN,))
                db.commit()
                for op, args in (
                    ("send_whatsapp", submission(draft)),
                    ("recent_messages", {"contact": "Ali"}),
                    ("prepare_whatsapp", {"contact": "Alice Lee", "text": TEXT}),
                    ("prepare_attachment", {"contact": "Lee", "filename": "note.txt", "data": encoded(FILE)}),
                ):
                    with self.assertRaisesRegex(Problem, "ambiguous_contact") as caught:
                        run(op, args)
                    self.assertEqual([c["saved_contact"] for c in caught.exception.choices], [True, False])
                choices = caught.exception.choices
                chosen = run("prepare_whatsapp", {"chat_id": choices[0]["chat_id"], "text": TEXT})
                self.assertEqual(chosen["confirmation_name"], "Alice Lee")
                self.assertTrue(chosen["saved_contact"])
                run("send_whatsapp", submission(chosen))
                self.client.send_text.assert_called_once_with(ALICE, TEXT)
                self.client.send_file.assert_not_called()
            finally:
                db.close()

    def test_candidate_list_does_not_cross_accounts(self):
        self.client.account.side_effect = [ACCOUNT, PEER]
        self.reader.read.side_effect = Problem("ambiguous_contact", choices=[{"name": "private"}])
        with self.assertRaisesRegex(Problem, "account_changed") as blocked:
            self.call("recent_messages", {"contact": "Ann"})
        self.assertEqual(blocked.exception.choices, [])

    def test_expiry_replacement_and_bad_preparations(self):
        with patch("bridge.actions.time.monotonic") as clock:
            clock.return_value = 100
            drafted = submission(self.prepare())
            clock.return_value = 280
            with self.assertRaisesRegex(Problem, "draft_unavailable"):
                self.call("send_whatsapp", drafted)
        old = submission(self.prepare("A" * 1500))
        self.prepare_file()
        with self.assertRaisesRegex(Problem, "draft_unavailable"):
            self.call("send_whatsapp", old)
        for text in ("A" * 1501, "", " ", "a\u202eb", "a\0b", None, PEER):
            with self.assertRaises(Problem):
                self.prepare(text)
        for args in ({"text": TEXT}, {**TARGET, "chat_id": CHAT, "text": TEXT}):
            with self.assertRaises(Problem):
                self.call("prepare_whatsapp", args)
        self.client.send_text.assert_not_called()

    def test_changed_review_consumes_draft(self):
        for changed in ({"chat_id": "other"}, {"text": "é"}, {"jid": PEER}):
            original = submission(self.prepare("e\u0301"))
            with self.assertRaisesRegex(Problem, "draft_mismatch"):
                self.call("send_whatsapp", {**original, **changed})
            with self.assertRaisesRegex(Problem, "draft_unavailable"):
                self.call("send_whatsapp", original)
        self.client.send_text.assert_not_called()

    def test_group_membership_and_name_rechecked(self):
        route = self.reader.route.return_value
        route.update(jid="123456789-123456@g.us", members=[ACCOUNT, PEER], name="Dinner")
        draft = self.call("prepare_whatsapp", {"chat_id": CHAT, "text": TEXT})
        self.assertEqual(draft["member_count"], 2)
        self.assertNotIn("@", json.dumps(draft))
        route["members"].append("12025550103@lid")
        with self.assertRaisesRegex(Problem, "recipient_changed"):
            self.call("send_whatsapp", submission(draft))
        draft = self.call("prepare_whatsapp", {"chat_id": CHAT, "text": TEXT})
        route["name"] = "Different group"
        with self.assertRaisesRegex(Problem, "recipient_changed"):
            self.call("send_whatsapp", submission(draft))
        self.client.send_text.assert_not_called()

    def test_account_change_blocks_send_and_reads(self):
        draft = submission(self.prepare())
        self.client.account.return_value = PEER
        with self.assertRaisesRegex(Problem, "account_changed"):
            self.call("send_whatsapp", draft)
        with self.assertRaisesRegex(Problem, "account_changed"):
            self.call("recent_messages", {})
        self.client.send_text.assert_not_called()
        self.reader.read.assert_not_called()

    def test_health_gate_and_uncertain_outcome(self):
        draft = submission(self.prepare())
        self.client.health.return_value = False
        with self.assertRaisesRegex(Problem, "connection_unavailable"):
            self.call("send_whatsapp", draft)
        self.client.send_text.assert_not_called()
        self.client.health.return_value = True
        draft = submission(self.prepare())
        self.client.send_text.side_effect = Problem("outcome_unknown")
        result = self.call("send_whatsapp", draft)
        self.assertEqual(result["status"], "uncertain")
        self.assertNotIn("message_id", result)
        with self.assertRaisesRegex(Problem, "draft_unavailable"):
            self.call("send_whatsapp", draft)
        self.client.send_text.assert_called_once()

    def test_concurrent_submission_consumed_once(self):
        draft = submission(self.prepare())

        def send(_):
            try:
                return self.call("send_whatsapp", draft)["status"]
            except Problem as error:
                return str(error)

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertCountEqual(pool.map(send, range(2)), ["submitted", "draft_unavailable"])
        self.client.send_text.assert_called_once()

    def test_files_bound_to_hash_name_and_destination(self):
        draft = self.prepare_file()
        self.assertEqual(draft["sha256"], hashlib.sha256(FILE).hexdigest())
        self.assertEqual(draft["size"], len(FILE))
        self.assertNotIn("data", draft)
        with self.assertRaisesRegex(Problem, "draft_mismatch"):
            self.call("send_attachment", {**submission(draft), "sha256": "0" * 64})
        self.client.send_file.assert_not_called()
        draft = submission(self.prepare_file())
        result = self.call("send_attachment", draft)
        self.assertEqual(result["message_id"], "msg2")
        self.client.send_file.assert_called_once_with(PEER, "note.txt", FILE)
        with self.assertRaisesRegex(Problem, "draft_unavailable"):
            self.call("send_attachment", draft)

    def test_large_upload_sequential_bound_and_verified_before_draft(self):
        step = 768 * 1024
        data = b"%PDF-" + b"f" * (2 * 1024 * 1024 - 5)
        fields = dict(**TARGET, filename="file.pdf", transfer_id=str(uuid.uuid4()), size=len(data),
                      sha256=hashlib.sha256(data).hexdigest())

        def chunk(offset, **updates):
            frame = {**fields, "offset": offset, "data": encoded(data[offset:offset + step]), **updates}
            return self.call("prepare_attachment", frame)

        first = chunk(0)
        self.assertEqual(first, {"transfer_id": fields["transfer_id"], "offset": step})
        self.assertIsNone(self.inbox._draft)
        for update in ({"contact": "Bob"}, {"filename": "b.pdf"}, {"transfer_id": str(uuid.uuid4())},
                       {"sha256": "0"*64}, {"data": encoded(b"too short")}):
            with self.assertRaises(Problem):
                chunk(step, **update)
        with self.assertRaises(Problem):
            chunk(step * 2)
        self.assertEqual(chunk(step)["offset"], step*2)
        with self.assertRaises(Problem):
            chunk(step)
        with self.assertRaisesRegex(Problem, "invalid_transfer"):
            chunk(step * 2, data=encoded(b"x" * (len(data) - step * 2)))
        self.assertIsNone(self.inbox._draft)
        self.assertIsNone(self.inbox._upload)
        chunk(0)
        chunk(step)
        draft = chunk(step * 2)
        self.assertEqual(draft["size"], len(data))
        self.assertEqual(draft["sha256"], fields["sha256"])
        self.assertIsNone(self.inbox._upload)
        self.client.send_file.assert_not_called()
        self.call("send_attachment", submission(draft))
        self.client.send_file.assert_called_once_with(PEER, "file.pdf", data)

    def test_large_download_is_loaded_once_and_bound_to_exact_message(self):
        data = b"%PDF-" + b"x" * (2 * 1024 * 1024 - 5)
        self.reader.attachment.return_value = dict(jid=PEER, filename="a.pdf", mime_type="application/pdf",
                                                   size=len(data))
        self.client.download.return_value = data
        source = dict(chat_id=CHAT, message_id="msg1")
        first = self.call("read_attachment", source)
        step = 768 * 1024
        self.assertEqual(first["offset"], 0)
        self.assertEqual(first["size"], len(data))
        self.assertEqual(first["sha256"], hashlib.sha256(data).hexdigest())
        self.assertEqual(len(base64.b64decode(first["data"])), step)
        frame = dict(**source, transfer_id=first["transfer_id"], offset=step)
        for update in ({"offset": step*2}, {"transfer_id": str(uuid.uuid4())}, {"chat_id": "wa_b"},
                       {"message_id": "msg2"}, {"offset": True}):
            with self.assertRaises(Problem):
                self.call("read_attachment", {**frame, **update})
        second = self.call("read_attachment", frame)
        third = self.call("read_attachment", {**frame, "offset": step*2})
        self.assertEqual(b"".join(base64.b64decode(p["data"]) for p in (first, second, third)), data)
        self.client.download.assert_called_once_with(PEER, "msg1")
        self.assertIsNone(self.inbox._download_cache)
        with self.assertRaises(Problem):
            self.call("read_attachment", frame)

    def test_incomplete_file_transfers_expire_and_new_drafts_replace_them(self):
        step = 768 * 1024
        raw = b"a" * (step + 1)
        frame = dict(**TARGET, filename="file.txt", transfer_id=str(uuid.uuid4()), size=len(raw),
                     sha256=hashlib.sha256(raw).hexdigest(), offset=0, data=encoded(raw[:step]))
        final = {**frame, "offset": step, "data": encoded(raw[step:])}
        with patch("bridge.actions.time.monotonic", return_value=1):
            self.call("prepare_attachment", frame)
            self.reader.attachment.return_value = dict(jid=PEER, filename="a.txt", mime_type="text/plain",
                                                       size=len(raw))
            self.client.download.return_value = raw
            self.call("read_attachment", {"chat_id": CHAT, "message_id": "msg1"})
        with patch("bridge.actions.time.monotonic", return_value=62):
            with self.assertRaisesRegex(Problem, "invalid_transfer"):
                self.call("prepare_attachment", final)
        self.assertIsNone(self.inbox._upload)
        self.assertIsNone(self.inbox._download_cache)
        self.call("prepare_attachment", frame)
        self.prepare()
        self.assertIsNone(self.inbox._upload)
        self.client.send_file.assert_not_called()

    def test_filename_content_and_size_validation(self):
        for name in ("../note.txt", "/note.txt", "D:\\note.txt", "no:te.txt",
                     "a\n.txt", "a.exe", ".txt", "a.jpeg", "a.png", "a.pdf"):
            with self.subTest(name=name), self.assertRaisesRegex(Problem, "unsupported_attachment"):
                self.prepare_file(name)
        for data in (b"\xff", b"\x00test", b"", b"a" * (2 * 1024 * 1024 + 1)):
            with self.assertRaises(Problem):
                self.prepare_file(data=data)
        for name, data in (("a.PDF", b"%PDF-1.4"), ("a.jpeg", b"\xff\xd8\xff\xe0"),
                           ("a.png", b"\x89PNG\r\n\x1a\n"), ("a.txt", b"a" * (512 * 1024))):
            self.assertEqual(self.prepare_file(name, data)["size"], len(data))
        with self.assertRaises(Problem):
            self.call("prepare_attachment", {**TARGET, "filename": "a.txt", "data": "not base64!"})

    def test_download_validates_metadata_before_transfer_and_size_after(self):
        metadata = dict(jid=PEER, filename="note.txt", mime_type="text/plain", size=2 * 1024 * 1024 + 1)
        self.reader.attachment.return_value = metadata
        args = dict(chat_id=CHAT, message_id="msg1")
        with self.assertRaisesRegex(Problem, "attachment_too_large"):
            self.call("read_attachment", args)
        metadata.update(size=len(FILE), mime_type="image/png")
        with self.assertRaisesRegex(Problem, "unsupported_attachment"):
            self.call("read_attachment", args)
        self.client.download.assert_not_called()
        metadata.update(mime_type="text/plain")
        self.client.download.return_value = FILE
        self.assertEqual(self.call("read_attachment", args),
                         dict(filename="note.txt", mime_type="text/plain", size=len(FILE), data=encoded(FILE)))
        self.client.download.assert_called_once_with(PEER, "msg1")
        self.client.download.return_value = FILE[:-1]
        with self.assertRaisesRegex(Problem, "attachment_unavailable"):
            self.call("read_attachment", args)

    def test_watch_remains_bound_to_account_after_restart(self):
        pinned = dict(chat_id=CHAT, after_message_id="msg1", cursor=10)
        self.reader.anchor.return_value = pinned
        anchor = self.call("await_reply", {"chat_id": CHAT})
        self.reader.anchor.assert_called_once_with(CHAT, None)
        self.assertRegex(anchor["account_tag"], "^[a-f0-9]{64}$")
        self.assertNotIn(ACCOUNT, json.dumps(anchor))
        self.reader.replies.return_value = dict(messages=[], cursor=10, truncated=False)
        self.assertEqual(Inbox(self.reader, self.client).run("poll_reply", anchor)["cursor"], 10)
        self.reader.replies.assert_called_once_with(pinned)
        self.client.account.return_value = PEER
        with self.assertRaisesRegex(Problem, "account_changed"):
            Inbox(self.reader, self.client).run("poll_reply", anchor)
        self.reader.replies.assert_called_once()

    def test_persistent_reply_requires_exact_scope_even_after_anchor_disappears(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "synthetic.db"
            db = fixture(path)
            try:
                reader = Reader(path)
                chat = reader.route({"contact": "Alice"})["chat_id"]
                other = reader.route({"contact": "Bob"})["chat_id"]
                run = Inbox(reader, self.client).run
                anchor = run("await_reply", {"chat_id": chat, "from_now": True})
                self.assertEqual(set(anchor), {"chat_id", "after_message_id", "cursor", "account_tag", "from_now"})
                self.assertRegex(anchor["account_tag"], "^[a-f0-9]{64}$")
                self.assertEqual(anchor, run("await_reply", {
                    "chat_id": chat, "after_message_id": "a4", "arrival_order": True}))
                db.execute("DELETE FROM messages WHERE msg_id='a4'")
                db.execute("""INSERT INTO messages(chat_jid,msg_id,ts,from_me,text)
                              VALUES (?, 'new', 99, 0, 'Reply')""", (ALICE,))
                db.commit()
                run = Inbox(reader, self.client).run
                self.assertEqual([m["message_id"] for m in run("poll_reply", anchor)["messages"]], ["new"])
                for update in ({"chat_id": other}, {"after_message_id": "a1"}, {"account_tag": "0" * 64},
                               {"from_now": False}, {"from_now": 1}, {"skip": 1}):
                    with self.assertRaises(Problem):
                        run("poll_reply", {**anchor, **update})
                with self.assertRaisesRegex(Problem, "^account_changed$"):
                    run("poll_reply", {k: v for k, v in anchor.items() if k != "from_now"})
                self.client.account.return_value = PEER
                with self.assertRaisesRegex(Problem, "^account_changed$"):
                    Inbox(reader, self.client).run("poll_reply", anchor)
            finally:
                db.close()

    def test_invalid_persistent_anchor_options_are_rejected(self):
        for args in ({"from_now": True, "after_message_id": "a1"}, {"from_now": 1},
                     {"from_now": False}, {"from_now": "yes"}, {"arrival_order": True},
                     {"arrival_order": False, "after_message_id": "a1"}, {"after_message_id": None},
                     {"from_now": True, "extra": 1}):
            with self.assertRaisesRegex(Problem, "^invalid_arguments$"):
                self.call("await_reply", {"chat_id": CHAT, **args})
        self.reader.anchor.assert_not_called()
