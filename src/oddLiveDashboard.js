"use strict";

const tv = require("./oddTvChannel");
const rotation = require("./oddTvRotation");
const DAY = 86_400_000;
const ACTIVE_MS = 30_000;
const EVENTS = new Set(["visit", "playing", "pause", "stall", "iframe", "click"]);

function init(db, now = Date.now()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS odd_live_measurement (id INTEGER PRIMARY KEY CHECK(id=1), since INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS odd_live_sessions (
      market TEXT NOT NULL, show_id INTEGER NOT NULL, sid TEXT NOT NULL,
      seen INTEGER NOT NULL, pulse INTEGER, played INTEGER NOT NULL DEFAULT 0,
      watch_ms INTEGER NOT NULL DEFAULT 0, iframe INTEGER NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0, last_click INTEGER, stalls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (market, show_id, sid)
    );
    CREATE INDEX IF NOT EXISTS odd_live_sessions_recent ON odd_live_sessions(market, show_id, pulse);
    CREATE TABLE IF NOT EXISTS odd_live_peak (show_id INTEGER PRIMARY KEY, viewers INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS odd_live_diana (
      ts INTEGER PRIMARY KEY, state TEXT NOT NULL, detail TEXT NOT NULL, sample TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS odd_live_signups (
      id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, market TEXT NOT NULL,
      subscriber_id INTEGER NOT NULL, show_id INTEGER, accepted INTEGER NOT NULL, new_opt_in INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS odd_live_signups_recent ON odd_live_signups(market, ts);
  `);
  db.prepare("INSERT OR IGNORE INTO odd_live_measurement VALUES(1,?)").run(now);
  db.prepare("DELETE FROM odd_live_sessions WHERE show_id=0 AND seen<?").run(now - 30 * DAY);
  db.prepare("DELETE FROM odd_live_diana WHERE ts<?").run(now - 7 * DAY);
}

function recordEvent(db, { market, showId, sid, event, now = Date.now() }) {
  if (!EVENTS.has(event) || !Number.isSafeInteger(showId) || showId < 0) return false;
  if (event === "visit" ? showId !== 0 : showId === 0) return false;
  if (showId) {
    const active = tv.currentShow(db, market, now);
    if (active?.id !== showId) {
      if (event !== "pause" && event !== "click") return false;
      const show = db.prepare("SELECT end_at, start_at FROM odd_tv_shows WHERE id=? AND market=?").get(showId, market);
      if (!show || !(Date.parse(show.start_at) <= now && now <= Date.parse(show.end_at) + 30_000)) return false;
    }
  }
  return db.transaction(() => {
    db.prepare(`INSERT INTO odd_live_sessions(market,show_id,sid,seen) VALUES(?,?,?,?)
      ON CONFLICT(market,show_id,sid) DO UPDATE SET seen=excluded.seen WHERE excluded.show_id=0`)
      .run(market, showId, sid, now);
    if (event === "visit") return true;
    const where = "WHERE market=? AND show_id=? AND sid=?";
    const key = [market, showId, sid];
    if (event === "click") {
      db.prepare(`UPDATE odd_live_sessions SET clicks=clicks+1,last_click=? ${where}
        AND (last_click IS NULL OR last_click<=?)`).run(now, ...key, now - 1000);
    } else if (event === "iframe") {
      db.prepare(`UPDATE odd_live_sessions SET iframe=1,pulse=NULL ${where}`).run(...key);
    } else {
      db.prepare(`UPDATE odd_live_sessions
        SET watch_ms=watch_ms+CASE WHEN pulse>=? THEN MAX(0,?-pulse) ELSE 0 END,
        pulse=?, played=MAX(played,?), stalls=stalls+CASE WHEN pulse IS NOT NULL THEN ? ELSE 0 END ${where}`)
        .run(now - ACTIVE_MS, now, event === "playing" ? now : null, Number(event === "playing"), Number(event === "stall"), ...key);
      if (event === "playing") {
        const count = db.prepare("SELECT COUNT(*) AS n FROM odd_live_sessions WHERE market=? AND show_id=? AND pulse>=?")
          .get(market, showId, now - ACTIVE_MS).n;
        db.prepare("INSERT INTO odd_live_peak VALUES(?,?) ON CONFLICT(show_id) DO UPDATE SET viewers=MAX(viewers,excluded.viewers)")
          .run(showId, count);
      }
    }
    return true;
  })();
}

const SAMPLE_LIMITS = {
  cpu_pct: 100, ram_pct: 100, gpu_pct: 100, vram_used_mb: 1e6, vram_total_mb: 1e6,
  gpu_temp_c: 150, encoder_pct: 100, gpu_mhz: 20000, rx_mbps: 1e5, tx_mbps: 1e5,
  control_ms: 120000, errors: 1e6,
};
function recordDiana(db, input, state, detail, now) {
  if (!input || typeof input !== "object") return;
  const sample = Object.fromEntries(Object.entries(SAMPLE_LIMITS).filter(([key, max]) =>
    Number.isFinite(input[key]) && input[key] >= 0 && input[key] <= max).map(([key]) => [key, input[key]]));
  if (typeof input.last_error === "string") sample.last_error = input.last_error.replace(/[^a-zA-Z0-9_ -]/g, "").slice(0, 60);
  if (Array.isArray(input.processes)) sample.processes = input.processes.slice(0, 20).filter(proc =>
    proc && Number.isSafeInteger(proc.pid) && proc.pid > 0 && typeof proc.name === "string")
    .map(proc => ({ pid: proc.pid, name: proc.name.replace(/[\x00-\x1f]/g, "").slice(0, 80) }));
  db.prepare("INSERT OR REPLACE INTO odd_live_diana VALUES(?,?,?,?)")
    .run(now, state, detail, JSON.stringify(sample));
  db.prepare("DELETE FROM odd_live_diana WHERE ts<?").run(now - 7 * DAY);
}

function recordSignup(db, { email, market, now, accepted, newOptIn }) {
  const subscriber = db.prepare("SELECT id FROM subscribers WHERE email=?").get(email);
  if (!subscriber) return;
  const showId = tv.currentShow(db, market, now)?.id ?? null;
  db.prepare("INSERT INTO odd_live_signups(ts,market,subscriber_id,show_id,accepted,new_opt_in) VALUES(?,?,?,?,?,?)")
    .run(now, market, subscriber.id, showId, Number(accepted), Number(newOptIn));
}

function snapshot(db, { market, timezone, days, now = Date.now() }) {
  const since = now - days * DAY;
  const sinceIso = new Date(since).toISOString();
  const control = tv.getBroadcastControl(db, now);
  const show = tv.publicShow(db, market, now);
  const upcoming = db.prepare(`
    SELECT id, product_ids, script_error, prepared_duration_ms, start_at, manual_start, qna_start_at
    FROM odd_tv_shows WHERE market=? AND status='live' AND (end_at IS NULL OR end_at>?) ORDER BY id DESC LIMIT 1
  `).get(market, new Date(now).toISOString());
  const current = show ? {
    id: show.show_id, title: show.product?.title ?? null, end: show.end_at, phase: "live",
    position: rotation.position(db, show.show_id) || { product_index: show.product_index, product_count: show.product_count },
  } : upcoming ? {
    id: upcoming.id, title: titleFor(db, upcoming.product_ids), end: null,
    phase: upcoming.script_error ? "error" : upcoming.manual_start && upcoming.prepared_duration_ms ? "ready" :
      upcoming.qna_start_at ? "scheduled" : "preparing",
    position: rotation.position(db, upcoming.id), error: upcoming.script_error,
  } : null;
  const rotationStatus = rotation.status(db, timezone, now);
  const counts = db.prepare(`
    SELECT COUNT(DISTINCT CASE WHEN played=1 THEN sid END) AS viewers,
      COUNT(DISTINCT CASE WHEN iframe=1 THEN sid END) AS unverified,
      COALESCE(SUM(watch_ms),0) AS watch_ms, COALESCE(SUM(clicks),0) AS clicks,
      COALESCE(SUM(stalls),0) AS stalls
    FROM odd_live_sessions WHERE market=? AND show_id>0 AND seen>=?
  `).get(market, since);
  const visitors = db.prepare("SELECT COUNT(*) AS n FROM odd_live_sessions WHERE market=? AND show_id=0 AND seen>=?").get(market, since).n;
  const live = show ? db.prepare("SELECT COUNT(*) AS n FROM odd_live_sessions WHERE market=? AND show_id=? AND pulse>=?")
    .get(market, show.show_id, now - ACTIVE_MS).n : 0;
  const peak = db.prepare(`
    SELECT MAX(p.viewers) AS n FROM odd_live_peak p JOIN odd_tv_shows s ON s.id=p.show_id
    WHERE s.market=? AND s.end_at>=?
  `).get(market, sinceIso).n;
  const shows = db.prepare(`
    WITH recent AS (
      SELECT * FROM odd_tv_shows WHERE market=? AND start_at>=? AND status IN ('live','ended')
      ORDER BY start_at DESC,id DESC LIMIT 30
    )
    SELECT recent.id,recent.product_ids,recent.start_at,recent.end_at,recent.script_error,recent.script_text IS NOT NULL AS scripted,
      recent.qna_start_at,p.viewers AS peak,
      (SELECT COUNT(*) FROM odd_tv_product_presentations WHERE show_id=recent.id) AS presentations,
      (SELECT COUNT(*) FROM odd_live_sessions WHERE show_id=recent.id AND played=1) AS viewers,
      (SELECT COALESCE(SUM(clicks),0) FROM odd_live_sessions WHERE show_id=recent.id) AS clicks,
      (SELECT COALESCE(SUM(watch_ms),0) FROM odd_live_sessions WHERE show_id=recent.id) AS watch_ms
    FROM recent LEFT JOIN odd_live_peak p ON p.show_id=recent.id ORDER BY recent.start_at DESC,recent.id DESC
  `).all(market, sinceIso).map(({product_ids, ...entry}) => ({
    ...entry, title: titleFor(db, product_ids), position: rotation.position(db, entry.id),
  }));
  const signups = db.prepare(`
    SELECT COUNT(*) AS attempts, COALESCE(SUM(accepted),0) AS accepted,
      COALESCE(SUM(new_opt_in),0) AS new_opt_ins FROM odd_live_signups WHERE market=? AND ts>=?
  `).get(market, since);
  const subscribers = db.prepare(`
    SELECT COUNT(CASE WHEN status='active' AND drop_opt_in=1 THEN 1 END) AS active,
      COUNT(CASE WHEN status!='active' OR drop_opt_in=0 THEN 1 END) AS opted_out
    FROM subscribers WHERE market=?
  `).get(market);
  const mail = db.prepare(`
    SELECT n.ts, n.show_id, n.accepted, s.email FROM odd_live_signups n
    JOIN subscribers s ON s.id=n.subscriber_id WHERE n.market=? AND n.ts>=? ORDER BY n.id DESC LIMIT 12
  `).all(market, since).map(({email, ...item}) => ({...item, recipient: email.replace(/^(.).*@/, "$1•••@")}));
  const diana = db.prepare(`
    SELECT ts,state,detail,sample FROM odd_live_diana WHERE ts>=? ORDER BY ts DESC LIMIT 240
  `).all(now - 3_600_000).reverse().map(({sample,...row}) => ({...row,...JSON.parse(sample)}));
  const measurementSince = db.prepare("SELECT since FROM odd_live_measurement WHERE id=1").get().since;
  return {
    now, since: Math.max(since, measurementSince), measurementSince, control, current,
    rotation: rotationStatus.market === market ? rotationStatus : null,
    audience: {...counts, visitors, live, peak}, shows, subscriptions: {...signups,...subscribers}, mail, diana,
  };
}

function titleFor(db, productIds) {
  return db.prepare("SELECT title FROM products WHERE id=?").get(JSON.parse(productIds)[0] ?? 0)?.title ?? null;
}

module.exports = { init, recordEvent, recordSignup, recordDiana, snapshot };
