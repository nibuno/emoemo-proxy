export interface RollupEnv {
  DB: D1Database;
  CF_ACCOUNT_ID: string;
  CF_ANALYTICS_READ_TOKEN: string;
}

type Source = "events" | "visits";
const DAY = 86400;
const VISIT_LIMIT = 1000;
const INSERT_ROWS = 2000;
const API = "https://api.cloudflare.com/client/v4";

function date(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

async function startTime(db: D1Database, source: Source, today: number): Promise<number> {
  const status = await db.prepare("SELECT through_day FROM rollup_status WHERE source = ?")
    .bind(source).first<{ through_day: string }>();
  const earliest = today - 85 * DAY;
  if (!status) return earliest;
  const next = Date.parse(status.through_day) / 1000 + DAY;
  return Math.max(earliest, Math.min(next, today - 7 * DAY));
}

function numeric(value: unknown): number {
  if (typeof value === "string" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) {
    value = Number(value);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error();
  return value;
}

function unsigned(value: unknown): number {
  if (typeof value === "string" && !/^\d+$/.test(value)) throw new Error();
  const n = numeric(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error();
  return n;
}

class HttpError extends Error {}

async function post(env: RollupEnv, path: string, body: string): Promise<Response> {
  const response = await fetch(API + path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_ANALYTICS_READ_TOKEN}`,
      "Content-Type": path === "/graphql" ? "application/json" : "text/plain",
    },
    body,
    // Workers は "error" に対応していない。manual なら 3xx は下の ok 判定で失敗になる。
    redirect: "manual",
  });
  if (!response.ok) throw new HttpError(`HTTP ${response.status}`);
  return response;
}

async function fetchEvents(env: RollupEnv, start: number, end: number) {
  const sql = `
    SELECT intDiv(toUInt32(timestamp), 86400) AS day_index,
           blob1, blob2, blob3, double1, double2, double3, double4,
           SUM(_sample_interval) AS total
    FROM emoemo_events
    WHERE timestamp >= toDateTime(${start}) AND timestamp < toDateTime(${end})
    GROUP BY day_index, blob1, blob2, blob3, double1, double2, double3, double4
    FORMAT JSON`;
  const res = await post(env, `/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, sql);
  const { data } = await res.json<{ data: Record<string, unknown>[] }>();
  if (!Array.isArray(data)) throw new Error();
  return data.map((row) => {
    const day = unsigned(row.day_index) * DAY;
    const { blob1, blob2, blob3 } = row;
    if (day < start || day >= end || typeof blob1 !== "string" ||
        typeof blob2 !== "string" || typeof blob3 !== "string") throw new Error();
    return {
      day: date(day), event: blob1, blob2, blob3,
      double1: numeric(row.double1), double2: numeric(row.double2),
      double3: numeric(row.double3), double4: numeric(row.double4),
      total: unsigned(row.total),
    };
  });
}

async function accountQuery<T>(env: RollupEnv, fields: string): Promise<T> {
  const query = `{
    viewer {
      accounts(filter: { accountTag: ${JSON.stringify(env.CF_ACCOUNT_ID)} }) {
        ${fields}
      }
    }
  }`;
  const res = await post(env, "/graphql", JSON.stringify({ query }));
  const { data, errors } = await res.json<{
    data: { viewer: { accounts: T[] } };
    errors?: unknown[] | null;
  }>();
  if (errors != null && (!Array.isArray(errors) || errors.length > 0)) throw new Error();
  if (data.viewer.accounts.length !== 1) throw new Error();
  return data.viewer.accounts[0];
}

interface VisitGroup {
  dimensions: { date: string };
  sum: { visits: unknown };
  count: unknown;
}

async function fetchVisits(env: RollupEnv, start: number, end: number, now: number) {
  const { settings } = await accountQuery<{
    settings: { rumPageloadEventsAdaptiveGroups: { notOlderThan: number; maxDuration: number } };
  }>(env, "settings { rumPageloadEventsAdaptiveGroups { notOlderThan maxDuration } }");
  const { notOlderThan, maxDuration } = settings.rumPageloadEventsAdaptiveGroups;
  start = Math.max(start, Math.ceil((now - unsigned(notOlderThan)) / DAY) * DAY);
  // Prefer whole days. A shorter limit can split a day across several groups.
  const seconds = unsigned(maxDuration);
  const duration = Math.floor(seconds / DAY) * DAY || seconds;
  if (start >= end || duration <= 0) throw new Error();

  // Reserve two of the 50 fetches for events and settings. Use GraphQL aliases
  // when the initial import would otherwise need more than 48 requests.
  const perRequest = Math.ceil((end - start) / duration / 48);
  const rows = new Map<string, { day: string; visits: number; page_views: number }>();
  while (start < end) {
    const ranges: { key: string; from: number; until: number }[] = [];
    while (start < end && ranges.length < perRequest) {
      const until = Math.min(start + duration, end);
      const key = ranges.length ? `part${ranges.length}` : "rumPageloadEventsAdaptiveGroups";
      ranges.push({ key, from: start, until });
      start = until;
    }
    const fields = ranges.map(({ key, from, until }, i) => `
      ${i ? key + ": " : ""}rumPageloadEventsAdaptiveGroups(
        limit: ${VISIT_LIMIT}
        filter: {
          requestHost: "nibuno.github.io"
          requestPath_like: "/emoemo/%"
          datetime_geq: "${new Date(from * 1000).toISOString()}"
          datetime_lt: "${new Date(until * 1000).toISOString()}"
        }
      ) { dimensions { date } sum { visits } count }`).join("\n");
    const account = await accountQuery<Record<string, VisitGroup[]>>(env, fields);
    for (const { key, from, until } of ranges) {
      const groups = account[key];
      if (!Array.isArray(groups) || groups.length >= VISIT_LIMIT) throw new Error();
      for (const group of groups) {
        const day = group.dimensions.date;
        const time = Date.parse(day) / 1000;
        if (date(time) !== day || time < Math.floor(from / DAY) * DAY || time >= until) throw new Error();
        const row = rows.get(day) ?? { day, visits: 0, page_views: 0 };
        row.visits = unsigned(row.visits + unsigned(group.sum.visits));
        row.page_views = unsigned(row.page_views + unsigned(group.count));
        rows.set(day, row);
      }
    }
  }
  return [...rows.values()];
}

async function save(db: D1Database, source: Source, rows: { day: string }[], today: number) {
  const days = [...new Set(rows.map((row) => row.day))];
  const statements = [
    db.prepare(`DELETE FROM daily_${source} WHERE day IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(days)),
  ];
  const insert = source === "events" ? `
    INSERT INTO daily_events (day, event, blob2, blob3, double1, double2, double3, double4, total)
    SELECT value ->> '$.day', value ->> '$.event', value ->> '$.blob2', value ->> '$.blob3',
           value ->> '$.double1', value ->> '$.double2', value ->> '$.double3', value ->> '$.double4',
           value ->> '$.total'
    FROM json_each(?)` : `
    INSERT INTO daily_visits (day, visits, page_views)
    SELECT value ->> '$.day', value ->> '$.visits', value ->> '$.page_views'
    FROM json_each(?)`;
  // Keep each JSON parameter below D1's string size limit on large backfills.
  for (let i = 0; i < rows.length; i += INSERT_ROWS) {
    statements.push(db.prepare(insert).bind(JSON.stringify(rows.slice(i, i + INSERT_ROWS))));
  }
  statements.push(db.prepare(`
    INSERT INTO rollup_status (source, through_day, succeeded_at) VALUES (?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET
      through_day = excluded.through_day, succeeded_at = excluded.succeeded_at
  `).bind(source, date(today - DAY), new Date().toISOString()));
  await db.batch(statements);
}

export async function rollup(env: RollupEnv, scheduledTime: number): Promise<void> {
  const now = scheduledTime / 1000;
  const today = Math.floor(now / DAY) * DAY;
  const failures: string[] = [];
  for (const source of ["events", "visits"] as const) {
    try {
      const start = await startTime(env.DB, source, today);
      const rows = source === "events"
        ? await fetchEvents(env, start, today)
        : await fetchVisits(env, start, today, now);
      await save(env.DB, source, rows, today);
    } catch (error) {
      // Never include request URLs, response bodies or binding errors in Cron history.
      failures.push(error instanceof HttpError ? `${source} ${error.message}` : source);
    }
  }
  if (failures.length) throw new Error(failures.join(", "));
}
