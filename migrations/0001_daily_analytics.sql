-- day は UTC の YYYY-MM-DD。blob と double の位置は emoemo/docs/event-analytics.md に合わせる。
CREATE TABLE daily_events (
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  blob2 TEXT NOT NULL,
  blob3 TEXT NOT NULL,
  double1 REAL NOT NULL,
  double2 REAL NOT NULL,
  double3 REAL NOT NULL,
  double4 REAL NOT NULL,
  total INTEGER NOT NULL,
  PRIMARY KEY (day, event, blob2, blob3, double1, double2, double3, double4)
);

CREATE TABLE daily_visits (
  day TEXT NOT NULL PRIMARY KEY,
  visits INTEGER NOT NULL,
  page_views INTEGER NOT NULL
);

CREATE TABLE rollup_status (
  source TEXT NOT NULL PRIMARY KEY CHECK (source IN ('events', 'visits')),
  through_day TEXT NOT NULL,
  succeeded_at TEXT NOT NULL
);
