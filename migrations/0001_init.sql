-- LightTutor domain schema (migration 0001).
-- One SQLite file also holds pi-durable's `pi_` tables (owned by pi-durable).

CREATE TABLE paths (
  path_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  kb_name TEXT,
  sources_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  map_json TEXT NOT NULL,
  profile_json TEXT NOT NULL DEFAULT '{}',
  desired_retention REAL NOT NULL DEFAULT 0.9,
  current_module_id TEXT,
  current_kp_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE kp_state (
  path_id TEXT NOT NULL REFERENCES paths(path_id) ON DELETE CASCADE,
  kp_id TEXT NOT NULL,
  gate_passed INTEGER NOT NULL DEFAULT 0,
  provenance TEXT CHECK (provenance IS NULL OR provenance IN ('system', 'learner')),
  acquired_at REAL,
  mastery_score REAL,
  qual_mastery INTEGER,
  defer_note TEXT,
  defer_json TEXT,
  explained_json TEXT,
  lesson_evidence_json TEXT,
  updated_at REAL NOT NULL,
  PRIMARY KEY (path_id, kp_id)
);

CREATE TABLE kp_retention (
  path_id TEXT NOT NULL REFERENCES paths(path_id) ON DELETE CASCADE,
  kp_id TEXT NOT NULL,
  due_at REAL NOT NULL,
  stability REAL NOT NULL,
  difficulty REAL NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('learning', 'review', 'relearning')),
  learning_steps INTEGER NOT NULL DEFAULT 0,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  scheduled_days REAL NOT NULL DEFAULT 0,
  last_review_at REAL,
  PRIMARY KEY (path_id, kp_id)
);
CREATE INDEX idx_kp_retention_due ON kp_retention(path_id, due_at);

CREATE TABLE interactions (
  interaction_id TEXT PRIMARY KEY,
  path_id TEXT NOT NULL REFERENCES paths(path_id) ON DELETE CASCADE,
  kp_id TEXT NOT NULL,
  group_id TEXT,
  item_index INTEGER NOT NULL DEFAULT 0,
  card_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('study', 'review', 'probe')),
  format TEXT NOT NULL CHECK (format IN ('qualitative', 'choice')),
  assisted INTEGER NOT NULL DEFAULT 0,
  counts_for_gate INTEGER NOT NULL DEFAULT 1,
  question_json TEXT NOT NULL,
  user_answer TEXT,
  result_json TEXT,
  hints_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'graded', 'abandoned')),
  client_answer_id TEXT UNIQUE,
  presented_at REAL,
  reported_at REAL,
  voided INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  conversation_id TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE INDEX idx_interactions_path_status ON interactions(path_id, status);
CREATE INDEX idx_interactions_path_kp_status ON interactions(path_id, kp_id, status, voided);
-- One open slot (single card or group) per path, database-enforced.
-- Group leaves share a group_id (distinct item_index); triggers block a second slot.
CREATE UNIQUE INDEX one_open_group_leaf
  ON interactions(path_id, group_id, item_index)
  WHERE group_id IS NOT NULL AND status IN ('open', 'answered');
CREATE TRIGGER interactions_one_slot_insert
BEFORE INSERT ON interactions
WHEN NEW.status IN ('open', 'answered')
BEGIN
  SELECT RAISE(ABORT, 'one_open_slot_per_path: another open card already occupies this path')
  WHERE EXISTS (
    SELECT 1 FROM interactions i
    WHERE i.path_id = NEW.path_id AND i.status IN ('open', 'answered')
      AND COALESCE(i.group_id, i.interaction_id) <> COALESCE(NEW.group_id, NEW.interaction_id)
  );
END;
CREATE TRIGGER interactions_one_slot_update
BEFORE UPDATE OF status, group_id, path_id ON interactions
WHEN NEW.status IN ('open', 'answered')
BEGIN
  SELECT RAISE(ABORT, 'one_open_slot_per_path: another open card already occupies this path')
  WHERE EXISTS (
    SELECT 1 FROM interactions i
    WHERE i.path_id = NEW.path_id AND i.interaction_id <> NEW.interaction_id
      AND i.status IN ('open', 'answered')
      AND COALESCE(i.group_id, i.interaction_id) <> COALESCE(NEW.group_id, NEW.interaction_id)
  );
END;

CREATE TABLE evidence (
  evidence_id TEXT PRIMARY KEY,
  interaction_id TEXT REFERENCES interactions(interaction_id),
  legacy_question_id TEXT,
  path_id TEXT NOT NULL,
  kp_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('qualitative', 'choice')),
  assisted INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL CHECK (result IN ('correct', 'partial', 'incorrect')),
  quality REAL NOT NULL,
  learner_answer TEXT,
  feedback TEXT,
  reference_answer TEXT,
  grader_config_hash TEXT,
  voided INTEGER NOT NULL DEFAULT 0,
  void_reason TEXT,
  session_id TEXT,
  created_at REAL NOT NULL
);
CREATE INDEX idx_evidence_interaction ON evidence(interaction_id);
CREATE INDEX idx_evidence_kp ON evidence(path_id, kp_id, voided, created_at);

