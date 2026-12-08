"use client";

import {useCallback,useEffect,useRef,useState,type ReactNode} from "react";
import styles from "./ODDLiveChannel.module.css";
import {ODDLiveVideo} from "./ODDLiveVideo";
import {httpsLink,LiveInterlude,ProductGallery,ProductInset,ProductLineup,StageTicker,type LiveLineup,type ProductMedia} from "./ODDLiveProductMedia";
import {analyticsSessionId,recordLiveTvEvent} from "@/lib/analyticsSession";

type Product = {
  id:number;title:string;brand:string|null;retailer_name:string|null;
  description:string|null;price:number|null;reference_price?:number|null;currency:string|null;
  image_url:string|null;affiliate_url:string|null;price_verified:boolean;
  last_checked_offer?:{price:number;checked_at:string}|null;
};
type Show = {
  show_id:number;state:string;product_index:number;product_count:number;
  start_at:string;end_at:string;server_now?:string;seconds_remaining:number;viewer_count:number;
  product:Product|null;
  rotation?:{product_index:number;product_count:number}|null;
  media?:ProductMedia|null;
};
type Props = {
  embedUrl:string;market:string;compact?:boolean;
  onFullscreen?:()=>void;onCompactToggle?:()=>void;fullscreen?:boolean;onShowEnd?:()=>void;
};

