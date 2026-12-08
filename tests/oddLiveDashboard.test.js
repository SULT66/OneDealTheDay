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
  assert.equal(snapshot.shows[0].stalls, 1);
});

test("all-time audience deduplicates a tab across presentations and includes archived periods", context => {
  const db = setup(context);
  const earlier = now - 8 * 86_400_000;
  db.prepare("INSERT INTO odd_live_sessions(market,show_id,sid,seen,played,watch_ms,clicks) VALUES(?,?,?,?,?,?,?)")
    .run("us", 2, "a", earlier, 1, 3000, 1);
  const crossMarket = db.prepare("INSERT INTO odd_live_sessions(market,show_id,sid,seen,played) VALUES('ca',3,?,?,1)");
  crossMarket.run("a",now);
  crossMarket.run("d",now);
  dashboard.recordEvent(db, {market:"us",showId:1,sid:"a",event:"playing",now});
  dashboard.recordEvent(db, {market:"us",showId:1,sid:"b",event:"playing",now});
  dashboard.recordEvent(db, {market:"us",showId:1,sid:"c",event:"iframe",now});
  const output = dashboard.snapshot(db,{market:"us",timezone:"America/New_York",days:1,now:now+1000});
  assert.equal(output.audience.viewers,2);
  assert.deepEqual(output.audienceTotals,{viewers:2,plays:3,watch_ms:3000,clicks:1,viewersAllMarkets:3});
});

test("incident log pinpoints the show and elapsed time, and records a controller outage only once", context => {
  const db = setup(context);
  const last = now + 3000;
  tv.setBroadcastDesired(db,"running",now);
  tv.updateBroadcastHeartbeat(db,{state:"running"},last);
  assert.equal(dashboard.recordControllerGap(db,last+29_999),false);
  assert.equal(dashboard.recordControllerGap(db,last+35_000),true);
  assert.equal(dashboard.recordControllerGap(db,last+45_000),false);
  const previous=tv.getBroadcastControl(db,last+47_000);
  const next=tv.updateBroadcastHeartbeat(db,{state:"starting",detail:"RTSP publisher missing; restarting host broadcaster"},last+47_000);
  dashboard.recordControllerTransition(db,previous,next,last+47_000);
  dashboard.recordIncident(db,"delivery_failed",last+50_000,{showId:1});
  assert.equal(dashboard.recordIncident(db,"untrusted_reason",last+50_000,{showId:1}),false);
  const output = dashboard.snapshot(db,{market:"us",timezone:"America/New_York",days:1,now:last+51_000});
  assert.deepEqual(output.incidents.map(i=>[i.kind,i.show_id,i.phase,i.elapsed_ms]),[
    ["delivery_failed",1,"on_air",53000],["publisher_missing",1,"on_air",50000],["controller_offline",1,"on_air",33000],
  ]);
  assert.match(output.incidents[2].message,/cause.*unknown/);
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
