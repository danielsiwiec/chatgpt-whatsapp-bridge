"""Read a wacli archive in short, read-only SQLite snapshots. Never open session.db."""

from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
from itertools import islice
import json
from pathlib import Path
import re
import sqlite3
import time
import unicodedata


class Problem(Exception):
    """A short public error code. Never pass library errors or message data here."""

    def __init__(self, code, *, choices=None, truncated=False):
        super().__init__(code)
        self.choices = choices or []
        self.truncated = truncated


_DM = re.compile(r"[0-9]{1,20}@(?:s\.whatsapp\.net|lid)")
_GROUP = re.compile(r"[0-9]{1,20}(?:-[0-9]{1,20})?@g\.us")
_ID = re.compile(r"[A-Za-z0-9_.:-]{1,160}")
_ADDRESS = re.compile(r"(?<![\w.:-])[\w.:-]+@(?:s\.whatsapp\.net|lid|g\.us|broadcast|newsletter|c\.us)\b", re.I)
_NUMBER = re.compile(r"\+?\(?\d(?:[\s().-]{0,3}\d){6,}")
_SECRET = re.compile(
    r"\b(?:password|passphrase|recovery key|secret key|api[ _-]?key|access token|bearer)\b"
    r"|-----BEGIN [^-]*PRIVATE KEY|\bsk-[\w-]{16,}|[?&](?:key|token|code|signature|access_token)=",
    re.I,
)
_CODE = re.compile(r"\b(?:otp|2fa|passcode|verification|one.time|kod|code|pin|confirmation number)\b", re.I)
_PLACEHOLDER = re.compile(r"\[(?:hidden|address hidden|sensitive message hidden)\]|(?:…|\.{3})\d{4}\b", re.I)
_WORD = re.compile(r"[^\W_]+")
_MEDIA = {"image", "video", "audio", "document", "sticker"}
_EXTENSIONS = {"image/jpeg": ".jpg", "image/png": ".png", "application/pdf": ".pdf", "text/plain": ".txt"}
_FIELDS = {
    "recent_messages": {"contact", "chat_id", "direction", "view", "limit"},
    "unread_messages": {"limit"},
    "conversation_history": {"chat_id", "before_id", "direction", "limit"},
    "search_whatsapp": {"query", "chat_id", "direction", "limit"},
    "find_conversations": {"query", "limit"},
}

# The projection deliberately omits media keys, paths, session state and raw payloads.
_CHATS = """
    SELECT c.jid,c.kind,c.name,c.unread,c.unread_count,p.system_name,p.full_name,p.first_name
    FROM chats c LEFT JOIN contacts p ON c.jid=p.jid
    WHERE c.kind IN ('dm','group') ORDER BY c.last_message_ts DESC, c.jid
"""
_ELIGIBLE = """
    FROM messages
    WHERE deleted_at IS NULL AND revoked=0 AND deleted_for_me=0 AND payload_purged_at IS NULL
      AND COALESCE(reaction_to_id,'')='' AND ts BETWEEN 1 AND 253402300799 AND from_me IN (0,1)
      AND (COALESCE(media_type,'')<>'' OR COALESCE(text,'')<>''
           OR COALESCE(display_text,'') NOT IN ('','(message)'))
"""
_ANCHORS = "SELECT rowid,msg_id,ts,from_me " + _ELIGIBLE
_MESSAGES = """
    SELECT rowid,chat_jid,msg_id,ts,from_me,sender_name,sender_jid,
           COALESCE(NULLIF(text,''),NULLIF(media_caption,''),display_text,'') AS body,
           media_type,filename,mime_type,file_length
""" + _ELIGIBLE
# Allow for the envelope, authenticated encryption and Base64 expansion
# under the relay's 64 KiB background-result limit.
_REPLY_PAGE_BYTES = 36 * 1024
_MAX_CURSOR = 2**53 - 1
_MEMBERS = """
    SELECT p.user_jid FROM group_participants p JOIN groups g ON g.jid=p.group_jid
    WHERE p.group_jid=? AND g.left_at IS NULL ORDER BY p.user_jid
"""


def _chat_id(jid):
    return "wa_" + sha256(jid.encode()).hexdigest()[:32]


def _fold(value):
    return " ".join(unicodedata.normalize("NFKC", value or "").casefold().split())


