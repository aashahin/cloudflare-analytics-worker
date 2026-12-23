-- Daily visitor history, kept because Analytics Engine deletes raw rows after 90 days.
-- A day is a Riyadh day ('YYYY-MM-DD'); every instant is epoch milliseconds. Never a visitor hash.

CREATE TABLE day_rollups (
  tenant_id     TEXT    NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 64),
  day           TEXT    NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  views         INTEGER NOT NULL CHECK (views >= 0),
  visitors      INTEGER NOT NULL CHECK (visitors >= 0),
  -- Seconds on page summed over the beacons, and how many beacons: the mean survives adding days up.
  time_sum      REAL    NOT NULL CHECK (time_sum >= 0),
  time_count    INTEGER NOT NULL CHECK (time_count >= 0),
  computed_at   INTEGER NOT NULL,
  -- A claim on a refresh of the running day; NULL once the day is closed.
  refresh_until INTEGER,
  -- JSON (src/lib/day-breakdowns.ts). The last column, so a read of the figures skips its overflow pages.
  breakdowns    TEXT    NOT NULL CHECK (length(CAST(breakdowns AS BLOB)) <= 32768),
  PRIMARY KEY (tenant_id, day)
);

-- The retention delete.
CREATE INDEX day_rollups_by_day ON day_rollups (day);

-- A day listed here is computed: no row for an academy then means no visits.
CREATE TABLE closed_days (
  day       TEXT    NOT NULL PRIMARY KEY CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  closed_at INTEGER NOT NULL
);

-- Tries at closing a day, each written before the day is read: a run killed by its limits leaves no other trace.
CREATE TABLE close_attempts (
  day          TEXT    NOT NULL PRIMARY KEY CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  attempts     INTEGER NOT NULL CHECK (attempts > 0),
  attempted_at INTEGER NOT NULL
);

-- Raw rows outlive a deleted academy by 90 days, so a close must never write it back.
CREATE TABLE erased_tenants (
  tenant_id TEXT    NOT NULL PRIMARY KEY CHECK (length(tenant_id) BETWEEN 1 AND 64),
  erased_at INTEGER NOT NULL
);
