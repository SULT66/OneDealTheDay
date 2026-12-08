"use client";

import {useEffect,useRef,useState} from "react";
import styles from "./ODDLiveChannel.module.css";

export type ProductMedia = {images:string[];video_url:string|null;video_start_seconds:number};
type LineupProduct = {
  id:number;title:string;image_url:string|null;affiliate_url:string|null;
  status:"previous"|"live"|"next"|"upcoming";
};
export type LiveLineup = {last_show_id:number|null;products:LineupProduct[]};

const labels = {previous:"Previously",live:"On air",next:"Up next",upcoming:"Later"} as const;

export function httpsLink(value:string|null|undefined) {
  try {
    const url=new URL(value??"");
    return url.protocol==="https:"&&!url.username&&!url.password?url.href:null;
  } catch { return null; }
}

export function ProductGallery({photos,title}:{photos:string[];title:string}) {
  const [index,setIndex]=useState(0);
  const [paused,setPaused]=useState(false);
  const [broken,setBroken]=useState<string[]>([]);
  const available=photos.filter(url=>!broken.includes(url));
  const total=available.length;
  const selected=total?index%total:0;
  const photo=available[selected]??"/product-placeholder.svg";

  useEffect(()=>{
    if(paused||total<2||window.matchMedia("(prefers-reduced-motion: reduce)").matches)return;
    const timer=window.setInterval(()=>setIndex(current=>(current+1)%total),6000);
    return()=>window.clearInterval(timer);
  },[paused,total]);

  return <div className={styles.gallery} onMouseEnter={()=>setPaused(true)} onMouseLeave={()=>setPaused(false)}
    onFocus={()=>setPaused(true)} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))setPaused(false);}}>
    <img className={styles.onScreenImage} src={photo} alt={title}
      onError={()=>{if(available[selected])setBroken(previous=>[...previous,photo]);}}/>
    {total>1?<div className={styles.photoControls}>
      <button type="button" aria-label="Previous product photo" onClick={()=>setIndex((selected+total-1)%total)}>‹</button>
      <span aria-label={`Product photo ${selected+1} of ${total}`}>{selected+1} / {total}</span>
      <button type="button" aria-label="Next product photo" onClick={()=>setIndex((selected+1)%total)}>›</button>
    </div>:null}
  </div>;
}

export function ProductInset({url,title,start,serverNow,cue}:{url:string;title:string;start:string;serverNow?:string;cue:number}) {
  const [elapsed,setElapsed]=useState(-1);
  const [finished,setFinished]=useState(false);
  const startMs=Date.parse(start);
  const syncedMs=Date.parse(serverNow??"");
  useEffect(()=>{
    if(!Number.isFinite(startMs))return;
    const initial=Number.isFinite(syncedMs)?syncedMs:Date.now();
    const anchor=performance.now();
    const update=()=>setElapsed(Math.floor((initial+performance.now()-anchor-startMs)/1000));
    update();
    const timer=window.setInterval(update,500);
    return()=>window.clearInterval(timer);
  },[startMs,syncedMs]);
  if(finished||elapsed<cue)return null;
  return <video className={styles.productInset} aria-label={`Product video: ${title}`}
    src={url} autoPlay muted playsInline preload="metadata"
    onLoadedMetadata={event=>{
      const video=event.currentTarget;
      const offset=Math.max(0,elapsed-cue);
      if(Number.isFinite(video.duration)&&offset>=video.duration)setFinished(true);
      else if(offset>0&&Number.isFinite(video.duration))video.currentTime=offset;
    }} onEnded={()=>setFinished(true)} onError={()=>setFinished(true)}/>;
}

export function LiveInterlude({visible,starting,countdown}:{visible:boolean;starting:boolean;countdown:number|null}) {
  return <div className={styles.interlude} data-visible={visible} aria-hidden="true">
    <div className={styles.interludeTitles}>
      <div className={styles.interludeBrand}>
        <img src="/brand/onedailydrop-tag-v2.webp" alt="" width={40} height={48}/>
        <span>OneDailyDrop</span>
      </div>
      <strong>Live Drop</strong>
      {starting?<div className={styles.interludeCue}>
        <span>Chloe is coming up</span>
        {countdown!=null?<b>{countdown}</b>:null}
      </div>:null}
    </div>
  </div>;
}

