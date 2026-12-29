-- One outcome code per watch, purged along with that watch.
ALTER TABLE bridge_watches ADD COLUMN last_registration TEXT;
