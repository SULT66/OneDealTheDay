"use client";

import { ProgressLink as Link } from "@/components/site/ProgressLink";
import { liveSiteClock, useLiveSiteStatus } from "./LiveSiteStatus";

export function LiveNavLink({ market, label }: { market: string; label: string }) {
  const { broadcast, drop, seconds, elapsed } = useLiveSiteStatus();
  const onAir = Boolean(broadcast || (drop?.state === "live" && seconds !== 0));
  const soon = !onAir && drop?.state === "waiting";

  return (
    <Link href={`/${market}/live`}
      className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-full px-4 text-sm font-semibold leading-none text-danger transition-colors hover:bg-surface-2"
      aria-label={onAir ? `${label} - on air` : label}>
      <span aria-hidden="true" className={onAir || soon
        ? "h-2 w-2 shrink-0 rounded-full bg-danger motion-safe:animate-pulse"
        : "h-2 w-2 shrink-0 rounded-full border border-danger/70"} />
      <span>{label}</span>
      {onAir && elapsed !== null ? <span className="tabular-nums opacity-80" title="Total time on air">{liveSiteClock(elapsed)}</span> : null}
      {soon && seconds !== null && seconds > 0 ? <span className="tabular-nums opacity-80">in {liveSiteClock(seconds)}</span> : null}
    </Link>
  );
}
