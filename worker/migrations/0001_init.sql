CREATE TABLE documents(id TEXT PRIMARY KEY, namespace TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL, license TEXT NOT NULL, pages INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE chunks(id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES documents(id), namespace TEXT NOT NULL, ordinal INTEGER NOT NULL, page_start INTEGER NOT NULL, page_end INTEGER NOT NULL, text TEXT NOT NULL);
CREATE INDEX chunks_namespace ON chunks(namespace);
CREATE VIRTUAL TABLE chunks_fts USING fts5(chunk_id UNINDEXED, namespace UNINDEXED, text, tokenize='unicode61 remove_diacritics 0');
