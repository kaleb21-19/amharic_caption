-- 💬 Support chat in the Mini App (2026-12-23): the thread between a customer
-- and the admins. 'in' = the customer wrote, 'out' = an admin answered.
CREATE TABLE IF NOT EXISTS support_msgs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  uid        TEXT    NOT NULL,
  dir        TEXT    NOT NULL,
  text       TEXT    NOT NULL DEFAULT '',
  photo      TEXT,
  created_at INTEGER NOT NULL,
  seen       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS support_msgs_uid ON support_msgs (uid, id);
