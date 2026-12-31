# Set up the WhatsApp plugin

Install this bridge for one WhatsApp account and one ChatGPT Site owner. Use a Mac you trust. For a new installation, the installer refuses an existing bridge or login job. For an existing linked account, use the [upgrade steps](#upgrading-an-existing-installation).

## 1. Check the Mac and Site

- Use an Apple silicon Mac running macOS 13 or later. Sign in to the desktop account that will own the archive. Run the commands from the repository root without `sudo`.
- Install Xcode Command Line Tools, a native Python 3.11+ at a stable path, and Node.js 24+. The login service uses the Python executable selected during installation. Avoid temporary environments.
- You need a private ChatGPT Site with MCP support, a D1 database, runtime secrets, authenticated user identity and email headers, and a Site service credential. A browser login cannot serve as the Mac's service credential.
- Read [Security and privacy](../SECURITY.md). Keep the deployment source, credentials, account archive and QR code private.

Run the offline tests before installing.

```sh
./scripts/test.sh
```

The suite uses synthetic accounts. On macOS it compiles the Swift tests and signs two disposable helpers. It never starts the installed service or accesses your WhatsApp account.

## 2. Publish the private relay

1. Create a new Site restricted to its owner. Use **WhatsApp** as the plugin name. Use the contents of [relay/](../relay) as the root of the private Site source.
2. Preserve the project ID assigned by Sites. In the **private project**, use [the template](../relay/.openai/hosting.example.json) to configure `.openai/hosting.json`. Set `project_id` to your assigned ID, `capabilities` to `["mcp"]`, `d1` to `"DB"` and `r2` to `null`. Omit `static`. Keep both the example and the real manifest in the private project. Only the example belongs in a public fork.
3. From the private project root, run `npm test` and `npm run build`. The output in `dist/` contains the Worker at `server/index.js`, the hosting manifest and all D1 migrations in `drizzle/`.
4. Publish privately using Sites. Confirm that the database binding is named `DB`. The migrations create `bridge_mailbox`, `bridge_poll_guard`, `bridge_watches`, `reply_subscriptions`, `conversation_streams`, `reply_batches`, `wa_receipts`, `message_drafts`, `observed_replies`, `receipt_listeners` and `receipt_notifications`. Keep the Site private. The unconfigured relay advertises no tools.
5. Record the published HTTPS origin and obtain the service credential for this same Site through private Site management. Keep it in a password manager. The Mac uses this credential in its service authorization header.

## 3. Configure the private values

| Setting | Value | Where to use it |
| --- | --- | --- |
| `BRIDGE_EMAIL` | The Site owner's verified email in lowercase | Site runtime secrets only |
| `BRIDGE_OWNER` | A fresh random UUID for this installation | Site runtime secrets and Mac enrollment |
| `BRIDGE_DEVICE` | A JSON object with a new `device` UUID and a `key` of 32 random bytes in standard padded Base64 | Site runtime secrets as a single JSON string and Mac enrollment |
| Site service credential | Service bearer token for this Site | Mac enrollment only |
| `BRIDGE_ALLOW_SEND` | Leave unset for initial setup | Optional Site runtime setting |

To generate a device record, use a trusted provisioning process or secret manager that accepts private pipe input. For example, the following Python snippet captures the record and scope in memory. Store them in your secret manager without printing them.

```python
import subprocess
import uuid

owner = str(uuid.uuid4())
device_json = subprocess.check_output(
    ["./scripts/bridge", "generate-device"], text=True
).strip()
```

Set the three required `BRIDGE_*` values using private Site runtime secret controls, then republish. Verify only the owner has access. Never include these values in Git, a chat, a command argument or an issue.

## 4. Install and enroll

```sh
./scripts/bridge install
./scripts/bridge enroll https://example.chatgpt.site
```

Replace the example with the exact published origin, including any workspace subdomain. Omit the trailing slash, path, port and query. The installer checks the pinned [wacli 0.31.0 release](https://github.com/openclaw/wacli/releases/tag/v0.31.0) against its SHA-256 checksum and locally builds and signs the Swift helpers.

Enter the device JSON, owner UUID and service token at the hidden prompts. The transport stores the record in the login Keychain and refuses to overwrite an existing enrollment. For automated provisioning, `enroll <origin> --stdin` accepts a private pipe containing one JSON object with exactly `origin`, `device`, `key`, `owner` and `token`. The origin must match the command argument.

## 5. Link WhatsApp and start

```sh
./scripts/bridge link
```

On your phone, open WhatsApp and go to **Settings → Linked Devices → Link a Device**. Scan the code shown in the local Mac window. Keep the window open through initial sync. The client requests 30 days of history. That initial request does not set a deletion schedule.

```sh
./scripts/bridge start
./scripts/bridge status
```

The sync and bridge jobs run now and at future logins. Look for `enrolled`, `sync_loaded`, `agent_loaded`, `read_access` and `connected` to be true. Local status checks the Mac. To check the complete route, select the plugin in ChatGPT and ask “Check my WhatsApp connection without reading messages.” Expect `writes_enabled` to be false initially.

## 6. Optional reviewed sending

Read the [draft rules](tools.md#reviewing-a-send) first. Set `BRIDGE_ALLOW_SEND` to the string `1` in the private relay and republish. Change the Mac policy by restarting the jobs.

```sh
./scripts/bridge stop
./scripts/bridge start --allow-send
```

Check the plugin's connection again. For a dry run, ask for a draft for a known contact and explicitly leave it unsent. To return to read-only mode, stop the jobs and run `./scripts/bridge start` without the flag. Remove the relay setting and republish to hide the send tools.

## Upgrading an existing installation

Run `./scripts/test.sh` from this checkout. Finish any pending send or review before stopping the bridge. Preserve the private project ID, hosting manifest, secrets, D1 database and Keychain enrollment.

1. Update the private Site source from `relay/`. Run `npm test` and `npm run build`. Publish with **all** migrations in `dist/drizzle/` in order, keeping earlier applied migrations intact. After `0003_conversations.sql`, apply `0004_unified.sql` and then `0005_support.sql`. Check for `message_drafts`, `observed_replies`, `receipt_listeners` and `receipt_notifications` in `DB` and the new monitoring and timing columns on `conversation_streams` and `reply_batches`. Preserve the original receipt table and queued replies.

2. For an installation from the previous release with the same pinned client and signed helpers, replace only the installed Python modules. From the repository root, run the following as the original Mac user. Keep the existing private store, signed helpers and linked session. Skip `install`, `enroll` and `link`.

```sh
./scripts/bridge status &&
./scripts/bridge stop &&
/usr/bin/install -m 600 bridge/__init__.py bridge/actions.py bridge/agent.py \
  bridge/client.py bridge/reader.py "$HOME/Library/Application Support/ChatGPT WhatsApp/bridge/"
```

3. After all commands succeed, run `./scripts/bridge start` and `./scripts/bridge status`. If you already enabled reviewed sending and want to keep it, use `./scripts/bridge start --allow-send` instead of the read-only start command.

4. Open a fresh ChatGPT session. Verify `connection_status`, the [shared tool list](tools.md) and the `reply.received` event. With sending enabled, also check for `send.status_changed`. Expect eight tools in read-only mode and 11 with sending enabled. No send or live subscription is needed for this check.

Update existing notification tasks to use `reply.received`. Register the selected chat and transport directly if the host supports this. Otherwise pass `data.event.arguments` from `subscribe` unchanged. It contains the stable `subscription_id`. Preserve each existing chat position, verify registration and retire duplicate tasks. Replace temporary watches only after checking for unhandled replies. See [monitoring and migration](tools.md#monitoring-an-ongoing-conversation).

## Pausing and troubleshooting

- If a notification is late, check [conversation timing and registration](tools.md#troubleshooting-conversation-notifications). An expired callback leaves monitoring active.
- Run `./scripts/bridge stop` to remove the two login jobs. The archive, linked session and Keychain record remain. Unlink the device in WhatsApp on your phone to revoke access.
- If syncing stalls, check that the Mac is online and awake, the correct desktop user is active, the device is still linked and the Python executable remains available.
- If the Mac reports connected but the plugin is unavailable, verify the Site's owner-only audience, verified email, service credential, origin, device record, owner UUID and D1 binding. Use the exact same device record on each side.
- Keep the store at `~/Library/Application Support/ChatGPT WhatsApp` private. Never reuse an existing account's store for a different account.
