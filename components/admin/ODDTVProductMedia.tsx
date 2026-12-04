"use client";

import {useEffect,useState,type FormEvent} from "react";
import type {ProductMedia} from "../live/ODDLiveProductMedia";

export function ODDTVProductMedia({productId,adminKey}:{productId:number;adminKey:string}) {
  const [photos,setPhotos]=useState("");
  const [video,setVideo]=useState("");
  const [start,setStart]=useState("30");
  const [loaded,setLoaded]=useState(false);
  const [saving,setSaving]=useState(false);
  const [message,setMessage]=useState("");
  const endpoint=`/api/admin/odd-tv/products/${productId}/media`;

  useEffect(()=>{
    const controller=new AbortController();
    fetch(endpoint,{headers:{"X-Admin-Key":adminKey},cache:"no-store",signal:controller.signal})
      .then(async response=>{
        if(!response.ok)throw new Error("Could not load Live Drop media.");
        return response.json() as Promise<ProductMedia>;
      }).then(data=>{
        setPhotos(data.images.join("\n"));
        setVideo(data.video_url??"");
        setStart(String(data.video_start_seconds));
        setLoaded(true);
        setMessage("");
      }).catch((error:Error)=>{if(error.name!=="AbortError")setMessage(error.message);});
    return()=>controller.abort();
  },[adminKey,endpoint]);

  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    try {
      const response=await fetch(endpoint,{method:"PUT",headers:{"X-Admin-Key":adminKey,"Content-Type":"application/json"},
        body:JSON.stringify({images:photos.split(/\r?\n/).map(line=>line.trim()).filter(Boolean),video_url:video.trim()||null,
          video_start_seconds:Number(start)})});
      const data=await response.json().catch(()=>null);
      if(!response.ok)throw new Error(data?.error??"Could not save Live Drop media.");
      setMessage("Live Drop media saved.");
    } catch(error) {
      setMessage(error instanceof Error?error.message:"Could not save Live Drop media.");
    } finally {setSaving(false);}
  }

  return <details className="mt-3 rounded-xl border border-border p-3">
    <summary className="cursor-pointer text-sm font-semibold">Live Drop photos and video</summary>
    {loaded?<form onSubmit={save} className="mt-3 grid gap-3">
      <label className="grid gap-1 text-sm font-semibold">Additional photos
        <textarea className="rounded-lg border border-border bg-surface p-2 text-sm font-normal" rows={3} value={photos}
          onChange={event=>setPhotos(event.target.value)} placeholder="Up to six HTTPS image links, one per line"/>
      </label>
      <label className="grid gap-1 text-sm font-semibold">Product video
        <input className="rounded-lg border border-border bg-surface p-2 text-sm font-normal" type="url" value={video}
          onChange={event=>setVideo(event.target.value)} placeholder="Direct HTTPS link to an MP4 or WebM"/>
      </label>
      <label className="grid gap-1 text-sm font-semibold">Show video after (seconds)
        <input className="w-32 rounded-lg border border-border bg-surface p-2 text-sm font-normal" type="number"
          min={0} max={1799} step={1} required value={start} onChange={event=>setStart(event.target.value)}/>
      </label>
      <button className="justify-self-start rounded-full bg-lime px-4 py-2 text-sm font-bold text-ink disabled:opacity-50"
        type="submit" disabled={saving}>{saving?"Saving…":"Save media"}</button>
    </form>:null}
    {message?<p role="status" className="mt-2 text-sm text-fg-muted">{message}</p>:null}
  </details>;
}
