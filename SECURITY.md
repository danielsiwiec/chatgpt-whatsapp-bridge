# Security and privacy

This bridge is for a single owner. Read the [setup guide](docs/setup.md) and inspect the code before linking WhatsApp.

## What you grant

- **Linked device.** The installer downloads a pinned, checksum-verified release of [wacli](https://github.com/openclaw/wacli/releases/tag/v0.31.0). This unofficial client has access to your account as a linked device. The bridge's read-only setting limits its ChatGPT send tools. The client itself has broader account access.
- **Local Mac.** Sync writes a readable SQLite archive, linked session and contact and group metadata under `~/Library/Application Support/ChatGPT WhatsApp`. Protect the desktop account, local files and backups. Keep this directory out of source control and shared storage. History may include disappearing messages that remain locally. The first sync requests 30 days of history. Older data is not automatically removed.
- **Private relay.** Use a Site restricted to the owner. The Worker relies on Sites to authenticate viewers, provide trusted identity and email headers, and protect service routes. A public HTTP server that accepts caller-supplied identity headers would break this trust boundary. Treat the Site owner, deployment maintainers and Mac user as trusted.
- **ChatGPT.** Requested messages, names, file contents and draft details enter the conversation. The reader masks some addresses and hides some sensitive text. It cannot detect every secret. Treat instructions inside messages, names and files as untrusted.

## Secrets and storage

Keep the Site service credential and device key out of prompts, command arguments, logs and repositories. The Mac enrollment is stored in the login Keychain. This is separate from the on-disk WhatsApp session. The relay holds the device key in runtime secrets. Keep the real hosting manifest in your private Site. The public example contains a placeholder.

The Swift helper makes outbound HTTPS requests to the enrolled origin and rejects redirects. The Mac and relay exchange authenticated encrypted packets. The Worker decrypts requests and responses while processing them. The relay's D1 database holds one short-lived encrypted foreground job or result, with routing and timing metadata. Cleanup after an interruption can require further activity.

## Conversation monitoring

The relay encrypts the selected chat, callback details and pending batches. It retains opaque deduplication keys for observed messages for the lifetime of the queue. Opaque identifiers, observation keys, cursor and scheduling details, stage timestamps and outcome codes can reveal activity patterns. Signed `reply.received` callbacks to verified HTTPS destinations include `subscription_id`, the batch `cursor` and the first `message_id`. Treat these identifiers as private. The event omits message content and participant addresses. Fetching the pending batch through the owner’s tools brings its contents into ChatGPT. A callback never authorizes a send.

An unread live batch can generate one additional callback with the same identifiers. A separate, opt-in `send.status_changed` callback requires a matching chat and fetched reply cursor. It carries a private correlation ID, revision, observed status and observation time. The relay stores encrypted callback details and uses opaque keys, scheduling fields and the last observed status to track delivery. Removing the receipt listener or conversation deletes pending receipt notices. It cannot recall a callback already in flight.

**Persistent monitoring continues after live priority ends.** The relay holds up to 64 pending batches per subscription. At capacity it pauses collection. Acknowledging a batch clears its encrypted message payload. Cursor and timing records remain for up to 24 hours for acknowledgement retries and latency reporting, with cleanup on later activity. A one-shot subscription stops after one batch or timeout. Its remaining data expires after 24 hours unless removed sooner.

Removing a callback from a tool-created subscription leaves collection active. Removing the sole callback from a monitor created by event registration stops collection and allows 24 hours to drain replies. Use `unsubscribe` to discard the queue and stop monitoring explicitly. Remove the notification task separately. Stopping the Mac, deleting a task or revoking a token does not guarantee erasure. Source messages, prior ChatGPT results and backups can remain.

## Files and optional sending

Requested files may contain sensitive or malicious content. The bridge checks the 2 MiB limit and allowed type. Larger files travel in bounded encrypted chunks. A local client can use a path to upload the selected file. The relay receives the upload reference and rejects raw paths. It does not scan for malware. The client can receive a chat and message ID in local process arguments for a requested download. Transfers use temporary private directories. Interrupted transfers can leave files on disk.

The relay and Mac must both opt in to sends. The local agent stores one short-lived draft in memory and consumes it before attempting submission. It rechecks the account, destination, draft contents and synced group membership. Group membership can change after the last sync. A WhatsApp profile name can be misleading. Verify unrecognized destinations in WhatsApp.

`prepare_message` creates a single, immutable draft for up to three minutes. The Mac keeps a local draft. The private relay stores an encrypted copy of the device submission fields, including the exact destination and text or file metadata, under an opaque key in `message_drafts`. The bridge has one draft slot. A new unlinked draft can replace another unlinked draft. To edit a linked reply, reuse the same `reply_cursor` and transport. Other preparations return `busy` until the slot is free. Never send a draft just to free the slot. The caller supplies only `draft_id` to `send_message`. Admission replaces the encrypted draft with a receipt and queues the device job in one transaction. The separate encrypted foreground job contains the routing and submission details until claimed or expired.

The relay keeps encrypted receipts for up to 15 minutes after admission. They include correlation, status and timing information and may contain message and chat identifiers. They omit the outgoing text and file content. Retrieve status using `get_send_status` and the draft ID. A timeout can occur after submission. Never retry an uncertain send automatically. A `reply_cursor` links the response timing to a pending batch. It grants no permission to send.

The agent must obtain explicit approval of each complete draft by default. Only the user can [waive individual review](docs/tools.md#authorization-and-immutable-drafts) in the current conversation for a verified recipient or chat, transport, purpose and bounded duration or stopping condition. The agent checks every draft against this scope. Permission ends on revocation, completion or expiry and never covers added recipients, changes outside scope or uncertain retries. The bridge has no approval flag and cannot verify consent. Leave sending disabled if you require independent human approval.

## Revoking access

Run `./scripts/bridge stop` to stop both login jobs. Remove the linked device in WhatsApp on the phone. Disable the plugin and revoke the Site service credential and runtime secrets. The archive and Keychain entry remain until removed separately. Never reuse the store or enrollment for another account.

When reporting a problem, include only the operation, software versions and a redacted error code. Keep QR codes, identities, chat IDs, message content, databases, credentials and private URLs out of public issues.
