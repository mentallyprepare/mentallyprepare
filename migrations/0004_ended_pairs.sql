-- Pairs whose match has ended (block, partner switch, admin end or unmatch).
-- The match row itself is deleted for privacy, so without this table the
-- matcher forgot the pair and could put the same two people together again.
-- user_low is always the smaller user id so each pair has one row.
CREATE TABLE IF NOT EXISTS ended_pairs (
  user_low INTEGER NOT NULL,
  user_high INTEGER NOT NULL,
  ended_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_low, user_high)
);

CREATE INDEX IF NOT EXISTS idx_ended_pairs_high ON ended_pairs(user_high);
