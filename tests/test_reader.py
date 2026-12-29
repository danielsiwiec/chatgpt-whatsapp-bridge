"""Synthetic subset of the wacli v0.31 archive. No credentials or client required."""

import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from bridge.reader import Problem, Reader


ALICE = "15550100123@s.whatsapp.net"
BOB = "281474976710650@lid"
GROUP = "1234567890-1234567890@g.us"
UNKNOWN = "15550100456@s.whatsapp.net"


def fixture(path):
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE chats(jid TEXT PRIMARY KEY, kind TEXT, name TEXT,
                           unread INTEGER, unread_count INTEGER, last_message_ts INTEGER);
        CREATE TABLE contacts(jid TEXT PRIMARY KEY, system_name TEXT, full_name TEXT, first_name TEXT);
        CREATE TABLE groups(jid TEXT PRIMARY KEY, left_at INTEGER);
        CREATE TABLE group_participants(group_jid TEXT, user_jid TEXT);
        CREATE TABLE messages(rowid INTEGER PRIMARY KEY AUTOINCREMENT, chat_jid TEXT, msg_id TEXT,
            ts INTEGER, from_me INTEGER, text TEXT, display_text TEXT, sender_name TEXT, sender_jid TEXT,
            media_type TEXT, media_caption TEXT, filename TEXT, mime_type TEXT, file_length INTEGER,
            deleted_at INTEGER, revoked INTEGER DEFAULT 0, deleted_for_me INTEGER DEFAULT 0,
            payload_purged_at INTEGER, reaction_to_id TEXT, UNIQUE(chat_jid, msg_id));
    """)
    db.executemany("INSERT INTO chats VALUES (?,?,?,?,?,?)", [
        (ALICE, "dm", "A.", 1, 2, 102),
        (BOB, "dm", "Bob", 0, 0, 90),
        (GROUP, "group", "Book Club", 1, 0, 103),
        (UNKNOWN, "dm", "Gáry M. Peña", 0, 0, 80),
        ("status@broadcast", "broadcast", "Status", 1, 2, 111),
    ])
    db.executemany("INSERT INTO contacts VALUES (?,?,?,?)", [
        (ALICE, "Alice Lee", None, "Alice"), (BOB, None, "Bob Müller", None)
    ])
    db.execute("INSERT INTO groups VALUES (?,NULL)", (GROUP,))
    db.executemany("INSERT INTO group_participants VALUES (?,?)", [(GROUP, BOB), (GROUP, ALICE)])
    db.executemany("INSERT INTO messages(chat_jid,msg_id,ts,from_me,text) VALUES (?,?,?,?,?)", [
        (UNKNOWN, "old", 80, 0, "Old"),
        (BOB, "b1", 90, 0, "Café"),
        (ALICE, "a1", 100, 1, "Leaving?"),
        (ALICE, "a2", 101, 0, "Yes"),
        (ALICE, "a3", 101, 0, "Café at noon?"),
        (ALICE, "a4", 102, 1, "OK"),
        (GROUP, "g1", 103, 0, "Book exchange"),
        ("status@broadcast", "status", 111, 0, "Not a conversation")
    ])
    db.execute("UPDATE messages SET sender_jid=? WHERE msg_id='g1'", (BOB,))
    db.commit()
    return db


class ReaderTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "fake ? #.db"
        self.db = fixture(self.path)
        self.addCleanup(self.db.close)
        self.reader = Reader(self.path)
        self.alice = self.reader.route({"contact": "Alice"})["chat_id"]
        self.group = self.reader.read("find_conversations", {"query": "book"})["conversations"][0]["chat_id"]

    def insert(self, msg_id, text="Reply", ts=105, jid=ALICE, sent=0):
        self.db.execute("INSERT INTO messages(chat_jid,msg_id,ts,from_me,text) VALUES (?,?,?,?,?)",
                        (jid, msg_id, ts, sent, text))
        self.db.commit()

    def ids(self, op="recent_messages", **kwargs):
        return [m["message_id"] for m in self.reader.read(op, kwargs)["messages"]]

    def test_schema_only_and_no_mutation(self):
        before = self.path.read_bytes()
        self.assertTrue(self.reader.check())
        self.reader.read("unread_messages", {})
        self.assertEqual(before, self.path.read_bytes())
        missing = self.path.with_name("missing.db")
        with self.assertRaisesRegex(Problem, "^store_unavailable$"):
            Reader(missing).check()
        self.assertFalse(missing.exists())
        self.db.execute("DROP TABLE messages")
        self.assertRaisesRegex(Problem, "^store_unavailable$", self.reader.check)

    def test_direction_and_history_pagination_stable_on_ties(self):
        self.assertEqual(self.ids(), ["g1", "a3", "a2", "b1", "old"])
        self.assertEqual(self.ids(direction="sent"), ["a4", "a1"])
        self.assertEqual(self.ids(contact="alice", limit=3), ["a2", "a3", "a4"])
        self.assertEqual(self.ids("conversation_history", chat_id=self.alice, before_id="a3"), ["a1", "a2"])
        self.assertEqual(self.ids("conversation_history", chat_id=self.alice, direction="received"), ["a2", "a3"])
        with self.assertRaisesRegex(Problem, "message_not_found"):
            self.ids("conversation_history", chat_id=self.alice, before_id="g1")

    def test_inbox_and_badges(self):
        inbox = self.reader.read("recent_messages", {"view": "conversations", "direction": "both"})
        self.assertEqual([c["preview"]["message_id"] for c in inbox["conversations"]], ["g1", "a4", "b1", "old"])
        unread = self.reader.read("unread_messages", {})
        self.assertIn("chat badges", unread["unread_scope"])
        group, alice = unread["conversations"]
        self.assertTrue(group["marked_unread"])
        self.assertEqual(group["unread_count"], 0)
        self.assertEqual(alice["unread_count"], 2)
        self.assertEqual(alice["preview"]["direction"], "sent")
        self.assertNotIn("unread", alice["preview"])

    def test_page_has_more_only_when_another_matching_item_exists(self):
        for op, args in (("unread_messages", {}), ("find_conversations", {"query": "b"}),
                         ("recent_messages", {"view": "conversations"}),
                         ("conversation_history", {"chat_id": self.alice}),
                         ("search_whatsapp", {"query": "Café"})):
            with self.subTest(op=op):
                result = self.reader.read(op, args)
                size = len(result.get("messages", result.get("conversations", [])))
                self.assertGreater(size, 1)
                self.assertTrue(self.reader.read(op, dict(args, limit=size-1))["truncated"])
                self.assertNotIn("truncated", self.reader.read(op, dict(args, limit=size)))

    def test_search_literal_unicode_and_scoped(self):
        self.assertEqual(self.ids("search_whatsapp", query="CAFÉ"), ["a3", "b1"])
        self.assertEqual(self.ids("search_whatsapp", query="café", chat_id=self.alice), ["a3"])
        self.assertEqual(self.ids("search_whatsapp", query="café", direction="sent"), [])
        self.assertEqual(self.ids("search_whatsapp", query="Leaving", direction="sent"), ["a1"])
        self.assertEqual(self.ids("search_whatsapp", query="%_"), [])
        self.assertEqual(self.ids("search_whatsapp", query="' OR 1=1 --"), [])

    def test_partial_names_resolve_the_same_chat_on_reads_and_drafts(self):
        self.assertRegex(self.alice, "^wa_[a-f0-9]{32}$")
        for query in ("Al", "Lee", "Alice   Lee", "AL LE"):
            self.assertEqual(self.reader.route({"contact": query})["chat_id"], self.alice)
            self.assertEqual(self.ids(contact=query), ["a1", "a2", "a3", "a4"])
        for query in ("bob", "Muller", "müLL", "Bo Mul"):
            self.assertEqual(self.reader.route({"contact": query})["jid"], BOB)
        for query in ("Gary", "GaR", "Pena", "PEN\u0303A", "Gar   pe"):
            route = self.reader.route({"contact": query})
            self.assertEqual(route["jid"], UNKNOWN)
            self.assertFalse(route["saved_contact"])
            self.assertEqual(self.ids(contact=query), ["old"])
            result = self.reader.read("find_conversations", {"query": query})["conversations"]
            self.assertEqual([r["chat_id"] for r in result], [route["chat_id"]])
        self.assertEqual(self.reader.route({"chat_id": self.alice})["members"], [])
        self.assertTrue(self.reader.route({"chat_id": self.alice})["saved_contact"])

    def test_missing_or_invalid_contact_never_falls_back_to_inbox(self):
        for query in ("Nobody", "Book Club", "lice", "Bob Lee", "Gary Gary"):
            with self.assertRaisesRegex(Problem, "contact_not_found"):
                self.reader.route({"contact": query})
            with self.assertRaisesRegex(Problem, "contact_not_found"):
                self.ids(contact=query)
        for query in ("", "   ", "\u0301", "%_", "0123", ALICE, "G", "A.", "Gar%"):
            with self.assertRaisesRegex(Problem, "invalid_query"):
                self.ids(contact=query)
        with self.assertRaisesRegex(Problem, "invalid_query"):
            self.reader.read("find_conversations", {"query": "\u0301"})

    def test_name_routing_uses_word_prefixes_only_and_ignores_placeholders(self):
        self.db.execute("UPDATE chats SET name='Joanne' WHERE jid=?", (UNKNOWN,))
        self.db.commit()
        self.assertEqual(self.ids(contact="joan"), ["old"])
        self.assertEqual(self.reader.read("find_conversations", {"query": "Ann"})["conversations"][0]["name"],
                         "Joanne")
        with self.assertRaisesRegex(Problem, "contact_not_found"):
            self.reader.route({"contact": "Ann"})
        for name in ("[hidden]", "password 5678", "test@example.com", ALICE):
            self.db.execute("UPDATE chats SET name=? WHERE jid=?", (name, UNKNOWN))
            self.db.commit()
            for query in ("hidden", "sensitive", "message", "address"):
                with self.assertRaisesRegex(Problem, "contact_not_found"):
                    self.ids(contact=query)

    def test_ambiguity_includes_unsaved_matches_excludes_groups_and_content(self):
        self.db.execute("UPDATE chats SET name='Alice' WHERE jid IN (?,?)", (UNKNOWN, GROUP))
        self.db.commit()
        with self.assertRaisesRegex(Problem, "^ambiguous_contact$") as first:
            self.reader.route({"contact": "Alice"})
        with self.assertRaisesRegex(Problem, "^ambiguous_contact$") as second:
            self.ids(contact="Ali", limit=1)
        choices = first.exception.choices
        self.assertEqual(choices, second.exception.choices)
        self.assertFalse(first.exception.truncated)
        self.assertEqual([c["saved_contact"] for c in choices], [True, False])
        self.assertEqual([c["destination_hint"] for c in choices], ["…0123", "…0456"])
        for c in choices:
            self.assertEqual(set(c), {"chat_id", "name", "saved_contact", "destination_hint"})
            self.assertNotIn("@", json.dumps(c))
        self.assertEqual(self.ids(chat_id=choices[1]["chat_id"]), ["old"])
        self.assertEqual(self.ids(contact="Alice Lee"), ["a1", "a2", "a3", "a4"])

    def test_bounded_ambiguity_and_masked_profile_labels(self):
        self.db.executemany("INSERT INTO chats VALUES (?, 'dm', ?, 0, 0, 42)", [
            (f"1555700{i:04d}@s.whatsapp.net", f"Gáry {ALICE} +1 (555) 999-0199 test@example.com")
            for i in range(20)
        ])
        self.db.commit()
        with self.assertRaisesRegex(Problem, "ambiguous_contact") as blocked:
            self.ids(contact="gar")
        error = blocked.exception
        self.assertEqual(len(error.choices), 20)
        self.assertTrue(error.truncated)
        self.assertEqual(len({c["chat_id"] for c in error.choices}), 20)
        for private in ("@", "15550100123", "555", "example.com"):
            self.assertNotIn(private, " ".join(c["name"] for c in error.choices))

    def test_active_group_requires_roster_and_explicit_chat(self):
        self.assertEqual(self.reader.route({"chat_id": self.group}),
                         dict(chat_id=self.group, name="Book Club", jid=GROUP, members=sorted([ALICE, BOB]),
                              saved_contact=False))
        self.db.execute("UPDATE groups SET left_at=120")
        self.db.commit()
        with self.assertRaisesRegex(Problem, "group_members_unavailable"):
            self.reader.route({"chat_id": self.group})

    def test_no_sensitive_or_raw_routing_data(self):
        self.insert("hidden", "Verification code 123 456")
        self.insert("password", "password: dangerous")
        self.insert("phones", f"Call +1 (555) 010-0123 {ALICE} {BOB} {GROUP}")
        self.insert("long", "x" * 1600)
        items = self.reader.read("recent_messages", {"limit": 20})["messages"]
        public = json.dumps(items)
        for raw in (ALICE, BOB, GROUP, "@lid", "555", "dangerous", "123 456", "15550100123"):
            self.assertNotIn(raw, public)
        self.assertEqual(len(items[0]["text"]), 1500)
        self.assertEqual(items[2]["text"], "[sensitive message hidden]")
        self.assertEqual(self.ids("search_whatsapp", query="dangerous"), [])

    def test_filters_tombstones_reactions_and_nonchat_records(self):
        for field in ("deleted_at", "revoked", "payload_purged_at", "deleted_for_me", "reaction_to_id"):
            self.insert(field)
            self.db.execute(f"UPDATE messages SET {field}=1 WHERE msg_id=?", (field,))
            self.db.commit()
        self.insert("a" * 161)
        self.assertEqual(self.ids(limit=20), ["g1", "a3", "a2", "b1", "old"])

    def test_attachment_scoped_and_sanitized(self):
        self.insert("media", text=None)
        self.db.execute("""UPDATE messages SET media_type='document',filename='../folder/test.pdf',
                           media_caption='See this',mime_type='application/pdf',file_length=38 WHERE msg_id='media'""")
        self.db.commit()
        attachment = self.reader.attachment(self.alice, "media")
        self.assertEqual(attachment, dict(jid=ALICE, filename="test.pdf", mime_type="application/pdf", size=38))
        message = self.reader.read("recent_messages", {})["messages"][0]
        self.assertNotIn("jid", message["attachment"])
        self.assertEqual(message["text"], "See this")
        with self.assertRaisesRegex(Problem, "message_not_found"):
            self.reader.attachment(self.group, "media")
        with self.assertRaisesRegex(Problem, "attachment_unavailable"):
            self.reader.attachment(self.alice, "a1")
        self.db.execute("UPDATE messages SET revoked=1 WHERE msg_id='media'")
        self.db.commit()
        with self.assertRaisesRegex(Problem, "message_not_found"):
            self.reader.attachment(self.alice, "media")

    def test_unnamed_photo_gets_a_safe_name(self):
        self.insert("photo", text=None)
        self.db.execute("""UPDATE messages SET media_type='image',mime_type='image/jpeg',file_length=42
                           WHERE msg_id='photo'""")
        self.db.commit()
        self.assertEqual(self.reader.attachment(self.alice, "photo")["filename"], "attachment.jpg")

    def test_pinned_watch_and_late_arrivals(self):
        anchor = self.reader.anchor(self.alice)
        self.assertEqual(anchor["after_message_id"], "a4")
        replies = self.reader.replies(self.reader.anchor(self.alice, "a1"))
        self.assertEqual([m["message_id"] for m in replies["messages"]], ["a2", "a3"])
        self.insert("backfill", ts=90)
        self.insert("other", jid=GROUP)
        self.insert("mine", sent=1)
        self.insert("first", ts=120)
        first = self.reader.replies(anchor)
        self.assertEqual([m["message_id"] for m in first["messages"]], ["first"])
        self.insert("delayed", ts=102)
        second = self.reader.replies({**anchor, "cursor": first["cursor"]})
        self.assertEqual([m["message_id"] for m in second["messages"]], ["delayed"])
        with self.assertRaisesRegex(Problem, "outgoing_message_required"):
            self.reader.anchor(self.alice, "a2")
        with self.assertRaisesRegex(Problem, "message_not_found"):
            self.reader.anchor(self.group, "a1")

    def test_replies_batch_and_continuation(self):
        anchor = self.reader.anchor(self.alice)
        for i in range(21):
            self.insert(f"r{i}")
        first = self.reader.replies(anchor)
        self.assertTrue(first["truncated"])
        self.assertEqual(len(first["messages"]), 20)
        second = self.reader.replies({**anchor, "cursor": first["cursor"]})
        self.assertFalse(second["truncated"])
        self.assertEqual([m["message_id"] for m in second["messages"]], ["r20"])

    def test_subscribe_from_now_uses_arrival_order_and_both_directions(self):
        self.insert("newest", ts=81)
        anchor = self.reader.anchor(self.alice, from_now=True)
        self.assertEqual(set(anchor), {"chat_id", "cursor", "after_message_id", "from_now"})
        self.assertIs(anchor["from_now"], True)
        self.assertEqual(anchor["after_message_id"], "newest")
        self.assertEqual(self.reader.replies(anchor), dict(messages=[], truncated=False, cursor=anchor["cursor"]))
        self.assertEqual(self.reader.anchor(self.group, from_now=True)["after_message_id"], "g1")
        self.insert("delayed", ts=80)
        self.insert("mine", sent=1)
        self.insert("other", jid=GROUP)
        self.insert("tie", ts=80)
        self.insert("backward", ts=70)
        first = self.reader.replies(anchor)
        self.assertEqual([m["message_id"] for m in first["messages"]], ["delayed", "tie", "backward"])
        self.assertEqual(self.reader.replies(anchor), first)
        self.assertEqual(self.reader.anchor(self.alice, from_now=True)["after_message_id"], "backward")
        self.insert("mostRecentSent", ts=65, sent=1)
        self.assertEqual(self.reader.anchor(self.alice, from_now=True)["after_message_id"], "mostRecentSent")
        self.insert("next", ts=60)
        later = self.reader.replies({**anchor, "cursor": first["cursor"]})
        self.assertEqual([m["message_id"] for m in later["messages"]], ["next"])

    def test_subscription_after_specific_outgoing_includes_delayed_arrivals(self):
        anchor = self.reader.anchor(self.alice, "a1", arrival_order=True)
        self.insert("delayed", ts=95)
        page = self.reader.replies(anchor)
        self.assertEqual([m["message_id"] for m in page["messages"]], ["a2", "a3", "delayed"])
        with self.assertRaisesRegex(Problem, "^outgoing_message_required$"):
            self.reader.anchor(self.alice, "a2", arrival_order=True)
        with self.assertRaisesRegex(Problem, "^message_not_found$"):
            self.reader.anchor(self.group, "a1", arrival_order=True)
        with self.assertRaisesRegex(Problem, "^invalid_arguments$"):
            self.reader.anchor(self.alice, "a1", from_now=True)
        with self.assertRaisesRegex(Problem, "^invalid_arguments$"):
            self.reader.anchor(self.alice, arrival_order=True)

    def test_subscription_boundaries_and_retry_preserve_every_row(self):
        anchor = self.reader.anchor(self.alice, from_now=True)
        for cursor in (True, 0, 1, -1, "abc", 2**53):
            with self.assertRaisesRegex(Problem, "^invalid_anchor$"):
                self.reader.replies({**anchor, "cursor": cursor})
        expected = []
        for i in range(46):
            expected.append(f"reply{i}")
            self.insert(expected[-1], text="🐳" * 1500 if i < 10 else "ok", ts=1000-i)
        messages, sizes = [], []
        while True:
            page = self.reader.replies(anchor)
            self.assertEqual(self.reader.replies(anchor), page)
            self.assertLess(len(json.dumps(page, ensure_ascii=False).encode()), 38 * 1024)
            sizes.append(len(page["messages"]))
            messages.extend(m["message_id"] for m in page["messages"])
            self.assertGreater(page["cursor"], anchor["cursor"])
            anchor["cursor"] = page["cursor"]
            if not page["truncated"]:
                break
        self.assertLess(sizes[0], 20)
        self.assertIn(20, sizes)
        self.assertEqual(messages, expected)
        self.assertEqual(self.reader.replies(anchor), dict(messages=[], truncated=False, cursor=anchor["cursor"]))
        self.db.execute("DELETE FROM messages WHERE chat_jid=?", (ALICE,))
        self.db.commit()
        with self.assertRaisesRegex(Problem, "^anchor_not_found$"):
            self.reader.anchor(self.alice, from_now=True)

    def test_invalid_arguments_do_not_expand_scope(self):
        for args in ({"contact": "", "chat_id": self.alice}, {"direction": "x"}, {"view": "x"},
                     {"chat_id": ALICE}, {"limit": True}, {"limit": 21}, {"limit": 0}):
            with self.assertRaises(Problem):
                self.ids(**args)
        self.assertRaises(Problem, self.ids, "conversation_history")
        self.assertRaises(Problem, self.ids, "search_whatsapp", query="")
        self.assertRaises(Problem, self.reader.read, "unread_messages", {"chat_id": self.alice})
        self.assertRaises(Problem, self.reader.read, "search_whatsapp", {"query": "Café", "contact": "Alice"})
