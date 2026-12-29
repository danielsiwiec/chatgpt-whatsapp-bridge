-- Opaque handles and scheduling metadata only. The authenticated envelope
-- holds the owner, device, exact selector and any received message.
CREATE TABLE bridge_watches (
  id TEXT PRIMARY KEY NOT NULL,
  expires INTEGER NOT NULL,
  purge_at INTEGER NOT NULL,
  due INTEGER,
  ticket TEXT UNIQUE,
  deadline INTEGER,
  packet TEXT NOT NULL,
  CHECK ((ticket IS NULL) = (deadline IS NULL))
);
--> statement-breakpoint
CREATE INDEX bridge_watches_due ON bridge_watches(due);
--> statement-breakpoint
CREATE INDEX bridge_watches_purge ON bridge_watches(purge_at);
--> statement-breakpoint
-- Opaque identifiers and scheduling only. The encrypted packet binds the
-- verified endpoint, secrets and exact watch to the enrolled owner and device.
CREATE TABLE reply_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  endpoint TEXT NOT NULL,
  packet TEXT NOT NULL,
  expires INTEGER NOT NULL,
  due INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX reply_subscriptions_due ON reply_subscriptions(due);
--> statement-breakpoint
CREATE INDEX reply_subscriptions_endpoint ON reply_subscriptions(endpoint);
