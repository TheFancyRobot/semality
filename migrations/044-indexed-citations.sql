-- A link refresh must not invalidate a report's authenticated content snapshot.
ALTER TABLE messages ADD COLUMN original_box text;
