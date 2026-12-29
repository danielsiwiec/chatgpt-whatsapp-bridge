-- Clock samples are only linked to opaque queues. No addresses or message text.
ALTER TABLE conversation_streams ADD COLUMN once_until INTEGER;
--> statement-breakpoint
ALTER TABLE conversation_streams ADD COLUMN stopped INTEGER;
--> statement-breakpoint
ALTER TABLE conversation_streams ADD COLUMN auto_registered INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE reply_batches ADD COLUMN source_at INTEGER;
--> statement-breakpoint
ALTER TABLE reply_batches ADD COLUMN submitted INTEGER;
--> statement-breakpoint
ALTER TABLE reply_batches ADD COLUMN confirmed INTEGER;
--> statement-breakpoint
ALTER TABLE reply_batches ADD COLUMN send_outcome TEXT;
--> statement-breakpoint
ALTER TABLE reply_batches ADD COLUMN send_key TEXT;
--> statement-breakpoint
CREATE TABLE observed_replies (
 generation TEXT NOT NULL REFERENCES conversation_streams(generation) ON DELETE CASCADE,
 item_key TEXT NOT NULL,
 PRIMARY KEY(generation,item_key)
) WITHOUT ROWID;
--> statement-breakpoint
-- One unconsumed encrypted draft per connected account. Once admitted the
-- draft becomes a small receipt without the original text, route or file.
CREATE TABLE message_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  account TEXT NOT NULL,
  ticket TEXT UNIQUE,
  claimed INTEGER,
  expires INTEGER NOT NULL,
  packet TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_unsent_draft ON message_drafts(account) WHERE ticket IS NULL;
--> statement-breakpoint
CREATE INDEX message_draft_expiry ON message_drafts(expires);
