CREATE TABLE sessions(
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE document_expiry(
  doc_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX documents_namespace ON documents(namespace);
CREATE INDEX document_expiry_at ON document_expiry(expires_at);
