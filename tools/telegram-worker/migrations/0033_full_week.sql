-- 🎁 7 days free, everything open (2026-12-25, owner): instead of free minutes
-- a computer gets a full week that starts with its FIRST caption. Used only
-- while the setting trial_week = 1 (🎁 Trial users → the switch); until then
-- nothing changes.
--   plan        'minutes' (as before) | 'week'
--   week_start  first caption of the week (NULL = not started yet)
--   week_step   reminders sent: 1 waiting/stopped, 2 last day, 3 ended
--   gift_at     the Genna gift was opened (once per computer)
ALTER TABLE trial_grants ADD COLUMN plan TEXT NOT NULL DEFAULT 'minutes';
ALTER TABLE trial_grants ADD COLUMN week_start TEXT;
ALTER TABLE trial_grants ADD COLUMN week_step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trial_grants ADD COLUMN gift_at TEXT;
-- A broadcast that carries a button ('genna' = 🎁 Open my gift).
ALTER TABLE broadcasts ADD COLUMN kind TEXT NOT NULL DEFAULT '';