CREATE TABLE review_cards (
  card_id TEXT PRIMARY KEY,
  path_id TEXT NOT NULL REFERENCES paths(path_id) ON DELETE CASCADE,
  kp_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('qualitative', 'choice')),
  question_json TEXT NOT NULL,
  objective_fingerprint TEXT NOT NULL,
  difficulty TEXT NOT NULL DEFAULT 'medium',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  times_shown INTEGER NOT NULL DEFAULT 0,
  last_shown_at REAL,
  last_result TEXT,
  last_interaction_id TEXT,
  created_at REAL NOT NULL
);
CREATE INDEX idx_review_cards_pool ON review_cards(path_id, status, kp_id, format, times_shown);

CREATE TABLE card_jobs (
  job_id TEXT PRIMARY KEY,
  path_id TEXT NOT NULL REFERENCES paths(path_id) ON DELETE CASCADE,
  kp_id TEXT NOT NULL,
  objective_fingerprint TEXT NOT NULL,
  requested_counts_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'writing', 'done', 'failed', 'cancelled')),
  pi_task_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE UNIQUE INDEX one_active_card_job_per_kp
  ON card_jobs(path_id, kp_id)
  WHERE status IN ('queued', 'writing');

CREATE TABLE mastery_sessions (
  session_id TEXT PRIMARY KEY,
  path_id TEXT NOT NULL REFERENCES paths(path_id) ON DELETE CASCADE,
  pi_conversation_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  last_active_at REAL NOT NULL
);
CREATE UNIQUE INDEX one_default_session_per_path ON mastery_sessions(path_id) WHERE is_default = 1;
CREATE UNIQUE INDEX unique_pi_conversation ON mastery_sessions(pi_conversation_id) WHERE pi_conversation_id IS NOT NULL;

CREATE TABLE kb_jobs (
  job_id TEXT PRIMARY KEY,
  kb_name TEXT NOT NULL,
  job_type TEXT NOT NULL CHECK (job_type IN ('build', 'add', 'rebuild')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  input_json TEXT NOT NULL DEFAULT '{}',
  stats_json TEXT,
  error TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE knowledge_bases (
  kb_name TEXT PRIMARY KEY,
  rel_dir TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  embedding_dim INTEGER NOT NULL,
  embedding_signature TEXT NOT NULL,
  chunker_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed')),
  chunk_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE kb_documents (
  doc_id TEXT PRIMARY KEY,
  kb_name TEXT NOT NULL REFERENCES knowledge_bases(kb_name) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  rel_raw_path TEXT NOT NULL,
  format TEXT NOT NULL,
  page_count INTEGER,
  sha256 TEXT,
  source_digest TEXT,
  parser_signature TEXT,
  status TEXT NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'indexed', 'deleted')),
  needs_ocr_pages INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  UNIQUE (kb_name, file_name)
);

CREATE TABLE kb_chunks (
  chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
  legacy_node_id TEXT,
  doc_id TEXT NOT NULL REFERENCES kb_documents(doc_id) ON DELETE CASCADE,
  kb_name TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  page_index INTEGER,
  page_label TEXT,
  text TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  page_status TEXT NOT NULL DEFAULT 'searchable' CHECK (page_status IN ('searchable', 'needs_ocr')),
  source_digest TEXT,
  parser_signature TEXT,
  embedding BLOB
);
CREATE UNIQUE INDEX uq_kb_chunks_legacy_node ON kb_chunks(kb_name, legacy_node_id) WHERE legacy_node_id IS NOT NULL;
CREATE INDEX idx_kb_chunks_doc ON kb_chunks(doc_id, chunk_index);
CREATE INDEX idx_kb_chunks_pages ON kb_chunks(kb_name, page_status);

CREATE VIRTUAL TABLE kb_chunks_fts USING fts5(
  text,
  content='kb_chunks',
  content_rowid='chunk_id',
  tokenize='porter unicode61'
);
CREATE TRIGGER kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(rowid, text) VALUES (new.chunk_id, new.text);
END;
CREATE TRIGGER kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, text) VALUES ('delete', old.chunk_id, old.text);
END;
CREATE TRIGGER kb_chunks_au AFTER UPDATE OF text ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, text) VALUES ('delete', old.chunk_id, old.text);
  INSERT INTO kb_chunks_fts(rowid, text) VALUES (new.chunk_id, new.text);
END;

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path_id TEXT,
  revision INTEGER,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  session_id TEXT,
  created_at REAL NOT NULL
);
CREATE INDEX idx_events_path ON events(path_id, revision, id);

CREATE TABLE applied_tool_calls (
  tool_task_id TEXT PRIMARY KEY,
  tool_name TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at REAL NOT NULL
);

CREATE TABLE migration_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at REAL NOT NULL
);
CREATE INDEX idx_migration_archive_path ON migration_archive(path_id, kind);

CREATE VIEW review_queue_base AS
  SELECT r.path_id, r.kp_id, r.due_at, r.stability, r.difficulty, r.lapses,
         r.last_review_at, r.state, r.learning_steps, r.reps, r.scheduled_days,
         s.mastery_score
  FROM kp_retention r
  JOIN kp_state s ON s.path_id = r.path_id AND s.kp_id = r.kp_id
  WHERE s.gate_passed = 1;
