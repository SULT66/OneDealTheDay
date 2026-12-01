"use client";

import {useCallback,useEffect,useState,type ReactNode} from "react";
import styles from "./ODDLiveChannel.module.css";
import {ODDLiveVideo} from "./ODDLiveVideo";
import {analyticsSessionId} from "@/lib/analyticsSession";

type Product = {
  id:number;title:string;brand:string|null;retailer_name:string|null;
  description:string|null;price:number|null;currency:string|null;
  image_url:string|null;affiliate_url:string|null;price_verified:boolean;
};
type Show = {
  show_id:number;state:string;product_index:number;product_count:number;
  start_at:string;end_at:string;server_now?:string;seconds_remaining:number;viewer_count:number;
  product:Product|null;
};
type Props = {
  embedUrl:string;market:string;compact?:boolean;
  onFullscreen?:()=>void;onSizeToggle?:()=>void;onCompactToggle?:()=>void;expanded?:boolean;
};

export function ODDLiveTvExperience({
  embedUrl,market,compact=false,onFullscreen,onSizeToggle,
  onCompactToggle,expanded=false,
}:Props) {
  const [show,setShow]=useState<Show|null>(null);
  const [viewerCount,setViewerCount]=useState(0);

  const refresh=useCallback(async()=>{
    const current=await fetch("/api/odd-tv/live?market="+encodeURIComponent(market),{cache:"no-store"}).catch(()=>null);
    if(!current?.ok)return;
    const data=(await current.json().catch(()=>({}))) as {show?:Show|null};
    setShow(data.show||null);
    setViewerCount(Number(data.show?.viewer_count)||0);
  },[market]);

  useEffect(()=>{
    void refresh();
    const timer=setInterval(()=>void refresh(),5000);
    return()=>clearInterval(timer);
  },[refresh]);

  useEffect(()=>{
    if(!show?.show_id)return;
    let disposed=false;
    const showId=show.show_id;
    const sendPresence=async(active:boolean)=>{
      try{
        const response=await fetch("/api/odd-tv/viewers",{
          method:"POST",keepalive:!active,headers:{"Content-Type":"application/json"},
          body:JSON.stringify({market,show_id:showId,session_id:analyticsSessionId(),active}),
        });
        const data=await response.json().catch(()=>({})) as {viewer_count?:number};
        if(!disposed&&active&&Number.isFinite(data.viewer_count))
          setViewerCount(Number(data.viewer_count));
      }catch{}
    };
    const pulse=()=>void sendPresence(document.visibilityState==="visible");
    const leave=()=>void sendPresence(false);
    pulse();
    const timer=setInterval(pulse,12000);
    document.addEventListener("visibilitychange",pulse);
    window.addEventListener("pagehide",leave);
    return()=>{
      disposed=true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange",pulse);
      window.removeEventListener("pagehide",leave);
      void sendPresence(false);
    };
  },[market,show?.show_id]);

  const product=show?.product;
  const price=product?.price!=null&&product.currency
    ?new Intl.NumberFormat("en-US",{style:"currency",currency:product.currency}).format(product.price)
    :null;

  const compactControl=<button type="button" onClick={onCompactToggle} aria-label={compact?"Restore live player":"Minimize live player"} title={compact?"Restore player":"Mini player"}><LiveIcon name={compact?"restore":"minimize"}/></button>;
  return (
    <div className={[styles.experience,compact?styles.compact:""].join(" ")}>
      <div className={styles.stage}>
        <ODDLiveVideo embedUrl={embedUrl} fallbackControls={compact?compactControl:null}>
          {!compact?<button type="button" onClick={onSizeToggle} aria-label={expanded?"Return to normal size":"Enlarge live player"} aria-pressed={expanded} title={expanded?"Normal size":"Theater mode"}><LiveIcon name="size"/></button>:null}
          <button type="button" onClick={onFullscreen} aria-label="Toggle full screen" title="Full screen"><LiveIcon name="fullscreen"/></button>
          {compactControl}
        </ODDLiveVideo>
        <div className={styles.onAir}>
          <span role="status" className={show?.state==="live"?styles.liveBadge:styles.offlineBadge}>
            <span className={styles.statusDot} aria-hidden="true"/>{show?.state==="live"?"LIVE":"Standby"}
          </span>
          {show?.state==="live"?<LiveElapsed key={show.show_id} start={show.start_at} end={show.end_at} serverNow={show.server_now}/>:null}
        </div>
        {show?<span className={styles.viewers}><LiveIcon name="viewers"/>{viewerCount}<span> watching</span></span>:null}
      </div>
      {!compact?<aside className={styles.sidebar} aria-label="Featured product">
        <section className={styles.productSection} aria-label="Currently featured product">
          <div className={styles.sectionLabel}><span className={styles.accentDot}/>{product?"IN THE SPOTLIGHT":"COMING UP"}
            {show&&show.product_count>1?<span className={styles.productCount}>{show.product_index} / {show.product_count}</span>:null}
          </div>
          {product?<>
            {product.image_url?<div className={styles.productImage}><img src={product.image_url} alt={product.title} loading="eager"/></div>:null}
            <div className={styles.productDetails}>
            <p className={styles.retailer}>{product.retailer_name||product.brand||"Featured find"}</p>
            <h3 className={styles.productTitle}>{product.title}</h3>
            {price&&product.price_verified?<p className={styles.price}>{price}</p>:null}
            {product.affiliate_url?<a href={product.affiliate_url} target="_blank" rel="noopener sponsored" className={styles.shopButton}>Shop this find <LiveIcon name="arrow"/></a>:null}
            </div>
            <p className={styles.shopNote}>Purchase on the store’s website. Final price and availability may change.</p>
          </>:<div className={styles.emptyProduct}><LiveIcon name="bag"/><h3>Your next great find</h3><p>Featured product details will appear here when the show starts.</p></div>}
        </section>
      </aside>:null}
    </div>
  );
}