export function ODDLiveTvExperience({
  embedUrl,market,compact=false,onFullscreen,
  onCompactToggle,fullscreen=false,onShowEnd,
}:Props) {
  const [show,setShow]=useState<Show|null>(null);
  const [loading,setLoading]=useState(true);
  const [standby,setStandby]=useState(false);
  const [reconnecting,setReconnecting]=useState(false);
  const [videoUnavailable,setVideoUnavailable]=useState(false);
  const [presentationId,setPresentationId]=useState<number|null>(null);
  const [upcomingStart,setUpcomingStart]=useState<string>();
  const [countdown,setCountdown]=useState<number|null>(null);
  const [viewerCount,setViewerCount]=useState(0);
  const [lineup,setLineup]=useState<LiveLineup|null>(null);
  const refreshing=useRef(false);
  const seenShow=useRef(false);
  const endCallback=useRef(onShowEnd);
  useEffect(()=>{endCallback.current=onShowEnd;},[onShowEnd]);
  const updateAvailability=useCallback((unavailable:boolean)=>{
    setVideoUnavailable(unavailable);
    if(unavailable)setPresentationId(null);
  },[]);

  const refresh=useCallback(async()=>{
    if(refreshing.current)return;
    refreshing.current=true;
    try {
      const current=await fetch("/api/odd-tv/live?market="+encodeURIComponent(market),{cache:"no-store"}).catch(()=>null);
      if(!current?.ok){setReconnecting(true);setLoading(false);return;}
      const data=(await current.json().catch(()=>null)) as {show?:Show|null;standby?:boolean;reconnecting?:boolean;lineup?:LiveLineup|null;upcoming_start_at?:string|null}|null;
      if(!data){setReconnecting(true);setLoading(false);return;}
      if(data.show?.state==="live"||data.standby)seenShow.current=true;
      if(data.show===null&&!data.standby&&!data.upcoming_start_at&&seenShow.current)endCallback.current?.();
      setShow(data.show||null);
      setUpcomingStart(data.upcoming_start_at??undefined);
      setStandby(Boolean(data.standby));
      setReconnecting(Boolean(data.reconnecting));
      setViewerCount(Number(data.show?.viewer_count)||0);
      setLineup(data.lineup??null);
      setLoading(false);
    } finally { refreshing.current=false; }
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
  const live=show?.state==="live";
  const onAir=live&&show.show_id===presentationId&&!reconnecting&&!videoUnavailable;
  const next=lineup?.products.find(item=>item.status==="next");
  const waiting=!compact&&!onAir&&(loading||live||standby||reconnecting||videoUnavailable||!!upcomingStart);
  const starting=waiting&&!reconnecting&&!videoUnavailable&&(!!upcomingStart||live);
  const preview=waiting?(product??next??lineup?.products.find(item=>item.status==="upcoming")):null;
  const previewPhoto=httpsLink(preview?.image_url);
  const photos=[...new Set([product?.image_url,...(show?.media?.images??[])].map(httpsLink).filter((url):url is string=>Boolean(url)))];
  const affiliate=httpsLink(product?.affiliate_url);
  const insetVideo=httpsLink(show?.media?.video_url);
  const trackShop=()=>{if(show)recordLiveTvEvent(market,"click",show.show_id);};
  const purchase=affiliate?<a href={affiliate} onClick={trackShop}
    onAuxClick={event=>{if(event.button===1)trackShop();}} target="_blank" rel="noopener sponsored"
    className={styles.onScreenShop}>Buy now <LiveIcon name="arrow"/></a>:null;

  const displayControls=compact?null:<>
    <button type="button" onClick={onFullscreen} aria-label={fullscreen?"Exit full screen":"Full screen"} title={fullscreen?"Exit full screen":"Full screen"}><LiveIcon name="fullscreen"/></button>
    <button type="button" onClick={onCompactToggle} aria-label="Mini player" title="Mini player"><LiveIcon name="minimize"/></button>
  </>;
  return (
    <div className={[styles.experience,compact?styles.compact:""].join(" ")}>
      <div className={`${styles.broadcastLayout}${waiting?` ${styles.waitingLayout}`:""}`}>
        <div className={styles.videoColumn}>
          <ODDLiveVideo market={market} showId={show?.show_id} showStart={show?.start_at??upcomingStart} embedUrl={embedUrl} reconnecting={reconnecting}
            onUnavailable={updateAvailability} onPresentationReady={setPresentationId} onCountdown={setCountdown}
            stageContent={!compact&&(waiting||onAir)?<LiveInterlude visible={waiting} starting={starting} countdown={countdown}/>:null}>{displayControls}</ODDLiveVideo>
        </div>
        <aside className={styles.onAir} aria-label="Live product information">
          <div className={styles.liveStatus}>
            <span role="status" className={onAir&&!reconnecting&&!videoUnavailable?styles.liveBadge:styles.offlineBadge}>
              <span className={styles.statusDot} aria-hidden="true"/>{loading?"Connecting…":reconnecting||videoUnavailable?"Reconnecting…":onAir?"LIVE":starting?"Chloe is coming up":standby?"Next product soon":"Standby"}
            </span>
            {onAir&&show.rotation?<span className={styles.productPosition}>
              <span className={styles.positionFull}>Product {show.rotation.product_index} of {show.rotation.product_count}</span>
              <span className={styles.positionShort} aria-hidden="true">{show.rotation.product_index}/{show.rotation.product_count}</span>
            </span>:null}
            {show?<span className={styles.viewers}><LiveIcon name="viewers"/>{viewerCount}<span> watching</span></span>:null}
          </div>
          {waiting?<section className={styles.waitingPreview} aria-label="Live lineup preview">
            {preview?<>
              <ProductGallery key={preview.id} photos={previewPhoto?[previewPhoto]:[]} title={preview.title}/>
              <div className={styles.waitingDetails}>
                <p className={styles.waitingLabel}>{product||next?"Up next":"In the lineup"}</p>
                <h3 title={preview.title}>{preview.title}</h3>
              </div>
            </>:<div className={styles.waitingSkeleton} aria-hidden="true">
              <span/><span/><span/>
            </div>}
          </section>:null}
          {onAir?<LiveClock key={show.show_id} start={show.start_at} end={show.end_at} serverNow={show.server_now}/>:null}
          {onAir&&product?<OfferPrices offer={offer}/>:null}
          {compact&&onAir&&product?<section className={styles.miniProduct} aria-label="Featured product">
            <ProductGallery key={product.id} photos={photos.slice(0,1)} title={product.title}/>
            <p title={product.title}>{product.title}</p>
            {purchase}
          </section>:null}
          {!compact&&onAir&&product?(
            <section className={styles.onScreenProduct} aria-label="Featured product">
              <ProductGallery key={`${product.id}:${photos.join("|")}`} photos={photos} title={product.title}/>
              <div className={styles.onScreenDetails}>
                <p className={styles.onScreenStore}>{product.retailer_name||product.brand||"Featured find"}</p>
                <p className={styles.onScreenTitle} title={product.title}>{product.title}</p>
              </div>
              {purchase}
            </section>
          ):null}
        </aside>
      </div>
      {!compact&&onAir&&product?<StageTicker title={product.title} next={next?.title}/>:null}
      {!compact&&onAir&&product&&insetVideo&&show.media?<ProductInset key={`${show.show_id}:${product.id}:${insetVideo}:${show.media.video_start_seconds}`}
        url={insetVideo} title={product.title} start={show.start_at} serverNow={show.server_now} cue={show.media.video_start_seconds}/>:null}
      {!compact&&lineup?<ProductLineup products={lineup.products} activePurchaseId={onAir&&affiliate?product?.id:undefined} onLiveClick={trackShop}/>:null}
    </div>
  );
}

function formatOffer(product:Product) {
  if(!product.currency||!/^[A-Z]{3}$/.test(product.currency))return null;
  const money=new Intl.NumberFormat("en-US",{style:"currency",currency:product.currency});
  const current=product.price_verified?product.price:null;
  const historical=product.last_checked_offer;
  if(current==null||!Number.isFinite(current)||current<=0){
    if(!historical||!Number.isFinite(historical.price)||historical.price<=0)return null;
    const checked=Date.parse(historical.checked_at);
    if(!Number.isFinite(checked))return null;
    const date=new Intl.DateTimeFormat("en-US",{month:"short",day:"numeric",timeZone:"UTC"}).format(checked);
    return {price:money.format(historical.price),label:"Last checked "+date,reference:null,savings:null};
  }
  const price=money.format(current);
  const reference=product.reference_price;
  if(reference==null||!Number.isFinite(reference)||reference<=current||money.format(reference)===price)
    return {price,label:"Current price",reference:null,savings:null};
  return {price,label:"Current price",reference:money.format(reference),savings:money.format(reference-current)};
}

function OfferPrices({offer}:{offer:ReturnType<typeof formatOffer>}) {
  return <div className={styles.offerPrices} aria-label="Product price">
    <span className={styles.priceLabel}>{offer?.label??"Price"}</span>
    {offer?<strong className={styles.price}>{offer.price}</strong>:<span className={styles.priceLabel}>Check at store</span>}
    {offer?.reference?<span className={styles.referencePrice}>Seller list <s>{offer.reference}</s></span>:null}
    {offer?.savings?<span className={styles.offerSavings}>Save {offer.savings}</span>:null}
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
    minimize:<><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M13 12h6v5h-6z"/></>,
    arrow:<path d="M4 12h16m-6-6 6 6-6 6"/>,
  };
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
