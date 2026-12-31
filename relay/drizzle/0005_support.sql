-- Additional timestamps have no message bodies or destinations.
ALTER TABLE reply_batches ADD COLUMN reminder_at INTEGER;
--> statement-breakpoint
ALTER TABLE reply_batches ADD COLUMN device_claimed INTEGER;
--> statement-breakpoint
ALTER TABLE reply_batches ADD COLUMN client_submitted INTEGER;
--> statement-breakpoint
ALTER TABLE message_drafts ADD COLUMN priority_until INTEGER;
--> statement-breakpoint
-- Separate opt-in endpoint for changes to linked send receipts.
CREATE TABLE receipt_listeners (
  generation TEXT PRIMARY KEY NOT NULL REFERENCES conversation_streams(generation) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  expires INTEGER NOT NULL,
  callback TEXT NOT NULL
);
--> statement-breakpoint
-- Durable projection of the latest encrypted receipt. An expired lease
-- may be recovered without ever scheduling another send.
CREATE TABLE receipt_notifications (
  draft TEXT PRIMARY KEY NOT NULL REFERENCES message_drafts(id) ON DELETE CASCADE,
  generation TEXT NOT NULL REFERENCES receipt_listeners(generation) ON DELETE CASCADE,
  due INTEGER NOT NULL,
  lease TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  observed TEXT NOT NULL DEFAULT 'queued',
  observed_at INTEGER,
  accepted INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX receipt_notifications_due ON receipt_notifications(due);
--> statement-breakpoint
-- Timer refreshes from an old event filter cannot restart stopped priority.
ALTER TABLE conversation_streams ADD COLUMN priority_managed INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX reply_send_key ON reply_batches(send_key) WHERE send_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX unread_accepted ON reply_batches(accepted) WHERE fetched IS NULL AND acknowledged IS NULL AND reminder_at IS NULL;
