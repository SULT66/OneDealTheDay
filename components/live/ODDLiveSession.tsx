"use client";

import {createContext,useCallback,useContext,useEffect,useRef,useState,type ReactNode} from "react";
import {usePathname,useRouter} from "next/navigation";
import {ODDLiveChannel} from "./ODDLiveChannel";

type SetLiveSource=(url:string)=>void;
type MiniMode="scroll"|"manual"|null;
const LiveSourceContext=createContext<SetLiveSource>(()=>{});

export function useODDLiveSource() {
  return useContext(LiveSourceContext);
}

export function ODDLiveSession({market,children}:{market:string;children:ReactNode}) {
  const [source,setSource]=useState<string|null>(null);
  const [mini,setMini]=useState<MiniMode>(null);
  const slot=useRef<HTMLDivElement>(null);
  const [slotHeight,setSlotHeight]=useState(0);
  const router=useRouter();
  const livePath=`/${market}/live`;
  const onLivePage=usePathname().replace(/\/$/,"")===livePath;
  const restoreOnReturn=useRef(false);
  const registerSource=useCallback((url:string)=>setSource(url),[]);

  useEffect(()=>{
    if(onLivePage&&restoreOnReturn.current){
      restoreOnReturn.current=false;
      slot.current?.scrollIntoView({block:"start"});
      setMini(null);
    }
  },[onLivePage]);

  useEffect(()=>{
    if(!source||!onLivePage||mini==="manual")return;
    let frame=0;
    const update=()=>{
      frame=0;
      const bounds=slot.current?.getBoundingClientRect();
      if(!bounds?.height||document.fullscreenElement||restoreOnReturn.current)return;
      if(mini==="scroll"){
        if(bounds.top>=-Math.min(48,bounds.height*.08))setMini(null);
      }else if(bounds.top<=-Math.min(130,bounds.height*.22)){
        setSlotHeight(bounds.height);
        setMini("scroll");
      }
    };
    const onScroll=()=>{
      if(!frame)frame=requestAnimationFrame(update);
    };
    window.addEventListener("scroll",onScroll,{passive:true});
    if(mini==="scroll")onScroll();
    return ()=>{
      window.removeEventListener("scroll",onScroll);
      if(frame)cancelAnimationFrame(frame);
    };
  },[source,onLivePage,mini]);

  function setCompact(compact:boolean) {
    if(!onLivePage&&!compact){
      restoreOnReturn.current=true;
      router.push(livePath,{scroll:false});
      return;
    }
    if(compact){
      setSlotHeight(slot.current?.getBoundingClientRect().height??0);
      setMini("manual");
    }else{
      slot.current?.scrollIntoView({block:"start"});
      setMini(null);
    }
  }

  function clearSession() {
    restoreOnReturn.current=false;
    setMini(null);
    setSource(null);
  }

  return <LiveSourceContext.Provider value={registerSource}>
    <div ref={slot} style={{minHeight:onLivePage&&mini?slotHeight:undefined,scrollMarginTop:"112px"}}>
      {source&&(onLivePage||mini)?<ODDLiveChannel market={market} embedUrl={source}
        isMini={Boolean(mini)} onMiniChange={setCompact} onShowEnd={clearSession}
        closeMini={!onLivePage?clearSession:undefined}/>:null}
    </div>
    {children}
  </LiveSourceContext.Provider>;
}
