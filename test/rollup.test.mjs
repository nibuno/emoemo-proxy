import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "../src/index.ts";

const migration = readFileSync(new URL("../migrations/0001_daily_analytics.sql", import.meta.url), "utf8");
const DAY = 86400;
const seconds = (day) => Date.parse(day) / 1000;
const scheduledTime = Date.parse("2026-04-01T01:17:00Z");

function d1(db) {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...args) {
          assert.ok(args.length <= 100);
          return {
            first: async () => statement.get(...args) ?? null,
            run: () => statement.run(...args),
          };
        },
      };
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function event(blob1, total, day = "2026-03-31") {
  return {
    day_index: String(seconds(day) / DAY), blob1, blob2: "", blob3: "",
    double1: 0, double2: 0, double3: 0, double4: 0, total,
  };
}

function visit(date, visits, count) {
  return { dimensions: { date }, sum: { visits }, count };
}

function graphql(account, errors = null) {
  return Response.json({ data: { viewer: { accounts: [account] } }, errors });
}

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(migration);
  const env = { DB: d1(db), CF_ACCOUNT_ID: "test-account", CF_ANALYTICS_READ_TOKEN: "test-token" };
  const api = {
    settings: { notOlderThan: 100 * DAY, maxDuration: 90 * DAY },
    events: () => Response.json({ data: [] }),
    visits: () => graphql({ rumPageloadEventsAdaptiveGroups: [] }),
  };
  const sql = [];
  const queries = [];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    // Node accepts redirect: "error", but the Workers runtime throws on it.
    assert.equal(init.redirect, "manual");
    requests.push({ url, method: init.method, auth: new Headers(init.headers).get("Authorization") });
    if (url.endsWith("/analytics_engine/sql")) {
      sql.push(init.body);
      return api.events();
    }
    const { query } = JSON.parse(init.body);
    if (query.includes("settings")) {
      assert.match(query, /settings\s*{\s*rumPageloadEventsAdaptiveGroups\s*{\s*notOlderThan\s+maxDuration/);
      return graphql({ settings: { rumPageloadEventsAdaptiveGroups: api.settings } });
    }
    queries.push(query);
    return api.visits(query);
  });
  const run = (time = scheduledTime) => worker.scheduled({ scheduledTime: time }, env);
  const all = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));
  const status = () => all("SELECT * FROM rollup_status ORDER BY source");
  return { db, api, run, all, status, sql, queries, requests };
}

function eventRange(sql) {
  const [, start, end] = sql.match(/timestamp >= toDateTime\((\d+)\) AND timestamp < toDateTime\((\d+)\)/);
  return [Number(start), Number(end)];
}

function visitRanges(queries) {
  return queries.flatMap((query) =>
    [...query.matchAll(/datetime_geq:\s*"([^"]+)"\s+datetime_lt:\s*"([^"]+)"/g)]
      .map(([, start, end]) => [seconds(start), seconds(end)]));
}

test("first run covers 85 complete UTC days, repeat covers 7 even after an empty result", async (t) => {
  const { run, sql, queries, requests, status } = fixture(t);
  await run();
  const api = "https://api.cloudflare.com/client/v4";
  assert.deepEqual(requests.map((r) => r.url), [
    api + "/accounts/test-account/analytics_engine/sql", api + "/graphql", api + "/graphql",
  ]);
  for (const r of requests) {
    assert.equal(r.method, "POST");
    assert.equal(r.auth, "Bearer test-token");
  }
  assert.match(sql[0], /intDiv\(toUInt32\(timestamp\), 86400\) AS day_index/);
  assert.match(sql[0], /SUM\(_sample_interval\) AS total\s+FROM emoemo_events/);
  assert.match(sql[0], /GROUP BY day_index, blob1, blob2, blob3, double1, double2, double3, double4\s+FORMAT JSON/);
  assert.doesNotMatch(sql[0].split("WHERE")[1].split("GROUP BY")[0], /blob/);
  assert.match(queries[0], /accountTag: "test-account"/);
  assert.match(queries[0], /requestHost: "nibuno\.github\.io"\s+requestPath_like: "\/emoemo\/%"/);
  assert.match(queries[0], /dimensions { date } sum { visits } count/);
  assert.deepEqual(status().map((s) => [s.source, s.through_day]), [
    ["events", "2026-03-31"], ["visits", "2026-03-31"],
  ]);
  for (const { succeeded_at } of status()) assert.equal(new Date(succeeded_at).toISOString(), succeeded_at);
  await run();
  const expected = ["2026-01-06", "2026-03-25"].map((start) => [seconds(start), seconds("2026-04-01")]);
  assert.deepEqual(sql.map(eventRange), expected);
  assert.deepEqual(visitRanges(queries), expected);
});