def _query(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 160:
        raise Problem("invalid_query")
    return _fold(value)


def _mask(value):
    digits = re.sub(r"\D", "", value.split("@")[0])
    return "…" + digits[-4:] if len(digits) > 4 else "[hidden]"


def _clean(value, cap=1500):
    value = "".join(c for c in value if c in "\n\t\u200d" or unicodedata.category(c) not in ("Cc", "Cf", "Cs")).strip()
    if _SECRET.search(value) or (_CODE.search(value) and re.search(r"\d(?:[\s-]?\d){2}", value)):
        return "[sensitive message hidden]"
    value = _ADDRESS.sub(lambda m: _mask(m[0]), value)
    value = _NUMBER.sub(lambda m: _mask(m[0]), value)
    return value if len(value) <= cap else value[:cap - 1] + "…"


def _saved(chat):
    if chat["kind"] == "dm":
        for field in ("system_name", "full_name", "first_name"):
            if (value := (chat[field] or "").strip()):
                return value
    return ""


def _name(chat):
    # Never let a sender-controlled profile override an existing address-book name.
    label = _saved(chat) or chat["name"] or ""
    label = " ".join(unicodedata.normalize("NFKC", label).split())
    label = re.sub(r"\S+@\S+", "[address hidden]", _clean(label, 120))
    return label or _mask(chat["jid"])


def _fold_name(value):
    text = unicodedata.normalize("NFKD", _fold(value)).replace("ł", "l")
    return "".join(c for c in text if unicodedata.category(c) != "Mn")


def _matches(chat, terms, *, prefixes=False):
    remaining = _fold_name(_PLACEHOLDER.sub(" ", _name(chat)))
    if prefixes:
        # Require distinct ordered words. "Gar Pe" fits "Gary M. Peña", but
        # "Ann" must never silently select "Joanne".
        words = iter(_WORD.findall(remaining))
        return all(any(word.startswith(term) for word in words) for term in terms)
    # Only explicit discovery allows broader fragments and number lookups.
    for term in terms:
        _, hit, remaining = remaining.partition(term)
        if not hit:
            return False
    return True


def _choice(chat):
    return dict(chat_id=_chat_id(chat["jid"]), name=_name(chat), destination_hint=_mask(chat["jid"]),
                saved_contact=bool(_saved(chat)))


def _conversation(chat):
    return dict(**_choice(chat), is_group=chat["kind"] == "group",
                unread_count=chat["unread_count"], marked_unread=bool(chat["unread"]))


def _media(row):
    if row["media_type"] not in _MEDIA:
        raise Problem("attachment_unavailable")
    filename = re.split(r"[/\\]", row["filename"] or "")[-1]
    filename = _clean(filename, 120)
    mime = (row["mime_type"] or "").partition(";")[0].strip().lower()
    if filename in ("", ".", ".."):
        filename = "attachment" + _EXTENSIONS.get(mime, "")
    return dict(filename=filename,
                mime_type=mime if re.fullmatch(r"[\w.+-]+/[\w.+-]+", mime) else "application/octet-stream",
                size=row["file_length"])


def _message(chat, row, *, preview=False):
    name = _name(chat)
    sender = name if chat["kind"] == "dm" else _clean(row["sender_name"] or row["sender_jid"] or "Unknown", 120)
    item = dict(chat_id=_chat_id(chat["jid"]), message_id=row["msg_id"], name=name,
                sender="Me" if row["from_me"] else sender, direction="sent" if row["from_me"] else "received",
                timestamp=datetime.fromtimestamp(row["ts"], timezone.utc).isoformat(timespec="seconds"),
                text=_clean(row["body"], 240 if preview else 1500))
    if row["media_type"] in _MEDIA:
        item["attachment"] = _media(row)
    return item


def _chats(db):
    for chat in db.execute(_CHATS):
        pattern = _DM if chat["kind"] == "dm" else _GROUP
        if pattern.fullmatch(chat["jid"]):
            yield chat


def _select(db, args):
    if ("chat_id" in args) == ("contact" in args):
        raise Problem("choose_one_conversation")
    if "chat_id" in args:
        for chat in _chats(db):
            if _chat_id(chat["jid"]) == args["chat_id"]:
                return chat
        raise Problem("conversation_not_found")
    target = _fold_name(_query(args["contact"]))
    terms = _WORD.findall(target)
    if (sum(map(len, terms)) < 2 or not any(c.isalpha() for c in target)
            or not re.fullmatch(r"[\w .'’‐‑-]+", target)):
        raise Problem("invalid_query")
    candidates = (c for c in _chats(db) if c["kind"] == "dm" and _matches(c, terms, prefixes=True))
    matches = list(islice(candidates, 21))
    if not matches:
        raise Problem("contact_not_found")
    if len(matches) > 1:
        raise Problem("ambiguous_contact", choices=[_choice(c) for c in matches[:20]],
                      truncated=len(matches) > 20)
    return matches[0]


def _one(db, jid, message_id):
    if not isinstance(message_id, str) or not _ID.fullmatch(message_id):
        raise Problem("invalid_message_id")
    row = db.execute(_MESSAGES + " AND chat_jid=? AND msg_id=?", (jid, message_id)).fetchone()
    if row is None:
        raise Problem("message_not_found")
    return row


def _list_chats(db, op, args, limit):
    unread = op == "unread_messages"
    query = "" if unread else _fold_name(_query(args.get("query")))
    if not unread and not query.strip():
        raise Problem("invalid_query")
    terms = query.split()
    result, truncated = [], False
    for chat in _chats(db):
        if unread and not (chat["unread"] or chat["unread_count"]):
            continue
        if query and not _matches(chat, terms) and query not in chat["jid"].split("@")[0]:
            continue
        if len(result) == limit:
            truncated = True
            break
        item = _conversation(chat)
        if unread:
            row = db.execute(_MESSAGES + " AND chat_jid=? ORDER BY ts DESC,rowid DESC LIMIT 1", (chat["jid"],)).fetchone()
            if row and _ID.fullmatch(row["msg_id"]):
                item["preview"] = _message(chat, row, preview=True)
        result.append(item)
    output = {"conversations": result}
    if truncated:
        output["truncated"] = True
    if unread:
        output["unread_scope"] = "Local chat badges only. The latest preview may already be read."
    return output


def _list_messages(db, op, args, limit):
    chat = _select(db, args) if "contact" in args or "chat_id" in args else None
    if op == "conversation_history" and "chat_id" not in args:
        raise Problem("chat_id_required")
    view = args.get("view", "messages")
    direction = args.get("direction", "received" if op == "recent_messages" and not chat else "both")
    if direction not in ("received", "sent", "both") or view not in ("messages", "conversations"):
        raise Problem("invalid_arguments")
    query = _query(args.get("query")) if op == "search_whatsapp" else None
    sql = _MESSAGES
    params = []
    if chat:
        sql += " AND chat_jid=?"
        params.append(chat["jid"])
    if direction != "both":
        sql += " AND from_me=?"
        params.append(int(direction == "sent"))
    if "before_id" in args:
        if not chat:
            raise Problem("chat_id_required")
        before = _one(db, chat["jid"], args["before_id"])
        sql += " AND (ts,rowid)<(?,?)"
        params.extend((before["ts"], before["rowid"]))
    chats = {chat["jid"]: chat} if chat else {c["jid"]: c for c in _chats(db)}
    result, seen = [], set()
    scan_limit = 2000 if query else 10000
    scan_exhausted = truncated = False
    rows = db.execute(sql + " ORDER BY ts DESC,rowid DESC LIMIT ?", [*params, scan_limit + 1])
    for index, row in enumerate(rows):
        if index == scan_limit:
            scan_exhausted = True
            break
        jid = row["chat_jid"]
        if jid not in chats or jid in seen or not _ID.fullmatch(row["msg_id"]):
            continue
        item = _message(chats[jid], row, preview=view == "conversations")
        if query and query not in _fold(item["text"]):
            continue
        if len(result) == limit:
            truncated = True
            break
        if view == "conversations":
            seen.add(jid)
            item = {**_conversation(chats[jid]), "preview": item}
        result.append(item)
    if chat and view == "messages" and not query:
        result.reverse()
    return {view: result, **({"truncated": True} if truncated else {}),
            **({"scan_limit_reached": True} if scan_exhausted else {})}


class Reader:
    def __init__(self, path):
        self.path = Path(path).absolute()

    @contextmanager
    def _snapshot(self):
        try:
            db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True, timeout=1)
            try:
                db.row_factory = sqlite3.Row
                deadline = time.monotonic() + 5
                db.set_progress_handler(lambda: time.monotonic() > deadline, 10000)
                db.execute("PRAGMA query_only=ON")
                db.execute("PRAGMA trusted_schema=OFF")
                db.execute("BEGIN")
                yield db
            finally:
                db.close()
        except (sqlite3.Error, OSError, UnicodeError, TypeError, OverflowError, ValueError):
            raise Problem("store_unavailable") from None

    def check(self):
        with self._snapshot() as db:
            for sql, params in ((_CHATS, ()), (_MESSAGES, ()), (_MEMBERS, ("",))):
                db.execute(sql + " LIMIT 0", params)
        return True

    def read(self, op, args):
        if op not in _FIELDS:
            raise Problem("unknown_operation")
        if type(args) is not dict or set(args) - _FIELDS[op]:
            raise Problem("invalid_arguments")
        limit = args.get("limit", 5)
        if type(limit) is not int or not 1 <= limit <= 20:
            raise Problem("invalid_limit")
        with self._snapshot() as db:
            if op in ("find_conversations", "unread_messages"):
                return _list_chats(db, op, args, limit)
            return _list_messages(db, op, args, limit)

    def route(self, args):
        with self._snapshot() as db:
            chat = _select(db, args)
            jid, members = chat["jid"], []
            if chat["kind"] == "group":
                members = [row[0] for row in db.execute(_MEMBERS, (jid,))]
                if not members or not all(_DM.fullmatch(member) for member in members):
                    raise Problem("group_members_unavailable")
            return dict(chat_id=_chat_id(jid), name=_name(chat), jid=jid, members=members,
                        saved_contact=bool(_saved(chat)))

    def attachment(self, chat_id, message_id):
        with self._snapshot() as db:
            jid = _select(db, {"chat_id": chat_id})["jid"]
            return {"jid": jid, **_media(_one(db, jid, message_id))}

    def anchor(self, chat_id, after_message_id=None, *, from_now=False, arrival_order=False):
        if (type(from_now) is not bool or type(arrival_order) is not bool
                or from_now and (after_message_id is not None or arrival_order)
                or arrival_order and after_message_id is None):
            raise Problem("invalid_arguments")
        with self._snapshot() as db:
            jid = _select(db, {"chat_id": chat_id})["jid"]
            if from_now:
                # Pin the latest arrival from either side. Never send this
                # message's content or poll again from the latest row.
                row = db.execute(_ANCHORS + " AND chat_jid=? ORDER BY rowid DESC LIMIT 1",
                                 (jid,)).fetchone()
                if not row:
                    raise Problem("anchor_not_found")
            elif after_message_id is not None:
                if type(after_message_id) is not str or not _ID.fullmatch(after_message_id):
                    raise Problem("invalid_message_id")
                row = db.execute(_ANCHORS + " AND chat_jid=? AND msg_id=?",
                                 (jid, after_message_id)).fetchone()
                if not row:
                    raise Problem("message_not_found")
            else:
                row = db.execute(_ANCHORS + " AND chat_jid=? AND from_me=1 ORDER BY ts DESC,rowid DESC LIMIT 1",
                                 (jid,)).fetchone()
            if not row or not from_now and not row["from_me"]:
                raise Problem("outgoing_message_required")
            if (type(row["msg_id"]) is not str or not _ID.fullmatch(row["msg_id"])
                    or not 1 <= row["rowid"] <= _MAX_CURSOR):
                raise Problem("invalid_anchor")
            result = dict(chat_id=chat_id, after_message_id=row["msg_id"], cursor=row["rowid"])
            if from_now or arrival_order:
                result["from_now"] = True
            return result

    def replies(self, anchor):
        cursor = anchor["cursor"]
        if (type(cursor) is not int or not 1 <= cursor <= _MAX_CURSOR
                or "from_now" in anchor and anchor["from_now"] is not True):
            raise Problem("invalid_anchor")
        with self._snapshot() as db:
            chat = _select(db, {"chat_id": anchor["chat_id"]})
            sql = _MESSAGES + " AND chat_jid=? AND from_me=0 AND rowid>?"
            params = [chat["jid"], cursor]
            if anchor.get("from_now"):
                # Inbox authenticates the original chat and message binding.
                # A disappearing anchor must not strand future arrivals.
                start = db.execute("SELECT rowid FROM messages WHERE chat_jid=? AND msg_id=?",
                                   (chat["jid"], anchor["after_message_id"])).fetchone()
                if start and cursor < start["rowid"]:
                    raise Problem("invalid_anchor")
            else:
                # Legacy watches suppress historical backfills before the send.
                start = _one(db, chat["jid"], anchor["after_message_id"])
                if not start["from_me"] or cursor < start["rowid"]:
                    raise Problem("invalid_anchor")
                sql += " AND ts>=?"
                params.append(start["ts"])
            rows = db.execute(sql + " ORDER BY rowid", params)
            result = []
            remaining = _REPLY_PAGE_BYTES
            for row in rows:
                if type(row["msg_id"]) is not str or not _ID.fullmatch(row["msg_id"]):
                    continue
                if row["rowid"] > _MAX_CURSOR:
                    raise Problem("invalid_anchor")
                message = _message(chat, row)
                remaining -= len(json.dumps(message, ensure_ascii=False).encode("utf-8")) + 2
                if len(result) == 20 or remaining < 0:
                    # Return only the cursor of the last message on this page.
                    return dict(messages=result, cursor=cursor, truncated=True)
                result.append(message)
                cursor = row["rowid"]
            return dict(messages=result, cursor=cursor, truncated=False)