function LiveElapsed({start,end,serverNow}:{start:string;end:string;serverNow?:string}) {
  const startMs=Date.parse(start);
  const endMs=Date.parse(end);
  const initialServerMs=Date.parse(serverNow??"");
  const [seconds,setSeconds]=useState(()=>Number.isFinite(initialServerMs)&&Number.isFinite(startMs)&&Number.isFinite(endMs)
    ? Math.floor(Math.max(0,Math.min(endMs,initialServerMs)-startMs)/1000)
    : 0);

  useEffect(()=>{
    if(!Number.isFinite(startMs)||!Number.isFinite(endMs))return;
    const serverMs=Number.isFinite(initialServerMs)?initialServerMs:Date.now();
    const anchor=performance.now();
    const update=()=>{
      const elapsed=Math.floor(Math.max(0,Math.min(endMs,serverMs+performance.now()-anchor)-startMs)/1000);
      setSeconds(previous=>Math.max(previous,elapsed));
    };
    update();
    const interval=window.setInterval(update,250);
    return()=>window.clearInterval(interval);
  },[startMs,endMs,initialServerMs]);

  if(!Number.isFinite(startMs)||!Number.isFinite(endMs))return null;
  const time=[Math.floor(seconds/60),seconds%60].map(unit=>String(unit).padStart(2,"0")).join(":");
  return <time className={styles.liveClock} dateTime={"PT"+seconds+"S"} aria-label={"Elapsed broadcast time "+time}>{time}</time>;
}

function LiveIcon({name}:{name:string}) {
  const paths:Record<string,ReactNode>={
    viewers:<><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></>,
    fullscreen:<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>,
    size:<><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14m10-14v14"/></>,
    minimize:<><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M13 12h6v5h-6z"/></>,
    restore:<path d="M7 17 17 7M7 7h10v10"/>,
    arrow:<path d="M4 12h16m-6-6 6 6-6 6"/>,
    bag:<><path d="M5 8h14l2 13H3L5 8Z"/><path d="M8 8V6a4 4 0 0 1 8 0v2"/></>,
  };
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
