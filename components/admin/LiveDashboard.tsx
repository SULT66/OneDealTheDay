"use client";

import { useEffect, useState, type ReactNode } from "react";
import { marketTimezones } from "@/src/marketCalendar";
import styles from "./LiveDashboard.module.css";

type Position = { product_index: number; product_count: number };
type Diana = {
  ts: number; state: string; detail: string; gpu_pct?: number; cpu_pct?: number; ram_pct?: number;
  vram_used_mb?: number; vram_total_mb?: number; gpu_temp_c?: number; encoder_pct?: number; gpu_mhz?: number;
  rx_mbps?: number; tx_mbps?: number; control_ms?: number; errors?: number; last_error?: string;
  processes?: { pid: number; name: string }[];
};
type Dashboard = {
  now: number; since: number; measurementSince: number;
  control: { controller_online: boolean; actual_state: string; desired_state: string; last_seen: string | null; detail: string };
  current: { id: number; title: string | null; end: string | null; phase: string; position: Position | null; error?: string } | null;
  rotation: { enabled: boolean; day: string; selected: number; scripted: number; started: number; aired?: number; detail: string } | null;
  audience: { visitors: number; live: number; peak: number | null; viewers: number; unverified: number; watch_ms: number; clicks: number; stalls: number };
  audienceTotals: { viewers: number; viewersAllMarkets: number; plays: number; watch_ms: number; clicks: number };
  incidents: { key: string; ts: number; show_id: number | null; title: string | null; phase: string; elapsed_ms: number | null; message: string }[];
  subscriptions: { active: number; opted_out: number; new_opt_ins: number; attempts: number; accepted: number };
  mail: { ts: number; show_id: number | null; recipient: string; accepted: number }[];
  shows: {
    id: number; title: string | null; start_at: string; end_at: string | null; script_error: string | null;
    presentations: number; viewers: number; peak: number | null; clicks: number; stalls: number; watch_ms: number; position: Position | null;
  }[];
  diana: Diana[];
};

const NUM = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
function num(value: number | null | undefined, unit = "") {
  return value == null ? "—" : NUM.format(value) + unit;
}
function at(value: number | string, timezone: string, date = false) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, ...(date ? { month: "short", day: "numeric" } : {}), hour: "numeric", minute: "2-digit",
  }).format(new Date(value));
}
function duration(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total >= 3600 ? `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m` :
    `${Math.floor(total / 60)}m ${total % 60}s`;
}
function presentationError(code: string) {
  if (code === "script_length") return "Narration did not fit the slot";
  if (code === "update_required") return "Diana needs an update to play this presentation";
  return "Presentation failed";
}

