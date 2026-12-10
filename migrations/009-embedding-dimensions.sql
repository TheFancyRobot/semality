BEGIN;
-- pgvector retains each stored vector's dimension. Search restricts candidates to
-- the configured model identity before computing cosine distance.
DROP TRIGGER messages_schedule_embedding ON messages;
ALTER TABLE messages ALTER COLUMN embedding TYPE vector;
CREATE TRIGGER messages_schedule_embedding AFTER INSERT OR UPDATE OF embedding, revision ON messages
  FOR EACH ROW EXECUTE FUNCTION sync_embedding_job();
COMMIT;