test("each source resumes the day after its last success, capped at 85 days", async (t) => {
  const { db, run, sql, queries } = fixture(t);
  db.exec(`INSERT INTO rollup_status VALUES
    ('events', '2026-03-10', '2026-03-11T01:17:00Z'),
    ('visits', '2025-12-01', '2025-12-02T01:17:00Z')`);
  await run();
  assert.deepEqual(eventRange(sql[0]), [seconds("2026-03-11"), seconds("2026-04-01")]);
  assert.deepEqual(visitRanges(queries), [[seconds("2026-01-06"), seconds("2026-04-01")]]);
});

test("replace only returned days, including corrections to combinations and numeric strings", async (t) => {
  const { api, run, all } = fixture(t);
  const motion = { ...event("download_motion_gif", "12"), blob2: "dark", blob3: "bow" };
  const events = [
    motion, { ...motion, blob3: "bounce" }, { ...event("invalid_event", 1), blob2: "schema" },
    { ...event("ai_fallback", "3"), blob2: "ai_error" },
    { ...event("future", "8", "2026-03-30"), double1: "2", double2: 1, double3: 4, double4: "450" },
  ];
  api.events = () => Response.json({ data: events });
  api.visits = () => graphql({ rumPageloadEventsAdaptiveGroups: [
    visit("2026-03-30", 1, 2), visit("2026-03-31", "2", "7"),
  ] });
  await run();
  await run();
  const readEvents = () => all("SELECT * FROM daily_events ORDER BY day, event, blob3");
  const readVisits = () => all("SELECT * FROM daily_visits ORDER BY day");
  assert.deepEqual(readEvents().map((r) => [r.event, r.total]), [
    ["future", 8], ["ai_fallback", 3], ["download_motion_gif", 12], ["download_motion_gif", 12], ["invalid_event", 1],
  ]);
  assert.deepEqual(readEvents()[0], {
    day: "2026-03-30", event: "future", blob2: "", blob3: "",
    double1: 2, double2: 1, double3: 4, double4: 450, total: 8,
  });
  assert.deepEqual(readVisits()[1], { day: "2026-03-31", visits: 2, page_views: 7 });
  api.events = () => Response.json({ data: [{ ...motion, total: "5" }] });
  api.visits = () => graphql({ rumPageloadEventsAdaptiveGroups: [visit("2026-03-31", 1, 3)] });
  await run();
  api.events = () => Response.json({ data: [] });
  api.visits = () => graphql({ rumPageloadEventsAdaptiveGroups: [] });
  await run();
  assert.deepEqual(readEvents().map((r) => [r.day, r.blob2, r.blob3, r.total]), [
    ["2026-03-30", "", "", 8], ["2026-03-31", "dark", "bow", 5],
  ]);
  assert.deepEqual(readVisits(), [
    { day: "2026-03-30", visits: 1, page_views: 2 }, { day: "2026-03-31", visits: 1, page_views: 3 },
  ]);
});

test("HTTP failure leaves events unchanged while visits succeed, without leaking secrets", async (t) => {
  const { api, run, all, status } = fixture(t);
  await run(scheduledTime - DAY * 1000);
  const before = status()[0];
  api.events = () => new Response("test-account test-token", { status: 403 });
  api.visits = () => graphql({ rumPageloadEventsAdaptiveGroups: [visit("2026-03-31", 2, 4)] });
  await assert.rejects(run(), { message: "events HTTP 403" });
  assert.deepEqual(status()[0], before);
  assert.equal(status()[1].through_day, "2026-03-31");
  assert.deepEqual(all("SELECT visits FROM daily_visits"), [{ visits: 2 }]);
});

test("one day can span several JSON inserts without deleting its earlier rows", async (t) => {
  const { api, run, all } = fixture(t);
  const data = Array.from({ length: 2100 }, (_, i) => ({ ...event("future", "2"), double1: i }));
  api.events = () => Response.json({ data });
  await run();
  await run();
  assert.deepEqual(all("SELECT count(*) AS n, sum(total) AS total FROM daily_events"), [{ n: 2100, total: 4200 }]);
});

test("HTTP 200 GraphQL errors in a later window discard all visits but keep events", async (t) => {
  const { api, run, all, status, queries } = fixture(t);
  api.settings.maxDuration = 5 * DAY;
  api.events = () => Response.json({ data: [event("page_open", "42")] });
  api.visits = () => queries.length === 1
    ? graphql({ rumPageloadEventsAdaptiveGroups: [visit("2026-01-06", 1, 1)] })
    : graphql({ rumPageloadEventsAdaptiveGroups: [] }, [{ message: "test-account test-token" }]);
  await assert.rejects(run(), { message: "visits" });
  assert.equal(queries.length, 2);
  assert.deepEqual(all("SELECT total FROM daily_events"), [{ total: 42 }]);
  assert.deepEqual(all("SELECT * FROM daily_visits"), []);
  assert.deepEqual(status().map((s) => s.source), ["events"]);
});

