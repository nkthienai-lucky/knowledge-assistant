CREATE TABLE conversations(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE chat_messages(
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE traces(
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  route TEXT NOT NULL,
  model TEXT,
  retrieval_ms INTEGER,
  llm_ms INTEGER,
  total_ms INTEGER NOT NULL,
  tool_count INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE feedback(
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  rating TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX chat_messages_conv ON chat_messages(conversation_id, created_at);
CREATE INDEX conversations_session ON conversations(session_id, updated_at);
CREATE INDEX traces_created ON traces(created_at);
CREATE INDEX feedback_trace ON feedback(trace_id);
