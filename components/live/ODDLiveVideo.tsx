"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type Hls from "hls.js";
import { recordLiveTvEvent } from "@/lib/analyticsSession";
import styles from "./ODDLiveChannel.module.css";

/** Own the video element so landscape framing and audio controls stay usable. */
export function ODDLiveVideo({ embedUrl, children, stageContent, market, showId, reconnecting = false }: {
  embedUrl: string;
  market: string;
  showId?: number;
  children: ReactNode;
  stageContent?: ReactNode;
  reconnecting?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [fallback, setFallback] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [muted, setMuted] = useState(false);
  const [fallbackEpoch, setFallbackEpoch] = useState(0);
  const wasReconnecting = useRef(false);

  useEffect(() => {
    if (fallback && wasReconnecting.current && !reconnecting)
      setFallbackEpoch(epoch => epoch + 1);
    wasReconnecting.current = reconnecting;
  }, [fallback, reconnecting]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || fallback) return;
    const base = new URL(embedUrl);
    base.pathname = base.pathname.replace(/\/?$/, "/");
    const endpoint = new URL("index.m3u8", base);
    endpoint.search = base.search;
    let disposed = false;
    let hls: Hls | null = null;
    const useFallback = () => { if (!disposed) setFallback(true); };
    const startPlayback = async () => {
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
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) useFallback();
    }, 15000);
    const markReady = () => { window.clearTimeout(timeout); setReady(true); };
    video.addEventListener("loadeddata", markReady);
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.addEventListener("error", useFallback);
      video.src = endpoint.toString();
      void startPlayback();
    } else {
      void import("hls.js").then(({ default: HlsPlayer }) => {
        if (disposed) return;
        if (!HlsPlayer.isSupported()) { useFallback(); return; }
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
          if (data.fatal) useFallback();
        });
        hls.on(HlsPlayer.Events.MANIFEST_PARSED, () => {
          void startPlayback();
        });
        hls.loadSource(endpoint.toString());
        hls.attachMedia(video);
      }).catch(useFallback);
    }
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      video.removeEventListener("loadeddata", markReady);
      video.removeEventListener("error", useFallback);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
    };
  }, [embedUrl, fallback]);

  useEffect(() => {
    if (!showId) return;
    if (fallback) {
      recordLiveTvEvent(market, "iframe", showId);
      return;
    }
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
  }, [fallback, market, showId]);

  function togglePlayback() {
    const video=videoRef.current;
    if(!video)return;
    if(video.paused)void video.play().catch(()=>{});
    else video.pause();
  }

  function toggleSound() {
    const video=videoRef.current;
    if(!video)return;
    video.muted=!video.muted;
    setMuted(video.muted);
    if(!video.muted&&video.paused)void video.play().catch(()=>{});
  }

  if (fallback) {
    const source=new URL(embedUrl);
    source.searchParams.set("autoplay","true");
    source.searchParams.set("muted","false");
    source.searchParams.set("disablepictureinpicture","true");
    return <>
      <div className={styles.stage}>
        <iframe key={fallbackEpoch}
          src={source.toString()}
          title="ODD Live shopping television stream"
          allow="autoplay; fullscreen 'none'; picture-in-picture 'none'"
          referrerPolicy="strict-origin-when-cross-origin"
          className={styles.fallbackPlayer}/>
        {stageContent}
      </div>
      {children?<div className={styles.toolbar}>
        <div className={styles.controls} role="group" aria-label="Live player layout">{children}</div>
      </div>:null}
    </>;
  }
  return <>
    <div className={styles.stage}>
      <video ref={videoRef} className={styles.player} autoPlay muted={muted} playsInline disablePictureInPicture
        onPlaying={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)}
        aria-label="ODD Live shopping television stream" />
      {!ready?<p className={styles.connecting} role="status">Connecting to the live show…</p>:null}
      {stageContent}
    </div>
    <div className={styles.toolbar}>
      <div className={styles.controls} role="group" aria-label="Live player controls">
        <button type="button" onClick={togglePlayback} aria-label={playing?"Pause live video":"Play live video"} title={playing?"Pause":"Play"}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
            {playing?<path d="M7 5h4v14H7zm6 0h4v14h-4z"/>:<path d="m8 5 12 7-12 7z"/>}
          </svg>
        </button>
        <button type="button" onClick={toggleSound} aria-label={muted?"Turn on live sound":"Mute live sound"} title={muted?"Turn on sound":"Mute"}>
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
