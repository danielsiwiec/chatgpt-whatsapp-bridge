CREATE TABLE bridge_mailbox (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  ticket TEXT NOT NULL UNIQUE,
  deadline INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','claimed','done')),
  packet TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE bridge_poll_guard (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  seen INTEGER NOT NULL
);
