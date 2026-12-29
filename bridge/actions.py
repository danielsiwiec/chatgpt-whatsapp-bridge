"""Local WhatsApp action boundary. Drafts exist only in this process."""

import base64
import hashlib
import re
import threading
import time
import unicodedata
import uuid
from dataclasses import dataclass

from .reader import Problem


_READS = {"recent_messages", "unread_messages", "search_whatsapp",
          "conversation_history", "find_conversations"}
_PREPARE = {"prepare_whatsapp", "prepare_attachment"}
_SEND = {"send_whatsapp", "send_attachment"}
_FILE_LIMIT = 512 * 1024
_DRAFT_SECONDS = 180
_JID = re.compile(r"@(?:s\.whatsapp\.net|lid|g\.us|broadcast|newsletter|c\.us)\b", re.I)
_PERSON = re.compile(r"[0-9]{1,20}@(?:s\.whatsapp\.net|lid)")
_GROUP = re.compile(r"[0-9]{1,20}(?:-[0-9]{1,20})?@g\.us")
_TYPES = {
    "txt": ("text/plain", b""),
    "pdf": ("application/pdf", b"%PDF-"),
    "png": ("image/png", b"\x89PNG\r\n\x1a\n"),
    "jpg": ("image/jpeg", b"\xff\xd8\xff"),
    "jpeg": ("image/jpeg", b"\xff\xd8\xff"),
}


def _require(condition, code="invalid_arguments"):
    if not condition:
        raise Problem(code)


def _watch_scope(account, anchor):
    if "from_now" not in anchor:
        return account
    # A persistent selector survives the original message being deleted.
    # Bind its immutable fields to the same account across worker restarts.
    _require(anchor["from_now"] is True and isinstance(anchor["chat_id"], str)
             and isinstance(anchor["after_message_id"], str))
    scope = "\0".join(("whatsapp/arrival/v1", account, anchor["chat_id"], anchor["after_message_id"]))
    return hashlib.sha256(scope.encode()).hexdigest()


def _displayable(value, limit, *, multiline=False):
    allowed = "\n\u200d" if multiline else "\u200d"
    return (type(value) is str and 0 < len(value) <= limit and not _JID.search(value)
            and any(unicodedata.category(c)[0] in "LNPS" for c in value)
            and all(c in allowed or unicodedata.category(c) not in {"Cc", "Cf", "Cs", "Zp", "Zl"}
                    for c in value))


def _file_type(name):
    _require(_displayable(name, 180) and name == name.strip()
             and len(name.encode()) <= 255 and not name.startswith(".")
             and not any(c in name for c in "/\\:") and "." in name, "unsupported_attachment")
    kind = _TYPES.get(name.rsplit(".", 1)[1].lower())
    _require(kind, "unsupported_attachment")
    return kind


def _check_content(data, kind):
    _require(isinstance(data, bytes) and data, "attachment_unavailable")
    _require(len(data) <= _FILE_LIMIT, "attachment_too_large")
    mime, magic = kind
    _require(data.startswith(magic), "unsupported_attachment")
    if mime == "text/plain":
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            raise Problem("unsupported_attachment") from None
        _require(all(c in "\n\r\t" or unicodedata.category(c) != "Cc" for c in text),
                 "unsupported_attachment")


