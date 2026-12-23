-- 🎄 Genna gift box: one box per Telegram account (uid), a prize of 3/5/7/30
-- days drawn by the worker, a code activated once on one computer. nudge:
-- 1 = "waiting" reminder, 2 = last day, 3 = ended. Not sales.
CREATE TABLE IF NOT EXISTS genna_boxes (
  uid          TEXT PRIMARY KEY,
  days         INTEGER NOT NULL,
  code         TEXT NOT NULL UNIQUE,
  ip           TEXT NOT NULL DEFAULT '',
  name         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  redeemed_mid TEXT,
  redeemed_at  TEXT,
  expiry       TEXT,
  nudge        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_genna_mid ON genna_boxes(redeemed_mid);
CREATE INDEX IF NOT EXISTS idx_genna_ip ON genna_boxes(ip, created_at);
