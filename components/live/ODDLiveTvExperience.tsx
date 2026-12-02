"use client";

import {useCallback,useEffect,useState,type ReactNode} from "react";
import styles from "./ODDLiveChannel.module.css";
import {ODDLiveVideo} from "./ODDLiveVideo";
import {analyticsSessionId} from "@/lib/analyticsSession";

type Product = {
  id:number;title:string;brand:string|null;retailer_name:string|null;
  description:string|null;price:number|null;reference_price?:number|null;currency:string|null;
  image_url:string|null;affiliate_url:string|null;price_verified:boolean;
};
type Show = {
  show_id:number;state:string;product_index:number;product_count:number;
  start_at:string;end_at:string;server_now?:string;seconds_remaining:number;viewer_count:number;
  product:Product|null;
};
type Props = {
  embedUrl:string;market:string;compact?:boolean;
  onFullscreen?:()=>void;onSizeToggle?:()=>void;onCompactToggle?:()=>void;expanded?:boolean;fullscreen?:boolean;
};

export function ODDLiveTvExperience({
  embedUrl,market,compact=false,onFullscreen,onSizeToggle,
  onCompactToggle,expanded=false,fullscreen=false,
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
  const offer=product?formatOffer(product):null;

  const displayControls=<>
    {!compact&&!fullscreen?<button type="button" onClick={onSizeToggle} aria-label={expanded?"Medium player":"Wide player"} aria-pressed={expanded} title={expanded?"Medium player":"Wide player"}><LiveIcon name="size"/></button>:null}
    {!compact?<button type="button" onClick={onFullscreen} aria-label={fullscreen?"Exit full screen":"Full screen"} title={fullscreen?"Exit full screen":"Full screen"}><LiveIcon name="fullscreen"/></button>:null}
    <button type="button" onClick={onCompactToggle} aria-label={compact?"Restore live player":"Mini player"} title={compact?"Restore player":"Mini player"}><LiveIcon name={compact?"restore":"minimize"}/></button>
  </>;
  return (
    <div className={[styles.experience,compact?styles.compact:""].join(" ")}>
      <div className={styles.stage}>
        <ODDLiveVideo embedUrl={embedUrl} fallbackControls={displayControls}>{displayControls}</ODDLiveVideo>
        <div className={styles.onAir}>
          <span role="status" className={show?.state==="live"?styles.liveBadge:styles.offlineBadge}>
            <span className={styles.statusDot} aria-hidden="true"/>{show?.state==="live"?"LIVE":"Standby"}
          </span>
          {show?.state==="live"?<LiveClock key={show.show_id} start={show.start_at} end={show.end_at} serverNow={show.server_now}/>:null}
        </div>
        {show?<span className={styles.viewers}><LiveIcon name="viewers"/>{viewerCount}<span> watching</span></span>:null}
        {show?.state==="live"&&product&&!compact?(
          <section className={styles.onScreenProduct} aria-label="On-air offer">
            {product.image_url?<img src={product.image_url} alt="" className={styles.onScreenImage}/>:null}
            <div className={styles.onScreenDetails}>
              <p className={styles.onScreenStore}>{product.retailer_name||product.brand||"Featured find"}</p>
              <p className={styles.onScreenTitle} title={product.title}>{product.title}</p>
              {offer?<OfferPrices offer={offer}/>:<span className={styles.onScreenStore}>Check price at store</span>}
            </div>
            {product.affiliate_url?<a href={product.affiliate_url} target="_blank" rel="noopener sponsored" className={styles.onScreenShop}>Shop this find <LiveIcon name="arrow"/></a>:null}
          </section>
        ):null}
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
            {offer?<OfferPrices offer={offer}/>:null}
            {product.affiliate_url?<a href={product.affiliate_url} target="_blank" rel="noopener sponsored" className={styles.shopButton}>Shop this find <LiveIcon name="arrow"/></a>:null}
            </div>
            <p className={styles.shopNote}>Purchase on the store’s website. Final price and availability may change.</p>
          </>:<div className={styles.emptyProduct}><LiveIcon name="bag"/><h3>Your next great find</h3><p>Featured product details will appear here when the show starts.</p></div>}
        </section>
      </aside>:null}
    </div>
  );
}

function formatOffer(product:Product) {
  if(!product.price_verified||product.price==null||!Number.isFinite(product.price)||product.price<=0
    ||!product.currency||!/^[A-Z]{3}$/.test(product.currency))return null;
  const money=new Intl.NumberFormat("en-US",{style:"currency",currency:product.currency});
  const price=money.format(product.price);
  const reference=product.reference_price;
  if(reference==null||!Number.isFinite(reference)||reference<=product.price||money.format(reference)===price)
    return {price,reference:null,savings:null};
  return {price,reference:money.format(reference),savings:money.format(reference-product.price)};
}

function OfferPrices({offer}:{offer:NonNullable<ReturnType<typeof formatOffer>>}) {
  return <div className={styles.offerPrices}>
    <strong className={styles.price} aria-label={"Current price "+offer.price}>{offer.price}</strong>
    {offer.reference?<span className={styles.referencePrice}>Seller list <s>{offer.reference}</s></span>:null}
    {offer.savings?<span className={styles.offerSavings}>Save {offer.savings}</span>:null}
  </div>;
}

function LiveClock({start,end,serverNow}:{start:string;end:string;serverNow?:string}) {
  const startMs=Date.parse(start);
  const endMs=Date.parse(end);
  const initialServerMs=Date.parse(serverNow??"");
  const [clock,setClock]=useState(()=>clockAt(initialServerMs,startMs,endMs));

  useEffect(()=>{
    if(!Number.isFinite(startMs)||!Number.isFinite(endMs))return;
    const serverMs=Number.isFinite(initialServerMs)?initialServerMs:Date.now();
    const anchor=performance.now();
    const update=()=>{
      const next=clockAt(serverMs+performance.now()-anchor,startMs,endMs);
      setClock(previous=>previous.elapsed===next.elapsed&&previous.remaining===next.remaining?previous:next);
    };
    update();
    const interval=window.setInterval(update,250);
    return()=>window.clearInterval(interval);
  },[startMs,endMs,initialServerMs]);

  if(!Number.isFinite(startMs)||!Number.isFinite(endMs))return null;
  return <div className={styles.clockGroup}>
    <time className={styles.countdown} dateTime={"PT"+clock.remaining+"S"} aria-label={"Broadcast time remaining "+clockText(clock.remaining)}>
      <strong>{clockText(clock.remaining)}</strong><span>LEFT</span>
    </time>
    <time className={styles.liveClock} dateTime={"PT"+clock.elapsed+"S"} aria-label={"Elapsed broadcast time "+clockText(clock.elapsed)}>
      <strong>{clockText(clock.elapsed)}</strong><span>ELAPSED</span>
    </time>
  </div>;
}

function clockAt(now:number,start:number,end:number) {
  if(![now,start,end].every(Number.isFinite))return {elapsed:0,remaining:0};
  const current=Math.max(start,Math.min(end,now));
  return {elapsed:Math.floor((current-start)/1000),remaining:Math.ceil((end-current)/1000)};
}

function clockText(seconds:number) {
  return [Math.floor(seconds/60),seconds%60].map(unit=>String(unit).padStart(2,"0")).join(":");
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
