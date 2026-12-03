-- Week in review: one story per user per week (Monday local date), so past weeks stay browsable.
-- story_json is what the player shows (moments in arc order); facts_json is the evidence it was built
-- from (hours, tasks, goals), kept so a story can be re-written without re-reading chats.
-- Per-user Focus DB (isolation per-user), so rows are never shared with teammates.
CREATE TABLE IF NOT EXISTS week_reviews (
  week TEXT PRIMARY KEY,               -- Monday of the week, local YYYY-MM-DD
  story_json TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  writer TEXT,                         -- provider/model that wrote the copy, or 'facts' when no model ran
  art TEXT,                            -- generated backdrop file name (local), NULL without one
  seen_at TEXT,                        -- first time the user played it
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
