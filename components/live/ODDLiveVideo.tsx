"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type Hls from "hls.js";
import { recordLiveTvEvent } from "@/lib/analyticsSession";
import styles from "./ODDLiveChannel.module.css";

/** Own the video element so landscape framing and audio controls stay usable. */
export function ODDLiveVideo({ embedUrl, children, stageContent, market, showId, showStart, reconnecting = false, onUnavailable, onPresentationReady, onCountdown }: {
  embedUrl: string;
  market: string;
  showId?: number;
  showStart?: string;
  children: ReactNode;
  stageContent?: ReactNode;
  reconnecting?: boolean;
  onUnavailable: (value: boolean) => void;
  onPresentationReady: (showId: number) => void;
  onCountdown: (seconds: number | null) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [muted, setMuted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const wasReconnecting = useRef(false);
  const viewerPaused = useRef(false);
  const livePosition = useRef<(() => number | null) | null>(null);
  const playbackDate = useRef<(() => number | null) | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !ready || failed || reconnecting) return;
    const start = Date.parse(showStart ?? "");
    if (!Number.isFinite(start)) return;
    const clearCountdown = () => onCountdown(null);
    const reportPresentationReady = () => {
      if (video.paused || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        clearCountdown();
        return;
      }
      const date = playbackDate.current?.();
      const remaining = date != null ? start - date : null;
      onCountdown(remaining != null && remaining > 0 && remaining <= 3000 ? Math.ceil(remaining / 1000) : null);
      if (showId && (remaining == null || remaining <= 0)) onPresentationReady(showId);
    };
    reportPresentationReady();
    video.addEventListener("playing", reportPresentationReady);
    video.addEventListener("timeupdate", reportPresentationReady);
    const interrupted = ["waiting", "stalled", "pause", "seeking"];
    interrupted.forEach(event => video.addEventListener(event, clearCountdown));
    return () => {
      video.removeEventListener("playing", reportPresentationReady);
      video.removeEventListener("timeupdate", reportPresentationReady);
      interrupted.forEach(event => video.removeEventListener(event, clearCountdown));
      clearCountdown();
    };
  }, [showId, showStart, ready, failed, reconnecting, onPresentationReady, onCountdown]);

  useEffect(() => {
    const video = videoRef.current;
    if (!showId || !video || viewerPaused.current || video.seeking) return;
    const position = livePosition.current?.();
    if (position != null && position - video.currentTime > 4) video.currentTime = position;
  }, [showId]);

  useEffect(() => {
    if (failed && wasReconnecting.current && !reconnecting)
      setAttempt(epoch => epoch + 1);
    wasReconnecting.current = reconnecting;
  }, [failed, reconnecting]);

  useEffect(() => {
    onUnavailable(failed);
    if (!failed) return;
    const retry = window.setTimeout(() => setAttempt(epoch => epoch + 1), 12000);
    return () => window.clearTimeout(retry);
  }, [failed, attempt, onUnavailable]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setReady(false);
    video.autoplay = !viewerPaused.current;
    const base = new URL(embedUrl);
    base.pathname = base.pathname.replace(/\/?$/, "/");
    const endpoint = new URL("index.m3u8", base);
    endpoint.search = base.search;
    let disposed = false;
    let hls: Hls | null = null;
    let hasData = false;
    livePosition.current = () => {
      if (hls) return hls.liveSyncPosition;
      const ranges = video.seekable;
      return ranges.length ? Math.max(ranges.start(ranges.length - 1), ranges.end(ranges.length - 1) - 3) : null;
    };
    playbackDate.current = () => {
      if (hls) return hls.playingDate?.getTime() ?? null;
      const nativeVideo = video as HTMLVideoElement & {getStartDate?: () => Date};
      const origin = nativeVideo.getStartDate?.()?.getTime();
      return origin != null && Number.isFinite(origin) ? origin + video.currentTime * 1000 : null;
    };
    const reportFailure = () => {
      if (disposed) return;
      window.clearTimeout(timeout);
      setFailed(true);
    };
    const startPlayback = async () => {
      if (viewerPaused.current) return;
      try {
        await video.play();
      } catch (error) {
        if (disposed || !(error instanceof DOMException) || error.name !== "NotAllowedError") return;
        video.muted = true;
        setMuted(true);
        await video.play().catch(() => {});
      }
    };
    const timeout = window.setTimeout(() => {
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) reportFailure();
    }, 15000);
    let lastTime = video.currentTime;
    let lastProgress = performance.now();
    const markReady = () => {
      hasData = true;
      lastProgress = performance.now();
      window.clearTimeout(timeout);
      setReady(true);
      setFailed(false);
    };
    const progressCheck = window.setInterval(() => {
      const now = performance.now();
      if (!hasData || viewerPaused.current || document.hidden || video.seeking || video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        lastProgress = now;
        return;
      }
      if (now - lastProgress >= 8000) {
        window.clearInterval(progressCheck);
        reportFailure();
        setAttempt(epoch => epoch + 1);
      }
    }, 1000);
    video.addEventListener("loadeddata", markReady);
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.addEventListener("error", reportFailure);
      video.src = endpoint.toString();
      void startPlayback();
    } else {
      void import("hls.js").then(({ default: HlsPlayer }) => {
        if (disposed) return;
        if (!HlsPlayer.isSupported()) { reportFailure(); return; }
        hls = new HlsPlayer({
          lowLatencyMode: true,
          liveSyncDurationCount: 1,
          liveMaxLatencyDurationCount: 3,
          maxLiveSyncPlaybackRate: 1.2,
          maxBufferLength: 4,
          maxMaxBufferLength: 8,
          backBufferLength: 5,
        });
        hls.on(HlsPlayer.Events.ERROR, (_event, data) => {
          if (data.fatal) { hls?.stopLoad(); reportFailure(); }
        });
        hls.on(HlsPlayer.Events.MANIFEST_PARSED, () => {
          void startPlayback();
        });
        hls.loadSource(endpoint.toString());
        hls.attachMedia(video);
      }).catch(reportFailure);
    }
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      window.clearInterval(progressCheck);
      livePosition.current = null;
      playbackDate.current = null;
      video.removeEventListener("loadeddata", markReady);
      video.removeEventListener("error", reportFailure);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
    };
  }, [embedUrl, attempt]);

  useEffect(() => {
    if (!showId) return;
    const video = videoRef.current;
    if (!video) return;
    let reportedPlaying = false;
    let lastFrame = -1;
    const reportPlaying = () => {
      if (video.paused || video.ended || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
      if (video.currentTime === lastFrame) return;
      lastFrame = video.currentTime;
      reportedPlaying = true;
      recordLiveTvEvent(market, "playing", showId);
    };
    const stop = (event: Event) => {
      if (!reportedPlaying) return;
      reportedPlaying = false;
      recordLiveTvEvent(market, event.type === "waiting" ? "stall" : "pause", showId);
    };
    const stopEvents = ["pause", "ended", "waiting", "error", "emptied"];
    video.addEventListener("playing", reportPlaying);
    for (const event of stopEvents) video.addEventListener(event, stop);
    window.addEventListener("pagehide", stop);
    reportPlaying();
    const timer = window.setInterval(reportPlaying, 10_000);
    return () => {
      stop(new Event("pause"));
      window.clearInterval(timer);
      window.removeEventListener("pagehide", stop);
      video.removeEventListener("playing", reportPlaying);
      for (const event of stopEvents) video.removeEventListener(event, stop);
    };
  }, [market, showId]);

  function togglePlayback() {
    const video=videoRef.current;
    if(!video)return;
    viewerPaused.current=!video.paused;
    if(video.paused)void video.play().catch(()=>{});
    else video.pause();
  }

  function toggleSound() {
    const video=videoRef.current;
    if(!video)return;
    video.muted=!video.muted;
    setMuted(video.muted);
    if(!video.muted&&video.paused){
      viewerPaused.current=false;
      void video.play().catch(()=>{});
    }
  }

  return <>
    <div className={styles.stage}>
      <video ref={videoRef} className={styles.player} autoPlay muted={muted} playsInline disablePictureInPicture
        onPlaying={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)}
        aria-label="ODD Live shopping television stream" />
      {failed?<div className={styles.streamNotice}>
        <p role="status">Reconnecting to the live video…</p>
        <button type="button" onClick={()=>setAttempt(epoch=>epoch+1)}>Retry video</button>
        <a href={embedUrl} target="_blank" rel="noopener noreferrer"
          onClick={()=>{if(showId)recordLiveTvEvent(market,"iframe",showId);}}>Open backup player</a>
      </div>:!ready?<p className={styles.connecting} role="status">Connecting to the live show…</p>:null}
      {stageContent}
    </div>
    <div className={styles.toolbar}>
      <div className={styles.controls} role="group" aria-label="Live player controls">
        <button type="button" disabled={failed} onClick={togglePlayback} aria-label={playing?"Pause live video":"Play live video"} title={playing?"Pause":"Play"}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
            {playing?<path d="M7 5h4v14H7zm6 0h4v14h-4z"/>:<path d="m8 5 12 7-12 7z"/>}
          </svg>
        </button>
        <button type="button" disabled={failed} onClick={toggleSound} aria-label={muted?"Turn on live sound":"Mute live sound"} title={muted?"Turn on sound":"Mute"}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 9h4l5-4v14l-5-4H3z"/>
            {muted?<path d="m16 9 5 6m0-6-5 6"/>:<path d="M16 9a4 4 0 0 1 0 6m2-9a8 8 0 0 1 0 12"/>}
          </svg>
        </button>
        {children}
      </div>
    </div>
  </>;
}
