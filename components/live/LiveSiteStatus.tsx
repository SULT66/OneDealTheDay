"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { LiveDropView } from "./LiveDropPanel";

type Status = {
  drop: LiveDropView | null;
  broadcast: { started_at: string; title: string | null } | null;
};
const empty: Status = { drop: null, broadcast: null };
const LiveSiteContext = createContext({ ...empty, seconds: null as number | null, elapsed: null as number | null });

export function liveSiteClock(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(total % 60)}` : `${pad(minutes)}:${pad(total % 60)}`;
}

export function LiveSiteStatus({ market, children }: { market: string; children: ReactNode }) {
  const [status, setStatus] = useState<Status>(empty);
  const [anchor, setAnchor] = useState<{ server: number; local: number } | null>(null);
  const [localNow, setLocalNow] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const check = async () => {
      const response = await fetch(`/api/live/current?market=${encodeURIComponent(market)}`, {
        signal: controller.signal,
        cache: "no-store",
      }).catch(() => null);
      if (!response?.ok) return;
      const body = await response.json().catch(() => null) as (Partial<Status> & { server_now?: string }) | null;
      if (!body || controller.signal.aborted) return;
      const local = performance.now();
      const server = Date.parse(body.server_now ?? "");
      setStatus({ drop: body.drop ?? null, broadcast: body.broadcast ?? null });
      setAnchor({ server: Number.isFinite(server) ? server : Date.now(), local });
      setLocalNow(local);
    };
    void check();
    const timer = window.setInterval(check, 15000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [market]);

  const ticking = Boolean(status.drop || status.broadcast);
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setLocalNow(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const time = anchor ? anchor.server + localNow - anchor.local : null;
  const { drop, broadcast } = status;
  const cutoff = Date.parse(drop?.state === "live" ? drop.end_at : drop?.start_at ?? "");
  const start = Date.parse(broadcast?.started_at ?? drop?.start_at ?? "");
  const seconds = time !== null && Number.isFinite(cutoff) ? Math.max(0, Math.ceil((cutoff - time) / 1000)) : null;
  const elapsed = time !== null && Number.isFinite(start) ? Math.max(0, Math.floor((time - start) / 1000)) : null;

  return <LiveSiteContext.Provider value={{ drop, broadcast, seconds, elapsed }}>{children}</LiveSiteContext.Provider>;
}

export function useLiveSiteStatus() {
  return useContext(LiveSiteContext);
}
