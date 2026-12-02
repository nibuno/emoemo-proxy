import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";

const origin = "https://nibuno.github.io";
const ip = "192.0.2.1";

function fixture(success = true) {
  const points = [];
  const keys = [];
  const env = {
    ALLOWED_ORIGINS: origin,
    EVENTS: { writeDataPoint: (point) => points.push(point) },
    RATE_LIMITER: { limit: async ({ key }) => { keys.push(key); return { success }; } },
    AI: { run: async () => ({ response: { colorIndex: 1, fontIndex: 0, reason: "test" } }) },
  };
  const send = (data, path = "/event", headers = {}) => worker.fetch(new Request("https://example.test" + path, {
    method: "POST", body: JSON.stringify(data), headers: { Origin: origin, "CF-Connecting-IP": ip, ...headers },
  }), env);
  return { points, keys, send };
}

test("each event writes only its fixed Analytics Engine columns", async () => {
  const { points, send } = fixture();
  const cases = [
    ["page_open", {}, [], undefined],
    ["download_png", { background: "dark", color_index: 9, font_index: 0 }, ["dark"], [9, 0]],
    ["download_gif", { background: "transparent", frame_count: 6, frame_delay: 450 }, ["transparent"], [0, 0, 6, 450]],
    ["auto_style_used", { color_index: 0, font_index: 5 }, [], [0, 5]],
    ["font_changed", { font_index: 3 }, [], [0, 3]],
  ];
  for (const [name, params, blobs, doubles] of cases) {
    const response = await send({ name, ...params });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
    assert.deepEqual(points.shift(), { indexes: [name], blobs: [name, ...blobs], ...(doubles && { doubles }) });
  }
});

test("unknown names, fields, text, and unsupported values never reach the dataset", async () => {
  const { points, send } = fixture();
  for (const body of [
    null, [], { name: "unlisted" }, { name: "page_open", text: "sample text" },
    { name: "download_png", background: "sample text", color_index: 1, font_index: 2 },
    { name: "download_png", background: "white", color_index: 10, font_index: 0 },
    { name: "font_changed", font_index: "1" }, { name: "font_changed", font_index: 1.5 },
    { name: "auto_style_used", font_index: 0 },
    { name: "download_gif", background: "white", frame_count: 1, frame_delay: 450 },
    { name: "download_gif", background: "dark", frame_count: 2, frame_delay: 451 },
    { name: "page_open", text: "x".repeat(600) },
  ]) {
    assert.equal((await send(body)).status, 400);
  }
  assert.deepEqual(points, []);
});

test("origin and rate limits apply to events, independently of suggestions", async () => {
  const { points, keys, send } = fixture();
  const event = { name: "page_open" };
  assert.equal((await send(event, "/event", { Origin: "https://example.test" })).status, 403);
  assert.equal((await send(event, "/event", { "CF-Connecting-IP": "" })).status, 403);
  assert.deepEqual(keys, []);
  await send(event);
  assert.equal((await send({ text: "test" }, "/suggest")).status, 200);
  assert.equal(points.length, 1);
  assert.deepEqual(keys, ["event:" + ip, ip]);

  const limited = fixture(false);
  assert.equal((await limited.send(event)).status, 429);
  assert.deepEqual(limited.points, []);
});
