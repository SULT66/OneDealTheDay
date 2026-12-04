"use client";

import {useEffect,useState} from "react";
import {MIN_SHOW_MINUTES,MAX_SHOW_MINUTES} from "@/src/oddTvAdaptiveSchedule";
import {ODDTVProductMedia} from "./ODDTVProductMedia";

type BroadcastStatus={
  desired_state:"running"|"stopped";
  actual_state:"offline"|"starting"|"running"|"stopped"|"error";
  controller_online:boolean;
  last_seen:string|null;
  detail:string;
  recovery?:{relay_online:boolean;phase:"idle"|"queued"|"claimed"|"starting"|"failed"|"timed_out"};
  rotation?:{enabled:boolean;market:string|null;day:string;selected:number;scripted:number;started:number;aired?:number;daily_products:number;segment_minutes:number;detail:string};
  show?:{id:number;start_at:string;end_at:string|null;scheduled_at?:string|null;script?:string|null;products?:{id:number;title:string|null}[];error?:string|null;measured_seconds?:number|null;presentation_seconds?:number|null;rotation?:{product_index:number;product_count:number}|null;phase:"rendering"|"ready"|"starting"|"scheduled"|"live"|"error"}|null;
};

type CatalogProduct={
  id:number;
  title:string;
  brand?:string|null;
  retailer_name?:string|null;
  current_price?:number|null;
  price?:number|null;
  currency?:string|null;
  image_url?:string|null;
};

