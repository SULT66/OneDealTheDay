"use client";

import {useCallback,useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent,type PointerEvent} from "react";
import {ODDLiveTvExperience} from "./ODDLiveTvExperience";
import styles from "./ODDLiveChannel.module.css";

type PlayerSize="medium"|"wide";
type Position={x:number;y:number};
const miniGutter=12;
const stageRatio=16/9;

function fittedWidth(viewportHeight:number,videoTop:number,frameWidth:number) {
  // Leave a small bottom margin and keep the controls usable in shallow windows.
  const availableHeight=Math.max(180,viewportHeight-videoTop-16);
  return Math.floor(availableHeight*stageRatio+frameWidth);
}

export function ODDLiveChannel({embedUrl,market,isMini,onMiniChange,onShowEnd,closeMini}:{
  embedUrl:string;market:string;isMini:boolean;onMiniChange:(mini:boolean)=>void;onShowEnd:()=>void;closeMini?:()=>void;
}) {
  const [size,setSize]=useState<PlayerSize>("medium");
  const [fullscreen,setFullscreen]=useState(false);
  const [position,setPosition]=useState<Position|null>(null);
  const [fitWidth,setFitWidth]=useState<number>();
  const stageRef=useRef<HTMLElement|null>(null);
  const drag=useRef<{id:number;offsetX:number;offsetY:number}|null>(null);

  useEffect(()=>{
    const changed=()=>setFullscreen(document.fullscreenElement===stageRef.current);
    document.addEventListener("fullscreenchange",changed);
    return()=>document.removeEventListener("fullscreenchange",changed);
  },[]);

  const clampPosition=useCallback(({x,y}:Position):Position=>{
    const bounds=stageRef.current?.getBoundingClientRect();
    if(!bounds)return {x,y};
    return {
      x:Math.max(miniGutter,Math.min(x,window.innerWidth-bounds.width-miniGutter)),
      y:Math.max(miniGutter,Math.min(y,window.innerHeight-bounds.height-miniGutter)),
    };
  },[]);

  const mini=isMini&&!fullscreen;
  const fitToViewport=!mini&&!fullscreen&&size==="medium";

  useLayoutEffect(()=>{
    if(!fitToViewport)return;
    const channel=stageRef.current;
    const videoStage=channel?.querySelector(`.${styles.stage}`);
    if(!channel||!videoStage)return;
    const viewport=window.visualViewport;
    const measure=()=>{
      const stageBounds=videoStage.getBoundingClientRect();
      const pageHeight=document.documentElement.clientHeight;
      const viewportHeight=Math.min(pageHeight,viewport?.height??pageHeight);
      const videoTop=stageBounds.top+window.scrollY;
      const frameWidth=channel.getBoundingClientRect().width-stageBounds.width;
      setFitWidth(fittedWidth(viewportHeight,videoTop,frameWidth));
    };
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(document.body);
    observer.observe(videoStage);
    window.addEventListener("resize",measure);
    viewport?.addEventListener("resize",measure);
    return()=>{
      observer.disconnect();
      window.removeEventListener("resize",measure);
      viewport?.removeEventListener("resize",measure);
    };
  },[fitToViewport]);

  useEffect(()=>{
    if(!mini)return;
    const reposition=()=>setPosition(value=>value?clampPosition(value):null);
    window.addEventListener("resize",reposition);
    window.visualViewport?.addEventListener("resize",reposition);
    return()=>{
      window.removeEventListener("resize",reposition);
      window.visualViewport?.removeEventListener("resize",reposition);
    };
  },[mini,clampPosition]);

  if(!embedUrl)return null;
  let playerUrl:string;
  try{
    const parsed=new URL(embedUrl);
    if(parsed.protocol!=="https:"||parsed.username||parsed.password)return null;
    playerUrl=parsed.toString();
  }catch{return null;}

  async function toggleFullscreen(){
    try{
      if(document.fullscreenElement===stageRef.current)await document.exitFullscreen();
      else await stageRef.current?.requestFullscreen();
    }catch{}
  }

  function toggleMini(){
    if(!isMini){
      if(document.fullscreenElement===stageRef.current)void document.exitFullscreen().catch(()=>{});
      setPosition(null);
    }
    onMiniChange(!isMini);
  }

  function startDrag(event:PointerEvent<HTMLButtonElement>){
    if(!event.isPrimary||event.button!==0)return;
    const bounds=stageRef.current?.getBoundingClientRect();
    if(!bounds)return;
    drag.current={id:event.pointerId,offsetX:event.clientX-bounds.left,offsetY:event.clientY-bounds.top};
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event:PointerEvent<HTMLButtonElement>){
    const active=drag.current;
    if(!active||active.id!==event.pointerId)return;
    setPosition(clampPosition({x:event.clientX-active.offsetX,y:event.clientY-active.offsetY}));
  }

  function moveByKey(event:KeyboardEvent<HTMLButtonElement>){
    const delta:Record<string,Position>={ArrowLeft:{x:-24,y:0},ArrowRight:{x:24,y:0},ArrowUp:{x:0,y:-24},ArrowDown:{x:0,y:24}};
    const step=delta[event.key];
    const bounds=stageRef.current?.getBoundingClientRect();
    if(!step||!bounds)return;
    event.preventDefault();
    setPosition(clampPosition({x:bounds.left+step.x,y:bounds.top+step.y}));
  }

  return (
    <section
      ref={stageRef}
      aria-label="ODD Live TV"
      className={[styles.channel,mini?styles.mini:"",fullscreen?styles.fullscreen:"",size==="wide"?styles.expanded:""].join(" ")}
      style={mini&&position?{left:position.x,top:position.y,right:"auto",bottom:"auto"}:
        fitToViewport&&fitWidth?{maxWidth:Math.min(1320,fitWidth)}:undefined}
    >
      <div className={styles.shell}>
        {mini?<header className={styles.miniHeader}>
          <button type="button" className={styles.dragHandle} aria-label="Move mini player with arrow keys" title="Drag to move"
            onPointerDown={startDrag} onPointerMove={moveDrag} onLostPointerCapture={()=>{drag.current=null;}} onKeyDown={moveByKey}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3m12-6 3 3-3 3"/>
            </svg>
            <span>Live Drop</span>
          </button>
          <button type="button" className={styles.restoreMini} onClick={toggleMini} title="Restore player" aria-label="Restore live player">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="M7 17 17 7M7 7h10v10"/>
            </svg>
          </button>
          {closeMini?<button type="button" className={styles.closeMini} onClick={closeMini} title="Close mini player" aria-label="Close mini player">×</button>:null}
        </header>:!fullscreen?<header className={styles.header}>
          <div className={styles.heading}>
            <span className={styles.brandMark} aria-hidden="true">ODD<span>▶</span></span>
            <div>
              <p className={styles.eyebrow}>ONEDAILYDROP</p>
              <h2>Live Drop</h2>
            </div>
          </div>
        </header>:null}
        <ODDLiveTvExperience
          market={market}
          embedUrl={playerUrl}
          compact={mini}
          onFullscreen={()=>void toggleFullscreen()}
          onSizeToggle={()=>setSize(current=>current==="wide"?"medium":"wide")}
          onCompactToggle={toggleMini}
          expanded={size==="wide"}
          fullscreen={fullscreen}
          onShowEnd={onShowEnd}
        />
      </div>
    </section>
  );
}
