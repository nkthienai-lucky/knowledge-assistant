-- Request counters for /api/ask quotas. `key` carries the scope and the time window;
-- `day` (UTC, YYYY-MM-DD) is only used to delete old rows.
CREATE TABLE usage(key TEXT PRIMARY KEY, count INTEGER NOT NULL, day TEXT NOT NULL);
CREATE INDEX usage_day ON usage(day);
