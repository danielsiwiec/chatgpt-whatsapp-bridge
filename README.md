# ChatGPT WhatsApp Bridge

Read WhatsApp conversations in ChatGPT, open a shared document or watch for a reply. If you enable sending, you can review a message or file in ChatGPT before it goes to an existing chat.

**[Set up the plugin](docs/setup.md) · [Explore the tools](docs/tools.md) · [Understand the privacy model](SECURITY.md)**

This is an independent project. It uses [wacli](https://github.com/openclaw/wacli/releases/tag/v0.31.0), an unofficial WhatsApp linked-device client. Linking creates a local archive on your Mac. Requested results pass through your private relay into ChatGPT. Review the [data handling details](SECURITY.md) before linking an account.

## Try it in ChatGPT

| Ask | What happens |
| --- | --- |
| “Check my WhatsApp connection without reading messages.” | Checks the bridge, archive access and sending policy. |
| “Show my last five messages with Gary.” | Opens a unique direct chat and returns both sides in order. |
| “Which WhatsApp chats are unread?” | Shows local unread badges and recent previews. |
| “Find the message about the train tickets.” | Searches synced messages for the requested text. |
| “Open the PDF from that message.” | Retrieves one supported attachment by message and attachment ID. |
| “Draft a reply to Gary saying I’ll be there at six.” | Prepares an unsent draft if sending is enabled. |
| “Watch that chat for a reply for five minutes.” | Starts a one-shot subscription you can check or cancel. |

The [tool guide](docs/tools.md) covers 11 operations when sending is enabled. Use `list_conversations` for inbox previews, name lookup and unread activity. Use `get_messages` for recent messages, history, search and pagination. A first name or word prefix can select one direct chat. When there are several matches, choose from the masked candidates before reading or drafting. Results are native JSON in `structuredContent.data`.

## How it works

```mermaid
flowchart LR
    A[ChatGPT] <-->|MCP tools| B[Private ChatGPT Site]
    C[Mac bridge] <-->|Outbound HTTPS polling| B
    C -->|Read-only queries| D[(Local WhatsApp archive)]
    E[wacli linked device] -->|Sync| D
    C -.->|Optional sends| E
    E <--> F[WhatsApp]
```

The Mac makes outbound requests and needs no inbound port. The relay runs in a private Site restricted to the owner. Each installation uses a separate enrollment. The public source includes a template for the Site and synthetic test data.

## Live conversations

Ask “Follow this conversation about my booking for 30 minutes. Alert me to each reply and ask me before sending anything.” A [conversation subscription](docs/tools.md#monitoring-an-ongoing-conversation) keeps a single position in the chat across sends. Use `mode: "once"` for one batch. Persistent monitoring continues until cancelled, even after live priority ends.

Register `reply.received` once with the chat ID and transport. For a monitor already created with `subscribe`, register its `data.event.arguments` containing the stable `subscription_id`. The host supplies the callback. For live support, use the event’s `data.cursor` to claim the batch and `data.message_id` to identify its first message. Handle pending messages in order and [acknowledge each fetched batch](docs/tools.md#handle-replies-before-housekeeping) after processing it. On request, stop collection and clear queued copies with `unsubscribe`.

Live support targets detection within three seconds. Choose 30 minutes with `live_support` or set `live_until` up to four hours ahead. An unread live batch can trigger one reminder after ten seconds. A running client can wait 15–30 seconds for a fallback check. [Latency diagnostics](docs/tools.md#live-support-and-timing) include per-stage p50 and p95 values. Phone arrival time is unavailable. Device sync and ChatGPT task scheduling can delay responses.

The bridge runs [one foreground device job at a time](docs/tools.md#concurrent-requests). Routine reads can wait up to four seconds for a free slot. Waiting for a reply leaves the slot available for sending.

## Get started

Use an Apple silicon Mac running macOS 13 or newer, Xcode Command Line Tools, Python 3.11+ and Node.js 24+. You need access to ChatGPT Sites with private MCP hosting, D1, runtime secrets and a service credential. Keep your Mac awake and signed in while the bridge is in use.

Run the offline suite from the repository root.

```sh
./scripts/test.sh
```

Follow the [setup guide](docs/setup.md) to publish a private relay, enroll the Mac, scan a QR code and start the login services. Start with a connection check. The initial sync requests 30 days of history. Actual coverage depends on the phone and what has synced.

## Optional sending

Sending is off by default. Enable it on both the Mac and relay. Use `prepare_message` with an explicit transport, one destination and either text or a [selected upload](docs/tools.md#attachments).

By default, show the resolved recipients, transport and full text or file details and wait for approval of each draft. The user can [explicitly waive individual review](docs/tools.md#authorization-and-immutable-drafts) in this conversation for one verified destination, transport, purpose and bounded period or stopping condition. Monitoring alone never authorizes sending.

Confirm unsaved profile warnings and masked destination hints. Groups require a selected chat ID. Review the group name and member count. The Mac rechecks the account, destination and synced roster. [Attachments](docs/tools.md#attachments) support PDF, JPEG, PNG and plain text up to 2 MiB.

The immutable draft expires after three minutes. Call `send_message` with only its `draft_id`. Use `get_send_status` with that ID as `correlation_id` to [check the asynchronous receipt](docs/tools.md#submission-receipts). A status check can wait up to 20 seconds. Hosts can also register `send.status_changed` for linked chat replies. A queued job does not prove delivery. Never retry an uncertain send automatically. The bridge cannot verify what the person saw or approved in ChatGPT. Leave sending disabled if you need an independent approval step.

## Source map

| Directory | Contents |
| --- | --- |
| [bridge](bridge) | Swift transport, local archive reader, draft checks and client adapter |
| [relay](relay) | MCP Worker, example hosting manifest, D1 migrations and relay tests |
| [scripts](scripts) | Mac installer, QR window, login services and offline checks |
| [tests](tests) | Synthetic archive, draft, client and transport fixtures |
| [docs](docs) | Installation and tool reference |
