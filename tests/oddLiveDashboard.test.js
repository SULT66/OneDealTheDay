"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const tv = require("../src/oddTvChannel");
const rotation = require("../src/oddTvRotation");
const dashboard = require("../src/oddLiveDashboard");
const now = Date.parse("2026-12-02T20:00:00Z");

function setup(context) {
  const db = new Database(":memory:");
  context.after(() => db.close());
  db.exec(`
    CREATE TABLE products(id INTEGER PRIMARY KEY, title TEXT);
    CREATE TABLE subscribers(id INTEGER PRIMARY KEY,email TEXT,market TEXT,status TEXT,drop_opt_in INTEGER);
    INSERT INTO subscribers VALUES (1,'buyer@example.com','us','active',1);
  `);
  tv.init(db);
  rotation.init(db);
  dashboard.init(db, now);
  db.prepare("INSERT INTO odd_tv_shows(id,market,product_ids,status,start_at,end_at,created_at) VALUES(1,'us','[]','live',?,?,?)")
    .run(new Date(now).toISOString(), new Date(now + 600000).toISOString(), new Date(now).toISOString());
  return db;
}

test("only active playback contributes to audience, buffering, and time; click and iframe do not", context => {
  const db = setup(context);
  const record = (event, sid, ms, showId = 1, market = "us") =>
    dashboard.recordEvent(db, { market, showId, sid, event, now: now + ms });
  assert.equal(record("visit", "a", 0, 0), true);
  assert.equal(record("visit", "a", 30, 0), true);
  assert.equal(record("playing", "a", 0, 999), false);
  assert.equal(record("playing", "a", 0, 1, "ca"), false);
  record("playing", "a", 1000);
  record("playing", "b", 2000);
  record("iframe", "c", 3000);
  record("click", "c", 4000);
  record("click", "c", 4100);
  record("playing", "a", 11000);
  record("stall", "a", 15000);
  record("playing", "a", 60000);
  record("pause", "a", 71000);
  const snapshot = dashboard.snapshot(db, { market:"us", timezone:"America/New_York", days:1, now:now+72000 });
  assert.deepEqual(snapshot.audience, {
    viewers:2, unverified:1, watch_ms:25000, clicks:1, stalls:1, visitors:1, live:0, peak:2,
  });
  assert.equal(snapshot.shows[0].peak, 2);
  assert.equal(snapshot.shows[0].watch_ms, 25000);
});

test("confirmation acceptance is separate from subscription and telemetry omits unsupported values", context => {
  const db = setup(context);
  dashboard.recordSignup(db, { email:"buyer@example.com", market:"us", now, accepted:false, newOptIn:true });
  dashboard.recordSignup(db, { email:"buyer@example.com", market:"us", now:now+200, accepted:true, newOptIn:false });
  dashboard.recordDiana(db, {gpu_pct:120, rx_mbps:0, processes:[{pid:2,name:"ffmpeg"}], worker_key:"private"},
    "running", "", now);
  const output = dashboard.snapshot(db,{market:"us",timezone:"America/New_York",days:7,now:now+1000});
  assert.equal(output.since, now);
  assert.deepEqual(output.subscriptions,{attempts:2,accepted:1,new_opt_ins:1,active:1,opted_out:0});
  assert.equal(output.mail[0].recipient,"b•••@example.com");
  assert.equal(output.mail[0].show_id,1);
  assert.deepEqual(output.diana[0],{ts:now,state:"running",detail:"",rx_mbps:0,processes:[{pid:2,name:"ffmpeg"}]});
});
