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

Watch selectors, reply batches and subscription details are encrypted in D1. Identifiers, scheduling metadata and registration outcomes can be stored separately. Watch data expires ten minutes after the watch deadline. Subsequent activity removes expired rows. Signed notification callbacks use approved HTTPS destinations and carry the watch ID. The owner must request the actual results.

## Files and optional sending

Requested files may contain sensitive or malicious content. The bridge checks the size and allowed type. It does not scan for malware. The client can receive a chat and message ID in local process arguments for a requested download. Transfers use temporary private directories. Interrupted transfers can leave files on disk.

The relay and Mac must both opt in to sends. The local agent stores one short-lived draft in memory and consumes it before attempting submission. It rechecks the account, destination, draft contents and synced group membership. Group membership can change after the last sync. A WhatsApp profile name can be misleading. Verify unrecognized destinations in WhatsApp.

Conversational approval is handled by ChatGPT. The bridge cannot establish whether a person saw or approved the draft. Leave sending disabled if you require independent approval. A timeout can occur after submission. Never retry automatically.

## Revoking access

Run `./scripts/bridge stop` to stop both login jobs. Remove the linked device in WhatsApp on the phone. Disable the plugin and revoke the Site service credential and runtime secrets. The archive and Keychain entry remain until removed separately. Never reuse the store or enrollment for another account.

When reporting a problem, include only the operation, software versions and a redacted error code. Keep QR codes, identities, chat IDs, message content, databases, credentials and private URLs out of public issues.
