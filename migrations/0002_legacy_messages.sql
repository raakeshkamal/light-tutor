-- Legacy chat archive (messages from the old DeepTutor chat_history.db, linked to paths).
-- Read-only reference for the Tutor (search_past_turns / get_kp_context); never part of the live transcript.
CREATE TABLE legacy_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path_id TEXT NOT NULL REFERENCES paths(path_id) ON DELETE CASCADE,
  legacy_session_id TEXT NOT NULL,
  legacy_message_id INTEGER,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'summary', 'system')),
  content TEXT NOT NULL,
  created_at REAL NOT NULL
);
CREATE INDEX idx_legacy_messages_path ON legacy_messages(path_id, created_at);
