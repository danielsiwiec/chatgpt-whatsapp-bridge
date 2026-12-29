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
| “Open the PDF from that message.” | Retrieves one supported attachment by chat and message ID. |
| “Draft a reply to Gary saying I’ll be there at six.” | Prepares an unsent draft if sending is enabled. |
| “Watch that chat for a reply for five minutes.” | Starts a temporary watch you can check or cancel. |

A first name or word prefix can identify a direct chat. For example, “Gar” can resolve to “Gary Miller”. Multiple matches produce masked choices, so you can pick the person before opening a conversation or drafting a reply. Group chats require an explicit conversation ID.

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

Ask ChatGPT to follow a specific chat until you say stop. A [conversation subscription](docs/tools.md#monitoring-an-ongoing-conversation) keeps collecting incoming messages across sends. The relay stores encrypted batches until ChatGPT acknowledges them or you cancel. Short, one-off watches are still available.

Live support prioritizes that chat for 30 minutes and targets detection within three seconds. Automatic notifications require a ChatGPT event task for `conversation.reply`. Task scheduling and device sync can add delay. You can check pending replies even if a notification fails.

## Get started

Use an Apple silicon Mac running macOS 13 or newer, Xcode Command Line Tools, Python 3.11+ and Node.js 24+. You need access to ChatGPT Sites with private MCP hosting, D1, runtime secrets and a service credential. Keep your Mac awake and signed in while the bridge is in use.

Run the offline suite from the repository root.

```sh
./scripts/test.sh
```

Follow the [setup guide](docs/setup.md) to publish a private relay, enroll the Mac, scan a QR code and start the login services. Start with a connection check. The initial sync requests 30 days of history. Actual coverage depends on the phone and what has synced.

## Optional sending

Sending is off by default. Both the relay and the Mac must opt in. ChatGPT should show the resolved recipient and full message or file details and wait for explicit approval. Unsaved profile names carry a warning and a masked destination hint. The Mac checks the reviewed draft, destination, account and synced group membership again before one submission attempt. Drafts expire after three minutes.

The bridge cannot verify what a person saw or said in ChatGPT. For a fast [submission receipt](docs/tools.md#submission-receipts), set `async_receipt: true` when sending text or a file. Use `check_whatsapp_send` to retrieve the outcome and message ID. Submission does not establish delivery. Check WhatsApp before taking further action on an uncertain result.

## Source map

| Directory | Contents |
| --- | --- |
| [bridge](bridge) | Swift transport, local archive reader, draft checks and client adapter |
| [relay](relay) | MCP Worker, example hosting manifest, D1 migrations and relay tests |
| [scripts](scripts) | Mac installer, QR window, login services and offline checks |
| [tests](tests) | Synthetic archive, draft, client and transport fixtures |
| [docs](docs) | Installation and tool reference |
