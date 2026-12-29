import json
import time
import unittest
from unittest.mock import Mock

from bridge.agent import handle
from bridge.reader import Problem


class BridgeTest(unittest.TestCase):
    def setUp(self):
        self.inbox = Mock()

    def invoke(self, ms, op="connection_status", args=None):
        return handle(self.inbox, json.dumps(dict(op=op, args=args or {},
                                  deadline=time.time_ns() // 1_000_000 + ms)))

    def test_job(self):
        self.inbox.run.return_value = {"connected": False}
        self.assertEqual(self.invoke(8000), {"data": {"connected": False}})
        self.assertIsInstance(self.inbox.client.deadline, int)
        self.inbox.run.assert_called_once_with("connection_status", {})

    def test_reject_expired_or_implausible(self):
        for ms in (0, -50, 40000):
            self.assertEqual(self.invoke(ms), {"error": "deadline_exceeded"})
        self.inbox.run.assert_not_called()

    def test_error_boundary(self):
        for err in (Problem("private text"), OSError("private text")):
            self.inbox.run.side_effect = err
            self.assertEqual(self.invoke(8000), {"error": "backend_unavailable"})
        self.inbox.run.side_effect = Problem("draft_unavailable")
        self.assertEqual(self.invoke(8000), {"error": "draft_unavailable"})

    def test_contact_resolution_has_no_message_or_draft_fields(self):
        choices = [{"chat_id": f"wa_{i:032x}", "name": f"Gary {i}", "saved_contact": bool(i % 2),
                    "destination_hint": f"…{i:04d}"} for i in range(20)]
        for op, fields in (("recent_messages", {}), ("prepare_whatsapp", {"text": "Private"}),
                           ("prepare_attachment", {"filename": "private.txt", "data": "aGk="})):
            args = dict(contact="Gar", **fields)
            self.inbox.run.side_effect = Problem("ambiguous_contact", choices=choices, truncated=True)
            self.assertEqual(self.invoke(8000, op, args),
                             {"data": {"resolution": "ambiguous", "candidates": choices, "truncated": True}})
            self.inbox.run.side_effect = Problem("contact_not_found")
            self.assertEqual(self.invoke(8000, op, args),
                             {"data": {"resolution": "not_found", "candidates": [], "truncated": False}})

    def test_resolution_never_exposes_choices_on_send_or_id_lookup(self):
        for op, args in (("recent_messages", {"chat_id": "wa_1"}), ("find_conversations", {"query": "Gar"}),
                         ("send_whatsapp", {"contact": "Gar"}), ("send_attachment", {"contact": "Gar"})):
            for code in ("ambiguous_contact", "contact_not_found"):
                self.inbox.run.side_effect = Problem(code, choices=[{"name": "Private"}])
                self.assertEqual(self.invoke(8000, op, args), {"error": code})