export function LiveDashboard({ adminKey, active }: { adminKey: string; active: boolean }) {
  const [market, setMarket] = useState("us");
  const [days, setDays] = useState("1");
  const [result, setResult] = useState<{ query: string; data: Dashboard } | null>(null);
  const [error, setError] = useState("");
  const query = `market=${market}&days=${days}`;
  const timezone = marketTimezones[market as keyof typeof marketTimezones] ?? marketTimezones.us;
  const data = result?.query === query ? result.data : null;
  useEffect(() => {
    if (!active || !adminKey) return;
    let timeout: ReturnType<typeof setTimeout>;
    let disposed = false;
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch(`/api/admin/odd-tv/dashboard?${query}`, {
          headers: { "X-Admin-Key": adminKey }, cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Dashboard request returned HTTP ${response.status}.`);
        const next = await response.json() as Dashboard;
        if (!disposed) {
          setResult({ query, data: next });
          setError("");
        }
      } catch (failure) {
        if (!disposed) setError(failure instanceof Error ? failure.message : "Dashboard request failed.");
      }
      if (!disposed) timeout = setTimeout(refresh, 10_000);
    }
    void refresh();
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timeout);
    };
  }, [active, adminKey, query]);
  if (!active) return null;

  const current = data?.current;
  const broadcastLive = current?.phase === "live" && data?.control.actual_state === "running";
  const phase = current?.phase === "live" && !broadcastLive ? "Interrupted" :
    current?.phase === "error" ? "Preparation failed" : current?.phase ?? (data?.rotation?.enabled ? "Between products" : "Off air");
  const latest = data?.diana.at(-1);
  const dianaFresh = latest && data && data.now - latest.ts < 45_000;
  const audience = data?.audience;
  const rotation = data?.rotation;

  return <div className={styles.dashboard}>
    <header className={styles.hero}>
      <div className={styles.heroTop}>
        <div>
          <span className={styles.station}>ODD <span aria-hidden="true">▶</span></span>
          <h2>Live Dashboard</h2>
        </div>
        <div className={styles.filters}>
          <label>Market<select value={market} onChange={event => { setError(""); setMarket(event.target.value); }}>
            {Object.keys(marketTimezones).map(code => <option key={code} value={code}>{code.toUpperCase()}</option>)}
          </select></label>
          <label>Period<select value={days} onChange={event => { setError(""); setDays(event.target.value); }}>
            <option value="1">Last 24 hours</option><option value="7">Last 7 days</option>
          </select></label>
        </div>
      </div>
      {data && <div className={styles.heroBottom}>
        <div>
          <span className={`${styles.state} ${broadcastLive ? styles.onAir : ""}`}>{broadcastLive ? "LIVE" : phase}</span>
          <h3>{current?.title ?? (current ? `Show #${current.id}` : "No product on air")}</h3>
          <p>{current?.position ? `Product ${current.position.product_index} of ${current.position.product_count}` : current ? `Show #${current.id}` : "OneDailyDrop · " + market.toUpperCase()}
            {current?.end && broadcastLive ? ` · ${duration(Date.parse(current.end) - data.now)} left` : ""}
          </p>
          {(current?.error || data.control.detail || rotation?.detail) && <p className={styles.warning}>{current?.error ? presentationError(current.error) : data.control.detail || rotation?.detail}</p>}
        </div>
        <div className={styles.signal}>
          <span>Diana controller</span>
          <strong>{data.control.controller_online ? data.control.actual_state : "Offline"}</strong>
          {data.control.last_seen && <small>Last heartbeat {at(data.control.last_seen, timezone)}</small>}
        </div>
      </div>}
    </header>
    {error && <p role="alert" className={styles.notice}>{error}{data ? " Showing the last successful update." : ""}</p>}
    {!data && !error && <p role="status" className={styles.notice}>Loading live data…</p>}
    {data && audience && <>
      <div className={styles.updated}>
        <span>Measured since {at(data.since, timezone, true)} · {timezone}</span>
        <span>Last updated {at(data.now, timezone)} · Refreshes every 10 s</span>
      </div>
      <section className={styles.metrics} aria-label="Audience metrics">
        <Metric label="Watching now" value={num(audience.live)} note={`Verified playback · peak ${num(audience.peak ?? 0)}`} accent />
        <Metric label="Live page visits" value={num(audience.visitors)} note="Unique browser tabs" />
        <Metric label="Unique viewing sessions" value={num(audience.viewers)} note={`${num(audience.unverified)} used a backup player with unverified playback`} />
        <Metric label="Total watch time" value={duration(audience.watch_ms)} note={`${num(audience.stalls)} observed buffering events`} />
        <Metric label="Shop clicks" value={num(audience.clicks)} note="Clicks from the player" />
      </section>
      <Panel title="All-time audience">
        <p>Since {at(data.measurementSince, timezone, true)} for this market. Counts use anonymous browser tabs.</p>
        <div className={styles.metrics}>
          <Metric label="Unique viewing sessions" value={num(data.audienceTotals.viewers)} note="One count per tab across products" />
          <Metric label="Across all markets" value={num(data.audienceTotals.viewersAllMarkets)} note="Unique viewing sessions" />
          <Metric label="Product presentations watched" value={num(data.audienceTotals.plays)} note="One count per tab per presentation" />
          <Metric label="Total watch time" value={duration(data.audienceTotals.watch_ms)} />
          <Metric label="Shop clicks" value={num(data.audienceTotals.clicks)} />
        </div>
      </Panel>
      <Panel title="Stream incident log">
        <IncidentList data={data} timezone={timezone} />
      </Panel>
      <section className={styles.split}>
        <Panel title="Product rotation">
          {rotation ? <>
            <div className={styles.progress} role="progressbar" aria-label="Products with confirmed playback" aria-valuenow={rotation.aired} aria-valuemax={rotation.selected || 1}>
              <span style={{ width: `${rotation.selected ? (rotation.aired ?? 0) / rotation.selected * 100 : 0}%` }} />
            </div>
            <dl className={styles.facts}>
              <Fact label="Automatic rotation" value={rotation.enabled ? "On" : "Off"} />
              <Fact label="Lineup date" value={rotation.day} />
              <Fact label="Playback confirmed" value={typeof rotation.aired==="number"?`${rotation.aired} / ${rotation.selected}`:"—"} />
              <Fact label="Attempted" value={`${rotation.started} / ${rotation.selected}`} />
              <Fact label="Scripts written" value={`${rotation.scripted} / ${rotation.selected}`} />
            </dl>
          </> : <p>No automatic rotation for this market.</p>}
        </Panel>
        <Panel title="Sales and stock">
          <dl className={styles.facts}>
            <Fact label="Orders and units sold" value="Awaiting affiliate reports" />
            <Fact label="Commission" value="Awaiting affiliate reports" />
            <Fact label="Remaining seller stock" value="No merchant feed connected" />
          </dl>
        </Panel>
      </section>
      <section className={styles.split}>
        <Panel title="Diana telemetry">
          <p>{latest ? `${dianaFresh ? "Last sample" : "Last sample · stale"} ${at(latest.ts, timezone)} · Recent hour` : "Awaiting samples from the Diana controller."}</p>
          <dl className={styles.facts}>
            <Fact label="GPU · CPU · RAM" value={[latest?.gpu_pct, latest?.cpu_pct, latest?.ram_pct].map(value => num(value, "%")).join(" / ")} />
            <Fact label="VRAM" value={latest?.vram_used_mb == null ? "—" : `${num(latest.vram_used_mb)} / ${num(latest.vram_total_mb, " MB")}`} />
            <Fact label="Temperature · Encoder · Clock" value={`${num(latest?.gpu_temp_c, " °C")} / ${num(latest?.encoder_pct, "%")} / ${num(latest?.gpu_mhz, " MHz")}`} />
            <Fact label="Download · Upload" value={`${num(latest?.rx_mbps, " Mbps")} / ${num(latest?.tx_mbps, " Mbps")}`} />
            <Fact label="Controller HTTP round trip" value={num(latest?.control_ms, " ms")} />
          </dl>
          <Trend rows={data.diana} timezone={timezone} />
        </Panel>
        <Panel title="GPU processes">
          {latest?.processes ? latest.processes.length ? <ul className={styles.timeline}>
            {latest.processes.map(proc => <li key={proc.pid}>{proc.name || "Unnamed process"} <small>PID {proc.pid}</small></li>)}
          </ul> : <p>No compute processes reported in the last sample.</p> : <p>Process data unavailable from Diana.</p>}
        </Panel>
      </section>
      <Panel title="Live Drop subscriptions">
        <div className={styles.metrics}>
          <Metric label="Active subscribers" value={num(data.subscriptions.active)} />
          <Metric label="Opted out" value={num(data.subscriptions.opted_out)} />
          <Metric label="New live-page opt-ins" value={num(data.subscriptions.new_opt_ins)} />
          <Metric label="Confirmations accepted" value={num(data.subscriptions.accepted)} note={`${num(data.subscriptions.attempts - data.subscriptions.accepted)} send failures`} />
        </div>
        {data.mail.length > 0 && <ul className={styles.timeline}>
          {data.mail.map((item, index) => <li key={`${item.ts}-${index}`}><time>{at(item.ts, timezone, true)}</time>
            {item.recipient} · {item.accepted ? "Accepted by mail provider" : "Send failed"}{item.show_id ? ` · Show #${item.show_id}` : ""}</li>)}
        </ul>}
        <p>Signup confirmation delivery to inboxes is unverified.</p>
      </Panel>
      <Panel title="Recent shows">
        <p>Last 30 shows in the selected period. Playback and clicks are available from {at(data.measurementSince, timezone, true)}.</p>
        {data.shows.length ? <div className={styles.tableWrap}><table>
          <thead><tr><th>Product</th><th>Start</th><th>Result</th><th>Watched</th><th>Peak</th><th>Watch time</th><th>Buffering</th><th>Clicks</th></tr></thead>
          <tbody>{data.shows.map(show => {
            const measured = Date.parse(show.start_at) >= data.measurementSince;
            return <tr key={show.id}>
              <th scope="row"><span title={show.title ?? undefined}>{show.title ?? "Product unavailable"}</span>
                <small>#{show.id}{show.position ? ` · Product ${show.position.product_index}/${show.position.product_count}` : ""}</small></th>
              <td>{at(show.start_at, timezone, true)}</td>
              <td>{show.script_error ? presentationError(show.script_error) : show.presentations ? "Playback confirmed" : show.id === current?.id ? phase : "Playback unconfirmed"}</td>
              <td>{num(measured || show.viewers ? show.viewers : null)}</td>
              <td>{num(measured || show.peak ? show.peak ?? 0 : null)}</td>
              <td>{measured || show.watch_ms ? duration(show.watch_ms) : "—"}</td>
              <td>{num(measured || show.stalls ? show.stalls : null)}</td>
              <td>{num(measured || show.clicks ? show.clicks : null)}</td>
            </tr>;
          })}</tbody>
        </table></div> : <p>No shows started in this period.</p>}
      </Panel>
    </>}
  </div>;
}

function Metric({ label, value, note, accent }: { label: string; value: string; note?: string; accent?: boolean }) {
  return <div className={`${styles.metric} ${accent ? styles.metricAccent : ""}`}>
    <span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}
  </div>;
}
function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className={styles.panel}><h3>{title}</h3>{children}</section>;
}
function Fact({ label, value }: { label: string; value: ReactNode }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function Trend({ rows, timezone }: { rows: Diana[]; timezone: string }) {
  const samples = rows.filter(row => row.gpu_pct != null);
  if (samples.length < 2) return null;
  const left = samples[0].ts;
  const span = samples[samples.length - 1].ts - left;
  const path = samples.map((row, i) =>
    `${!i || row.ts - samples[i - 1].ts > 45_000 ? "M" : "L"} ${(row.ts - left) / span * 320} ${76 - (row.gpu_pct ?? 0) * .72}`).join(" ");
  return <figure className={styles.chart}>
    <figcaption>GPU load · 0–100%</figcaption>
    <svg viewBox="0 0 320 80" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 4H320 M0 40H320 M0 76H320" className={styles.gridLines} />
      <path d={path} className={styles.trace} vectorEffect="non-scaling-stroke" />
    </svg>
    <div><span>{at(left, timezone)}</span><span>{at(left + span, timezone)}</span></div>
  </figure>;
}

function IncidentList({ data, timezone }: { data: Dashboard; timezone: string }) {
  return <>
    {!data.control.controller_online && data.control.desired_state === "running" && <p className={styles.notice}>Diana is offline while the stream is requested.</p>}
    {data.incidents.length ? <ul className={styles.timeline}>
      {data.incidents.map(item => <li key={item.key}>
        <time dateTime={new Date(item.ts).toISOString()}>{at(item.ts, timezone, true)}</time>
        <strong>{item.phase === "on_air" ? item.elapsed_ms == null ? "During the show" : `${duration(item.elapsed_ms)} into the show` :
          item.phase === "preparing" ? "While preparing" : "Between products"}</strong>
        {item.show_id ? ` · Show #${item.show_id}` : ""}{item.title ? ` · ${item.title}` : ""}
        <p>{item.message}</p>
      </li>)}
    </ul> : <p>No broadcast incidents recorded in this period.</p>}
    <p>Viewer buffering is counted under Recent shows.</p>
  </>;
}