export function ODDTVConsole({adminKey}:{adminKey:string}) {
  const [market,setMarket]=useState("us");
  const [products,setProducts]=useState<CatalogProduct[]>([]);
  const [matches,setMatches]=useState<CatalogProduct[]>([]);
  const [productSearchBusy,setProductSearchBusy]=useState(false);
  const [productSearchError,setProductSearchError]=useState("");
  const [query,setQuery]=useState("");
  const [selected,setSelected]=useState<number[]>([]);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [showId,setShowId]=useState<number|null>(null);
  const [retryShowId,setRetryShowId]=useState<number|null>(null);
  const [broadcast,setBroadcast]=useState<BroadcastStatus|null>(null);
  const [controlBusy,setControlBusy]=useState(false);
  const [connectionBusy,setConnectionBusy]=useState(false);
  const [connectionError,setConnectionError]=useState("");
  const [script,setScript]=useState("");
  const [scheduledAt,setScheduledAt]=useState("");
  const [readyStartAt,setReadyStartAt]=useState("");
  const [duration,setDuration]=useState("10");
  const [generating,setGenerating]=useState(false);
  const productLimit=1;
  const totalMinutes=Number(duration);
  const validDuration=Number.isInteger(totalMinutes)&&totalMinutes>=MIN_SHOW_MINUTES&&totalMinutes<=MAX_SHOW_MINUTES;
  const targetWords=totalMinutes*150;
  const scriptWords=script.trim()?script.trim().split(/\s+/).length:0;

  useEffect(()=>{
    try{
      const pending=Number(window.sessionStorage.getItem("odd-live-pending-show"));
      if(Number.isSafeInteger(pending)&&pending>0){
        setShowId(pending);setRetryShowId(pending);setNotice("DIANA_CONTROLLER_OFFLINE");
      }
    }catch{}
  },[]);
  useEffect(()=>{
    if(!adminKey)return;
    let active=true;
    const controller=new AbortController();
    fetch("/api/admin/odd-tv/show/pending",{
      headers:{"X-Admin-Key":adminKey},cache:"no-store",signal:controller.signal,
    })
      .then(async response=>{
        if(!response.ok)throw new Error("Could not check for a saved show.");
        return response.json();
      })
      .then((data:{show_id?:number|null})=>{
        const pending=Number(data?.show_id);
        if(active&&Number.isSafeInteger(pending)&&pending>0){
          setShowId(pending);setRetryShowId(pending);setNotice("DIANA_CONTROLLER_OFFLINE");
          try{window.sessionStorage.setItem("odd-live-pending-show",String(pending));}catch{}
        }
      })
      .catch(error=>{if(active&&error?.name!=="AbortError")setNotice(error instanceof Error?error.message:"Could not check for a saved show.");});
    return()=>{active=false;controller.abort();};
  },[adminKey]);

  useEffect(()=>{
    let active=true;
    const term=query.trim();
    setMatches([]);
    setProductSearchError("");
    if(!adminKey||term.length<2){setProductSearchBusy(false);return()=>{active=false;};}
    setProductSearchBusy(true);
    const controller=new AbortController();
    const timer=window.setTimeout(()=>{
      fetch("/api/admin/odd-tv/products?market="+encodeURIComponent(market)+"&q="+encodeURIComponent(term),{
        headers:{"X-Admin-Key":adminKey},cache:"no-store",signal:controller.signal,
      })
        .then(async response=>{
          if(response.status===401)throw new Error("The admin key was not accepted. Check the key above.");
          if(!response.ok)throw new Error("Could not search published products.");
          return response.json();
        })
        .then((data:unknown)=>{
          if(!Array.isArray(data))throw new Error("The catalogue did not return search results. Try again.");
          const found=data.filter((item):item is CatalogProduct=>
            typeof item==="object"&&item!==null&&"id" in item&&"title" in item&&
            Number.isSafeInteger(item.id)&&Number(item.id)>0&&typeof item.title==="string"
          );
          if(active){
            setMatches(found);
            setProducts(current=>{
              const byId=new Map(current.map(product=>[product.id,product]));
              for(const product of found)byId.set(product.id,product);
              return [...byId.values()];
            });
          }
        })
        .catch(error=>{if(active&&error?.name!=="AbortError")setProductSearchError(error instanceof Error?error.message:"Could not load products.");})
        .finally(()=>{if(active)setProductSearchBusy(false);});
    },250);
    return()=>{active=false;window.clearTimeout(timer);controller.abort();};
  },[adminKey,market,query]);

  async function refreshBroadcast() {
    if(!adminKey)return;
    try{
      const response=await fetch("/api/admin/odd-tv/broadcast/status",{
        headers:{"X-Admin-Key":adminKey},cache:"no-store",
      });
      if(!response.ok)throw new Error("Broadcast control unavailable.");
      setBroadcast(await response.json() as BroadcastStatus);
    }catch{
      setBroadcast(null);
    }
  }

  useEffect(()=>{
    if(!adminKey){setBroadcast(null);return;}
    void refreshBroadcast();
    const timer=window.setInterval(()=>void refreshBroadcast(),5000);
    return()=>window.clearInterval(timer);
  },[adminKey]);

  async function connectDiana(){
    setConnectionBusy(true);setConnectionError("");
    try{
      const response=await fetch("/api/admin/odd-tv/broadcast/connect",{
        method:"POST",headers:{"X-Admin-Key":adminKey},
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||"Diana connection failed.");
      await refreshBroadcast();
    }catch(error){
      setConnectionError(error instanceof Error?error.message:"Diana connection failed.");
    }finally{setConnectionBusy(false);}
  }

  async function setBroadcastState(desired_state:"running"|"stopped") {
    if(!adminKey){setNotice("Enter the admin key above first.");return;}
    setControlBusy(true);setNotice("");
    try{
      const response=await fetch("/api/admin/odd-tv/broadcast/control",{
        method:"POST",
        headers:{"Content-Type":"application/json","X-Admin-Key":adminKey},
        body:JSON.stringify({desired_state}),
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||"Could not change broadcast state.");
      await refreshBroadcast();
      setNotice(desired_state==="running"
        ?(result.controller_online?"Start requested. Diana’s control service will launch the stream.":"Start queued. Use Connect Diana to bring the controller online.")
        :"Stop requested. Diana’s control service will stop the stream and end the show.");
    }catch(error){
      setNotice(error instanceof Error?error.message:"Could not change broadcast state.");
    }finally{setControlBusy(false);}
  }

  async function generateScript() {
    if(!adminKey||selected.length!==1||!validDuration)return;
    setGenerating(true);setNotice("");
    try{
      const response=await fetch("/api/admin/odd-tv/script",{
        method:"POST",headers:{"Content-Type":"application/json","X-Admin-Key":adminKey},
        body:JSON.stringify({market,product_id:selected[0],duration_minutes:totalMinutes}),
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok||typeof result.script!=="string")throw new Error(result.error||"Could not generate the script.");
      setScript(result.script);
    }catch(error){setNotice(error instanceof Error?error.message:"Could not generate the script.");}
    finally{setGenerating(false);}
  }

  async function setRotation(enabled:boolean) {
    if(!adminKey)return;
    setControlBusy(true);setNotice("");
    try{
      const response=await fetch("/api/admin/odd-tv/rotation",{
        method:"POST",
        headers:{"Content-Type":"application/json","X-Admin-Key":adminKey},
        body:JSON.stringify({enabled,market}),
      });
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||"Could not change automatic rotation.");
      setNotice(enabled?"Automatic rotation enabled.":"Automatic rotation stopped.");
      await refreshBroadcast();
    }catch(error){setNotice(error instanceof Error?error.message:"Could not change automatic rotation.");}
    finally{setControlBusy(false);}
  }

  async function launch(rehearsal=false) {
    if(!adminKey){setNotice("Enter the admin key above first.");return;}
    if(!rehearsal&&!broadcast){setNotice("Waiting for Diana’s controller status.");return;}
    if(!rehearsal&&!broadcast?.controller_online){setNotice("Diana controller is offline. Start the stream and finish its one-time setup first.");return;}
    if(selected.length!==productLimit){setNotice("Choose a featured product.");return;}
    const scheduled=scheduledAt?new Date(scheduledAt):null;
    if(scheduled&&(!Number.isFinite(scheduled.getTime())||scheduled.getTime()<=Date.now())){
      setNotice("Choose a future start time or leave it blank.");return;
    }
    setBusy(true);setNotice("");setShowId(null);setRetryShowId(null);
    let createdShowId:number|null=null;
    try{
      const headers={"Content-Type":"application/json","X-Admin-Key":adminKey};
      const create=await fetch("/api/admin/odd-tv/show",{
        method:"POST",headers,
        body:JSON.stringify({market,product_ids:selected,script,scheduled_at:scheduled?.toISOString()??null,duration_minutes:totalMinutes,manual_start:!scheduled&&!rehearsal,rehearsal_only:rehearsal}),
      });
      const draft=await create.json().catch(()=>({}));
      if(!create.ok)throw new Error(draft.error||"Could not create the ODD Live show.");
      createdShowId=Number(draft.show_id);
      setShowId(createdShowId);
      if(rehearsal){
        setNotice("Private rehearsal saved. Use this show ID on Diana.");
        return;
      }
      const start=await fetch("/api/admin/odd-tv/show/"+encodeURIComponent(String(draft.show_id))+"/start",{
        method:"POST",headers,
      });
      const result=await start.json().catch(()=>({}));
      if(!start.ok)throw new Error(result.error||"Show was created but could not be started.");
      setRetryShowId(null);
      try{window.sessionStorage.removeItem("odd-live-pending-show");}catch{}
      setNotice("Show submitted. Check the status above for its progress.");
      await refreshBroadcast();
    }catch(error){
      if(createdShowId!==null&&error instanceof Error&&error.message==="DIANA_CONTROLLER_OFFLINE"){
        setRetryShowId(createdShowId);
        try{window.sessionStorage.setItem("odd-live-pending-show",String(createdShowId));}catch{}
      }
      setNotice(error instanceof Error?error.message:"Could not start the show.");
    }finally{setBusy(false);}
  }

  async function retryStart(show:number) {
    if(!adminKey){setNotice("Enter the admin key above first.");return;}
    setBusy(true);setNotice("");
    try{
      const headers={"Content-Type":"application/json","X-Admin-Key":adminKey};
      const statusResponse=await fetch("/api/admin/odd-tv/broadcast/status",{headers,cache:"no-store"});
      const status=await statusResponse.json().catch(()=>({}));
      if(!statusResponse.ok)throw new Error(status.error||"Could not refresh controller status.");
      setBroadcast(status as BroadcastStatus);
      if(!status.controller_online){
        setNotice("Diana controller is offline. Show "+show+" is saved; start the controller, then retry this show.");
        return;
      }
      const response=await fetch("/api/admin/odd-tv/show/"+encodeURIComponent(String(show))+"/start",{
        method:"POST",headers,
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||"Could not start the saved show.");
      setRetryShowId(null);
      try{window.sessionStorage.removeItem("odd-live-pending-show");}catch{}
      setNotice("Diana is preparing the presentation.");
      await refreshBroadcast();
    }catch(error){
      setNotice(error instanceof Error?error.message:"Could not start the saved show.");
    }finally{setBusy(false);}
  }

  async function releaseShow(show:number,when:string|null) {
    const scheduled=when===null?null:new Date(when);
    if(scheduled&&(!Number.isFinite(scheduled.getTime())||scheduled.getTime()<=Date.now())){
      setNotice("Choose a future start time.");return;
    }
    setControlBusy(true);setNotice("");
    try{
      const response=await fetch("/api/admin/odd-tv/show/"+encodeURIComponent(String(show))+"/release",{
        method:"POST",
        headers:{"Content-Type":"application/json","X-Admin-Key":adminKey},
        body:JSON.stringify({scheduled_at:scheduled?.toISOString()??null}),
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||"Could not release the presentation.");
      setNotice("Diana is preparing playback.");
      setReadyStartAt("");
      await refreshBroadcast();
    }catch(error){setNotice(error instanceof Error?error.message:"Could not release the presentation.");}
    finally{setControlBusy(false);}
  }

  const connectionPending=["queued","claimed","starting"].includes(broadcast?.recovery?.phase??"");
  const selectedProducts=selected.map(id=>products.find(product=>product.id===id)).filter((product):product is CatalogProduct=>Boolean(product));
  function addProduct(id:number){setSelected(current=>current.includes(id)||current.length>=productLimit?current:[...current,id]);}
  function removeProduct(id:number){setSelected(current=>current.filter(value=>value!==id));setScript("");}

  return (
    <section className="mt-6 rounded-card border border-border bg-surface p-6 sm:p-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-fg">ODD Live TV</h2>
          <p role="status" className="mt-1 text-xs text-fg-muted">
            {broadcast?(broadcast.controller_online?"Controller online · stream "+broadcast.actual_state:"Controller offline · last state "+broadcast.actual_state):"Enter the admin key to check stream status."}
            {broadcast?.detail?" · "+broadcast.detail:""}
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" disabled={controlBusy||Boolean(broadcast?.controller_online&&broadcast.desired_state==="running"&&broadcast.actual_state!=="error")} onClick={()=>void setBroadcastState("running")} className="rounded-full border border-border px-4 py-2 text-sm font-semibold text-fg disabled:opacity-50">{controlBusy?"Sending…":broadcast&&!broadcast.controller_online?"Queue stream start":"Start stream"}</button>
          <button type="button" disabled={controlBusy||broadcast?.desired_state==="stopped"} onClick={()=>void setBroadcastState("stopped")} className="rounded-full border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 disabled:opacity-50">Stop stream</button>
        </div>
      </div>
      {broadcast&&!broadcast.controller_online?<section aria-label="Diana connection" className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface-2 p-4">
        <div>
          <h3 className="text-sm font-semibold">Diana controller is offline</h3>
          <p role="status" className="mt-1 text-xs text-fg-muted">
            {connectionError||(
              broadcast.recovery?.phase==="failed"?"Windows could not start the controller task. Try again.":
              broadcast.recovery?.phase==="timed_out"?"The controller did not check in. Try connecting again.":
              broadcast.recovery?.phase==="starting"?"Windows accepted the start. Waiting for the controller…":
              connectionPending?"Start requested. Waiting for Diana…":
              broadcast.recovery?.relay_online?"Start the controller remotely from this browser.":
              "Remote starter offline. It must be installed once on Diana, and Diana must be awake and signed in."
            )}
          </p>
          <details className="mt-1 text-xs text-fg-muted">
            <summary className="cursor-pointer">Options on Diana’s Windows PC</summary>
            <a className="underline" href="onedailydrop-diana://connect">Open the local connector</a>
            {" · "}<a className="underline" href="/downloads/Connect-Diana.vbs" download>Download the local connector</a>
            {" · "}<a className="underline" href="https://raw.githubusercontent.com/SULT66/OneDealTheDay/main/scripts/install-odd-live-button-control.ps1" target="_blank" rel="noreferrer">Original controller setup</a>
          </details>
        </div>
        <button type="button" disabled={connectionBusy||connectionPending||!broadcast.recovery?.relay_online}
          onClick={()=>void connectDiana()} className="rounded-full bg-lime px-4 py-2 text-sm font-bold text-ink disabled:opacity-50">
          {connectionBusy||connectionPending?"Connecting…":"Connect Diana"}
        </button>
      </section>:null}
      {broadcast?.rotation?<section aria-label="Automatic rotation" className="mt-4 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border p-4">
        <div>
          <h3 className="text-sm font-semibold">Automatic rotation</h3>
          <p className="mt-1 text-xs text-fg-muted">Up to {broadcast.rotation.daily_products} products per day. {broadcast.rotation.segment_minutes} minutes per product, repeated in a loop.</p>
          {broadcast.rotation.enabled?<p role="status" className="mt-1 text-xs text-fg-muted">
            {broadcast.rotation.market?.toUpperCase()} · {broadcast.rotation.day} · {broadcast.rotation.scripted}/{broadcast.rotation.selected} scripts written
            {Number.isFinite(broadcast.rotation.started)?` · ${broadcast.rotation.started}/${broadcast.rotation.selected} attempted`:""}
            {typeof broadcast.rotation.aired==="number"?` · ${broadcast.rotation.aired}/${broadcast.rotation.selected} playback confirmed`:""}
            {!broadcast.controller_online?" · Waiting for Diana":""}
            {broadcast.rotation.detail?" · "+broadcast.rotation.detail:""}
          </p>:null}
        </div>
        <button type="button" disabled={controlBusy||!adminKey||Boolean(broadcast.show&&!broadcast.rotation.enabled)}
          onClick={()=>void setRotation(!broadcast.rotation?.enabled)}
          className="rounded-full border border-border px-4 py-2 text-sm font-semibold disabled:opacity-50">
          {broadcast.rotation.enabled?"Stop automatic rotation":`Start automatic rotation · ${market.toUpperCase()}`}
        </button>
      </section>:null}
      {broadcast?.show?<section aria-label="Current show" className="mt-3 rounded-xl border border-border p-4">
        <h3 className="text-sm font-semibold">{broadcast.show.rotation?`Product ${broadcast.show.rotation.product_index} of ${broadcast.show.rotation.product_count} · `:""}Show #{broadcast.show.id}</h3>
        {broadcast.show.products?.length?<p className="mt-1 text-sm text-fg">{broadcast.show.products.map(product=>product.title||`Product #${product.id}`).join(" · ")}</p>:null}
        <p role="status" className="mt-1 text-sm font-semibold">
        {broadcast.show.phase==="error"?(broadcast.show.error==="script_length"
          ?`The recorded script does not fit the presentation time.${broadcast.show.measured_seconds && broadcast.show.presentation_seconds
            ?` Recorded: ${broadcast.show.measured_seconds}s. Target: ${broadcast.show.presentation_seconds}s.`:""} Stop the stream and adjust the script or duration.`
          :broadcast.show.error==="update_required"?"Update the Diana worker to prepare this show."
          :"Diana could not prepare the presentation. Stop the stream before retrying.")
          :broadcast.show.phase==="rendering"?"Preparing the presentation on Diana"
          :broadcast.show.phase==="ready"?"Ready to go live"
          :broadcast.show.phase==="starting"?"Preparing playback on Diana"
          :broadcast.show.phase==="scheduled"?`Scheduled for ${new Date(broadcast.show.start_at).toLocaleString()}`
          :"Presentation on air"}
        </p>
        {(broadcast.show.phase==="rendering"||broadcast.show.phase==="error")&&broadcast.show.scheduled_at?<p className="mt-1 text-xs text-fg-muted">
          Requested start {new Date(broadcast.show.scheduled_at).toLocaleString()}
        </p>:null}
        {broadcast.show.phase==="ready"?<div className="mt-3 flex flex-wrap items-end gap-3">
          <button type="button" disabled={controlBusy||!broadcast.controller_online} onClick={()=>void releaseShow(broadcast.show!.id,null)} className="rounded-full bg-lime px-4 py-2 text-sm font-bold text-ink disabled:opacity-50">Go live</button>
          <label className="block text-sm">Start time (local)
            <input type="datetime-local" value={readyStartAt} disabled={controlBusy} onChange={event=>setReadyStartAt(event.target.value)} className="mt-1 block rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"/>
          </label>
          <button type="button" disabled={controlBusy||!broadcast.controller_online||!readyStartAt} onClick={()=>void releaseShow(broadcast.show!.id,readyStartAt)} className="rounded-full border border-border px-4 py-2 text-sm font-semibold disabled:opacity-50">Schedule</button>
        </div>:null}
        {broadcast.show.script?<details className="mt-2 text-sm">
          <summary className="cursor-pointer font-semibold">Chloe’s saved script</summary>
          <p className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap">{broadcast.show.script}</p>
        </details>:null}
      </section>:null}
      {broadcast?.show?<h3 className="mt-5 text-sm font-semibold">Plan another show</h3>:null}
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="block"><span className="text-xs font-semibold uppercase tracking-[0.1em] text-fg-subtle">Market</span>
          <select disabled={busy||generating} value={market} onChange={event=>{setMarket(event.target.value);setSelected([]);setScript("");}} className="mt-1 block h-10 rounded-full border border-border bg-surface-2 px-4 text-sm text-fg">
            <option value="us">United States</option><option value="ca">Canada</option><option value="uk">United Kingdom</option><option value="de">Germany</option><option value="fr">France</option>
          </select>
        </label>
        <label className="min-w-56 flex-1"><span className="text-xs font-semibold uppercase tracking-[0.1em] text-fg-subtle">Search published products</span>
          <input value={query} disabled={!adminKey} onChange={event=>setQuery(event.target.value)} placeholder={adminKey?"Type a product or store name":"Enter the admin key to search"} className="mt-1 h-10 w-full rounded-full border border-border bg-surface-2 px-4 text-sm text-fg disabled:opacity-60"/>
        </label>
      </div>
      {!adminKey?<p className="mt-3 text-sm text-fg-muted"><button type="button" onClick={()=>document.getElementById("admin-access-key")?.focus()} className="font-semibold underline">Enter the admin key</button> to search published products.</p>:null}
      {adminKey&&query.trim()?<div className="mt-3 max-h-56 overflow-y-auto rounded-xl border border-border" aria-busy={productSearchBusy}>
        {matches.map(product=>{const index=selected.indexOf(product.id);return <div key={product.id} className="flex items-center gap-3 border-b border-border p-3 last:border-0">
          {product.image_url?<img src={product.image_url} alt="" className="h-11 w-11 rounded-lg bg-white object-contain" loading="lazy"/>:null}
          <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold">{product.title}</span><span className="text-xs text-fg-muted">{product.brand||product.retailer_name||"Published product"} · {product.currency||"USD"} {product.price??product.current_price??""}</span></span>
          {index>=0?<button type="button" disabled={busy||generating} onClick={()=>removeProduct(product.id)} className="rounded-full border border-border px-3 py-1.5 text-xs">Remove</button>:<button type="button" disabled={selected.length>=productLimit||busy||generating} onClick={()=>addProduct(product.id)} className="rounded-full bg-lime px-3 py-1.5 text-xs font-bold text-ink disabled:opacity-50">Add product {selected.length+1}</button>}
        </div>;})}
        {matches.length===0?<p role="status" className="p-4 text-sm text-fg-muted">{productSearchBusy?"Searching products…":productSearchError|| (query.trim().length<2?"Enter at least 2 characters to search.":"No published products match in this market.")}</p>:null}
      </div>:null}
      <div className="mt-4 rounded-xl border border-border bg-surface-2 p-4">
        <p className="text-xs font-bold uppercase tracking-wider text-fg-subtle">Featured product</p>
        {selectedProducts.map(product=><div key={product.id} className="mt-2 flex items-center gap-3">
          {product.image_url?<img src={product.image_url} alt="" className="h-12 w-12 rounded-lg bg-white object-contain"/>:null}
          <p className="min-w-0 flex-1 text-sm font-semibold">{product.title}</p>
          <button type="button" disabled={busy||generating} onClick={()=>removeProduct(product.id)} className="text-xs underline">Remove</button>
        </div>)}
        {adminKey&&selectedProducts[0]?<ODDTVProductMedia key={selectedProducts[0].id} productId={selectedProducts[0].id} adminKey={adminKey}/>:null}
        {!selectedProducts.length?<p className="mt-3 text-sm text-fg-muted">Search above and add a product here.</p>:null}
      </div>
      <div className="mt-4 space-y-3 rounded-xl border border-border p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block"><span className="text-sm font-semibold">Start time (optional)</span>
            <input type="datetime-local" value={scheduledAt} disabled={busy} onChange={event=>setScheduledAt(event.target.value)} className="mt-1 block rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"/>
          </label>
          <label className="block"><span className="text-sm font-semibold">Total show length (min)</span>
            <input type="number" min={MIN_SHOW_MINUTES} max={MAX_SHOW_MINUTES} step={1} value={duration} disabled={busy||generating} onChange={event=>setDuration(event.target.value)} className="mt-1 block w-32 rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"/>
          </label>
          {!validDuration?<span className="text-sm text-fg-muted">Choose {MIN_SHOW_MINUTES}–{MAX_SHOW_MINUTES} minutes.</span>:null}
        </div>
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="odd-tv-script" className="text-sm font-semibold">Chloe’s script</label>
          <button type="button" disabled={busy||generating||!validDuration||selected.length!==1} onClick={()=>void generateScript()} className="rounded-full border border-border px-4 py-2 text-sm font-semibold disabled:opacity-50">{generating?"Generating…":script?"Regenerate script":"Generate with AI"}</button>
        </div>
        <textarea id="odd-tv-script" rows={8} maxLength={24000} disabled={busy||generating} value={script} onChange={event=>setScript(event.target.value)} className="w-full rounded-lg border border-border bg-surface-2 p-3 text-sm" placeholder="Generate a draft or paste your own script."/>
        <p className="text-xs text-fg-muted">{scriptWords} words{validDuration?` · aim for about ${targetWords}`:""}</p>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" disabled={busy||generating||selected.length!==productLimit||!validDuration||script.trim().length<20||retryShowId!==null||Boolean(broadcast?.show)} onClick={()=>void launch()} className="rounded-full bg-lime px-5 py-2.5 text-sm font-bold text-ink disabled:opacity-50">{busy?"Preparing show…":retryShowId!==null?"Show "+retryShowId+" saved":scheduledAt?"Schedule show":"Prepare show"}</button>
        <button type="button" disabled={busy||generating||selected.length!==productLimit||!validDuration||script.trim().length<20||retryShowId!==null} onClick={()=>void launch(true)} className="rounded-full border border-border px-4 py-2.5 text-sm font-semibold disabled:opacity-50">Save private rehearsal</button>
        {retryShowId!==null?<button type="button" disabled={busy} onClick={()=>void retryStart(retryShowId)} className="rounded-full border border-border px-4 py-2.5 text-sm font-semibold text-fg disabled:opacity-50">Retry Show {retryShowId}</button>:null}
        <span className="text-sm text-fg-muted">{selected.length}/{productLimit} products selected</span>
      </div>
      {notice?<p role="status" className="mt-3 text-sm text-fg-muted">{notice}{showId?(" · Show "+showId):""}</p>:null}
    </section>
  );
}
