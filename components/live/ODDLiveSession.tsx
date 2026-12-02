"use client";

import {createContext,useCallback,useContext,useEffect,useRef,useState,type ReactNode} from "react";
import {usePathname,useRouter} from "next/navigation";
import {ODDLiveChannel} from "./ODDLiveChannel";

type SetLiveSource=(url:string)=>void;
const LiveSourceContext=createContext<SetLiveSource>(()=>{});

export function useODDLiveSource() {
  return useContext(LiveSourceContext);
}

export function ODDLiveSession({market,children}:{market:string;children:ReactNode}) {
  const [source,setSource]=useState<string|null>(null);
  const [mini,setMini]=useState(false);
  const slot=useRef<HTMLDivElement>(null);
  const router=useRouter();
  const livePath=`/${market}/live`;
  const onLivePage=usePathname().replace(/\/$/,"")===livePath;
  const restoreOnReturn=useRef(false);
  const registerSource=useCallback((url:string)=>setSource(url),[]);

  useEffect(()=>{
    if(onLivePage&&restoreOnReturn.current){
      restoreOnReturn.current=false;
      slot.current?.scrollIntoView({block:"start"});
      setMini(false);
    }
  },[onLivePage]);

  function setCompact(compact:boolean) {
    if(!onLivePage&&!compact){
      restoreOnReturn.current=true;
      router.push(livePath,{scroll:false});
      return;
    }
    if(!compact)slot.current?.scrollIntoView({block:"start"});
    setMini(compact);
  }

  function clearSession() {
    restoreOnReturn.current=false;
    setMini(false);
    setSource(null);
  }

  return <LiveSourceContext.Provider value={registerSource}>
    <div ref={slot} style={{scrollMarginTop:"112px"}}>
      {source&&(onLivePage||mini)?<ODDLiveChannel market={market} embedUrl={source}
        isMini={mini} onMiniChange={setCompact} onShowEnd={clearSession}
        closeMini={!onLivePage?clearSession:undefined}/>:null}
    </div>
    {children}
  </LiveSourceContext.Provider>;
}