test("a failed status write rolls back the delete and insert in the same D1 batch", async (t) => {
  const { api, db, all, run, status } = fixture(t);
  api.events = () => Response.json({ data: [event("page_open", 5, "2026-03-30")] });
  await run(scheduledTime - DAY * 1000);
  const before = status()[0];
  db.exec(`CREATE TRIGGER fail_status BEFORE UPDATE ON rollup_status WHEN NEW.source = 'events'
    BEGIN SELECT RAISE(ABORT, 'test-token'); END;`);
  api.events = () => Response.json({ data: [event("page_open", 11, "2026-03-30")] });
  await assert.rejects(run(), { message: "events" });
  assert.deepEqual(all("SELECT total FROM daily_events"), [{ total: 5 }]);
  assert.deepEqual(status()[0], before);
  assert.equal(status()[1].through_day, "2026-03-31");
});

test("reject malformed numeric fields and dates outside the requested window", async (t) => {
  const { api, run, status } = fixture(t);
  for (const field of [
    { total: null }, { total: "" }, { total: "3abc" }, { total: -1 }, { total: 0.1 },
    { total: "9007199254740993" }, { double1: "NaN" }, { double2: false },
    { day_index: seconds("2026-04-01") / DAY },
  ]) {
    api.events = () => Response.json({ data: [{ ...event("page_open", 1), ...field }] });
    await assert.rejects(run(), { message: "events" });
  }
  assert.deepEqual(status().map((s) => s.source), ["visits"]);
  api.events = () => { throw new Error("test-account test-token"); };
  api.visits = () => graphql({ rumPageloadEventsAdaptiveGroups: [visit("2026-04-01", 1, 2)] });
  await assert.rejects(run(), { message: "events, visits" });
});

test("round retention up to midnight and split visits into complete allowed windows", async (t) => {
  const { api, run, queries, all } = fixture(t);
  api.settings = { notOlderThan: 10 * DAY, maxDuration: 4.5 * DAY };
  api.visits = (query) => {
    const date = query.match(/datetime_geq: "(\d{4}-\d\d-\d\d)/)[1];
    return graphql({ rumPageloadEventsAdaptiveGroups: [visit(date, 1, 2)] });
  };
  await run();
  const days = ["2026-03-23", "2026-03-27", "2026-03-31", "2026-04-01"].map(seconds);
  assert.deepEqual(visitRanges(queries), [[days[0], days[1]], [days[1], days[2]], [days[2], days[3]]]);
  assert.equal(all("SELECT * FROM daily_visits").length, 3);
});

test("85 one-day windows fit in 50 external calls using GraphQL aliases", async (t) => {
  const { api, run, queries, requests, all } = fixture(t);
  api.settings.maxDuration = DAY;
  api.visits = (query) => {
    const account = {};
    for (const [i, [start]] of visitRanges([query]).entries()) {
      const key = i ? "part1" : "rumPageloadEventsAdaptiveGroups";
      if (i) assert.match(query, /part1: rumPageloadEventsAdaptiveGroups/);
      account[key] = [visit(new Date(start * 1000).toISOString().slice(0, 10), 1, 2)];
    }
    return graphql(account);
  };
  await run();
  assert.ok(requests.length <= 50);
  assert.equal(visitRanges(queries).length, 85);
  assert.equal(all("SELECT * FROM daily_visits").length, 85);
});

test("a retention boundary at midnight includes that day, even with a sub-day maxDuration", async (t) => {
  const { api, run, queries, all } = fixture(t);
  api.settings = { notOlderThan: DAY + 77 * 60, maxDuration: DAY / 2 };
  api.visits = () => graphql({ rumPageloadEventsAdaptiveGroups: [visit("2026-03-31", "2", 3)] });
  await run();
  const start = seconds("2026-03-31");
  assert.deepEqual(visitRanges(queries), [[start, start + DAY / 2], [start + DAY / 2, start + DAY]]);
  assert.deepEqual(all("SELECT * FROM daily_visits"), [{ day: "2026-03-31", visits: 4, page_views: 6 }]);
});

test("a full GraphQL page or invalid settings must not advance visits", async (t) => {
  const { api, run, status, queries } = fixture(t);
  api.visits = (query) => {
    const limit = Number(query.match(/limit: (\d+)/)[1]);
    return graphql({ rumPageloadEventsAdaptiveGroups: Array(limit).fill(visit("2026-03-31", 1, 2)) });
  };
  await assert.rejects(run(), { message: "visits" });
  api.settings.maxDuration = 0;
  await assert.rejects(run(), { message: "visits" });
  assert.equal(queries.length, 1);
  assert.deepEqual(status().map((s) => s.source), ["events"]);
});