def _decode_file(name, encoded):
    kind = _file_type(name)
    _require(type(encoded) is str)
    _require(len(encoded) <= 4 * ((_FILE_LIMIT + 2) // 3), "attachment_too_large")
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise Problem("invalid_arguments") from None
    _require(base64.b64encode(data).decode("ascii") == encoded)
    _check_content(data, kind)
    return data


@dataclass(frozen=True, repr=False)
class _Destination:
    chat_id: str
    jid: str
    name: str
    members: tuple[str, ...]
    saved_contact: bool

    def review(self):
        digits = self.jid.split("@")[0].replace("-", "")
        hint = "…" + digits[-4:] if len(digits) > 4 else "[hidden]"
        unverified = not self.members and not self.saved_contact
        confirmation = self.name
        if self.members:
            hint = f"group {hint}"
        elif unverified:
            # A profile may imitate a saved name. Always bind review to our own
            # label and independently derived suffix, never the profile alone.
            label = self.name.replace("“", "'").replace("”", "'")
            confirmation = f"Unverified WhatsApp name “{label}” ({hint})"
        return {"confirmation_name": confirmation, "destination_hint": hint,
                "saved_contact": self.saved_contact, "unverified_display_name": unverified,
                "is_group": bool(self.members), "member_count": len(self.members)}


@dataclass(repr=False)
class _Draft:
    selector: dict
    destination: _Destination
    expected: dict
    file: bytes | None
    expires: float


class Inbox:
    def __init__(self, reader, client, allow_send=False):
        self.reader = reader
        self.client = client
        self.allow_send = allow_send is True
        self._bound = None
        self._draft = None
        self._lock = threading.Lock()

    def _identity(self):
        account = self.client.account()
        if not account or type(account) is not str:
            self._draft = None
            raise Problem("account_unavailable")
        if self._bound is None:
            self._bound = account
        if account != self._bound:
            self._draft = None
            raise Problem("account_changed")
        return hashlib.sha256(b"whatsapp/watch/account/v1\0" + account.encode()).hexdigest()

    def _status(self):
        connected = readable = False
        try:
            self._identity()
            self.reader.check()
            readable = True
            connected = self.client.health() is True
        except Problem:
            pass
        return {"connected": connected, "read_access": readable,
                "writes_enabled": connected and self.allow_send,
                "send_policy": "chat_review" if self.allow_send else "disabled",
                "attachments_enabled": readable}

    def _lookup(self, method, *args):
        try:
            return method(*args)
        except Problem as exc:
            # Candidate labels are account data, even when resolution fails.
            if exc.choices:
                self._identity()
            raise

    def run(self, op, args):
        # Serialize consumption and revalidation even when two callers race.
        _require(type(op) is str and type(args) is dict)
        with self._lock:
            if self._draft and self._draft.expires <= time.monotonic():
                self._draft = None
            if op == "connection_status":
                _require(not args)
                return self._status()
            if op in _PREPARE | _SEND:
                _require(self.allow_send, "writes_disabled")
                if op in _SEND:
                    return self._submit(op, args)
                self._draft = None
            tag = self._identity()
            self.reader.check()
            if op in _READS:
                result = self._lookup(self.reader.read, op, args)
            elif op == "await_reply":
                if "from_now" in args:
                    _require(set(args) == {"chat_id", "from_now"} and args["from_now"] is True)
                    anchor = self.reader.anchor(args["chat_id"], from_now=True)
                elif "arrival_order" in args:
                    _require(set(args) == {"chat_id", "after_message_id", "arrival_order"}
                             and args["arrival_order"] is True and type(args["after_message_id"]) is str)
                    anchor = self.reader.anchor(args["chat_id"], args["after_message_id"], arrival_order=True)
                else:
                    _require(set(args) == {"chat_id"} or set(args) == {"chat_id", "after_message_id"}
                             and type(args["after_message_id"]) is str)
                    anchor = self.reader.anchor(args["chat_id"], args.get("after_message_id"))
                result = {**anchor, "account_tag": _watch_scope(tag, anchor)}
            elif op == "poll_reply":
                fields = {"chat_id", "after_message_id", "cursor", "account_tag"}
                _require(set(args) in (fields, fields | {"from_now"}))
                _require(args["account_tag"] == _watch_scope(tag, args), "account_changed")
                result = self.reader.replies({k: v for k, v in args.items() if k != "account_tag"})
            elif op == "read_attachment":
                result = self._download(args)
            elif op in _PREPARE:
                return self._prepare(op, args)
            else:
                raise Problem("invalid_operation")
            self._identity()
            return result

    def _destination(self, selector):
        route = self._lookup(self.reader.route, selector)
        jid, members = route["jid"], tuple(route["members"])
        _require(("chat_id" not in selector or selector["chat_id"] == route["chat_id"])
                 and not ("contact" in selector and members), "unverified_route")
        _require((_PERSON.fullmatch(jid) and not members)
                 or (_GROUP.fullmatch(jid) and members and len(set(members)) == len(members)
                     and all(_PERSON.fullmatch(member) for member in members)), "unverified_route")
        _require(_displayable(route["name"], 256), "unverified_route")
        return _Destination(route["chat_id"], jid, route["name"], members,
                            not members and route.get("saved_contact") is True)

    def _prepare(self, op, args):
        file = op == "prepare_attachment"
        fields = {"filename", "data"} if file else {"text"}
        _require(set(args) in (fields | {"contact"}, fields | {"chat_id"}))
        selector = {k: v for k, v in args.items() if k not in fields}
        if file:
            data = _decode_file(args["filename"], args["data"])
            reviewed = {"filename": args["filename"], "sha256": hashlib.sha256(data).hexdigest()}
        else:
            _require(_displayable(args["text"], 1500, multiline=True))
            data, reviewed = None, {"text": args["text"]}
        dest = self._destination(selector)
        self._identity()
        expected = {"draft_id": str(uuid.uuid4()), "chat_id": dest.chat_id, **reviewed}
        self._draft = _Draft(selector, dest, expected, data, time.monotonic() + _DRAFT_SECONDS)
        return {**expected, **dest.review(), "expires_in_seconds": _DRAFT_SECONDS,
                **({"size": len(data)} if file else {})}

    def _submit(self, op, args):
        draft = self._draft
        _require(draft and args.get("draft_id") == draft.expected["draft_id"], "draft_unavailable")
        # Any attempt with the right ID consumes it, including malformed sends.
        self._draft = None
        _require(args == draft.expected and (op == "send_attachment") == (draft.file is not None),
                 "draft_mismatch")
        self._identity()
        self.reader.check()
        _require(self.client.health() is True, "connection_unavailable")
        _require(self._destination(draft.selector) == draft.destination, "recipient_changed")
        self._identity()
        _require(time.monotonic() < draft.expires, "draft_unavailable")
        result = {"draft_id": draft.expected["draft_id"], "chat_id": draft.destination.chat_id,
                  "status": "uncertain"}
        # The client may raise after WhatsApp accepted the request. A timeout
        # or unusable acknowledgement must never result in a second attempt.
        try:
            if draft.file is None:
                mid = self.client.send_text(draft.destination.jid, draft.expected["text"])
            else:
                mid = self.client.send_file(draft.destination.jid, draft.expected["filename"], draft.file)
            if type(mid) is str and re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", mid):
                result.update(status="submitted", message_id=mid)
        except Exception:
            pass
        return result

    def _download(self, args):
        _require(set(args) == {"chat_id", "message_id"})
        meta = self.reader.attachment(args["chat_id"], args["message_id"])
        name, size = meta["filename"], meta["size"]
        kind = _file_type(name)
        _require(meta["mime_type"] in (kind[0], "application/octet-stream", ""), "unsupported_attachment")
        _require(type(size) is int and size > 0, "attachment_unavailable")
        _require(size <= _FILE_LIMIT, "attachment_too_large")
        self._identity()
        data = self.client.download(meta["jid"], args["message_id"])
        _check_content(data, kind)
        _require(len(data) == size, "attachment_unavailable")
        return {"filename": name, "mime_type": kind[0], "size": size,
                "data": base64.b64encode(data).decode("ascii")}