export function StageTicker({title,next}:{title:string;next?:string}) {
  const [paused,setPaused]=useState(false);
  const text = next ? `On air: ${title}  ·  Up next: ${next}` : `On air: ${title}`;
  return <button type="button" className={styles.stageTicker} aria-pressed={paused}
    aria-label={`${text}. ${paused?"Resume ticker":"Pause ticker"}`} onClick={()=>setPaused(value=>!value)}>
    <span className={styles.tickerBrand}>OneDailyDrop</span>
    <span className={styles.tickerWindow} aria-hidden="true">
      <span className={styles.tickerMotion}><span>{text}</span><span>{text}</span></span>
    </span>
  </button>;
}

export function ProductLineup({products,activePurchaseId,onLiveClick}:{products:LineupProduct[];activePurchaseId?:number;onLiveClick:()=>void}) {
  const rail=useRef<HTMLUListElement>(null);
  const [paused,setPaused]=useState(false);
  const [auto,setAuto]=useState(true);
  const [reduced,setReduced]=useState(false);
  useEffect(()=>{
    const media=window.matchMedia("(prefers-reduced-motion: reduce)");
    const update=()=>setReduced(media.matches);
    update();
    media.addEventListener("change",update);
    return()=>media.removeEventListener("change",update);
  },[]);

  function move(direction:number) {
    const strip=rail.current;
    if(!strip)return;
    const first=strip.firstElementChild;
    const gap=Number.parseFloat(getComputedStyle(strip).columnGap)||0;
    const step=(first?.getBoundingClientRect().width??200)+gap;
    const end=strip.scrollWidth-strip.clientWidth;
    if(end<=0)return;
    const position=direction>0&&strip.scrollLeft>=end-4?0:
      direction<0&&strip.scrollLeft<=4?end:strip.scrollLeft+step*direction;
    strip.scrollTo({left:position,behavior:reduced?"instant":"smooth"});
  }

  useEffect(()=>{
    if(paused||!auto||reduced||products.length<2)return;
    const timer=window.setInterval(()=>move(1),6500);
    return()=>window.clearInterval(timer);
  },[paused,auto,reduced,products.length]);

  if(!products.length)return null;
  return <section className={styles.lineup} aria-label="Live Drop product lineup"
    onMouseEnter={()=>setPaused(true)} onMouseLeave={()=>setPaused(false)}
    onFocus={()=>setPaused(true)} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))setPaused(false);}}>
    <div className={styles.lineupHeader}><h3>Live lineup</h3><div className={styles.lineupControls}>
      {!reduced?<button type="button" onClick={()=>setAuto(value=>!value)}>{auto?"Pause scrolling":"Resume scrolling"}</button>:null}
      <button type="button" onClick={()=>move(-1)} aria-label="Scroll lineup back">‹</button>
      <button type="button" onClick={()=>move(1)} aria-label="Scroll lineup forward">›</button>
    </div></div>
    <ul ref={rail} className={styles.lineupRail} aria-label="Products in rotation">
      {products.map(product=>{
        const href=httpsLink(product.affiliate_url);
        return <li key={product.id} className={styles.lineupCard} data-status={product.status}>
          <img src={httpsLink(product.image_url)??"/product-placeholder.svg"} alt="" loading="lazy"
            onError={event=>{if(!event.currentTarget.src.endsWith("/product-placeholder.svg"))event.currentTarget.src="/product-placeholder.svg";}}/>
          <div><span className={styles.lineupLabel}>{labels[product.status]}</span>
            <p title={product.title}>{product.title}</p>
            {href&&product.id!==activePurchaseId?<a href={href} target="_blank" rel="noopener sponsored"
              onClick={product.status==="live"?onLiveClick:undefined}
              onAuxClick={product.status==="live"?event=>{if(event.button===1)onLiveClick();}:undefined}>Buy now</a>:null}
          </div>
        </li>;
      })}
    </ul>
  </section>;
}
