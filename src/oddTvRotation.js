"use strict";

const tv=require("./oddTvChannel");
const {ROTATION_WORDS_PER_MINUTE,SCRIPT_STYLE_VERSION}=require("./oddTvScript");
const {sourceSql,uniqueProductsInOrder}=require("./publicCatalog");

const DAILY_PRODUCTS=10;
const SEGMENT_MINUTES=10;
const PREPARATION_TIMEOUT=30*60*1000;
const RETRY_DELAY=15*60*1000;

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS odd_tv_rotation_control(
      id INTEGER PRIMARY KEY CHECK(id=1),
      market TEXT,
      enabled INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO odd_tv_rotation_control(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS odd_tv_rotation_entries(
      market TEXT NOT NULL,
      day TEXT NOT NULL,
      product_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      script TEXT,
      script_minutes INTEGER,
      script_words_per_minute INTEGER,
      script_style_version INTEGER,
      retry_after INTEGER NOT NULL DEFAULT 0,
      last_started_at INTEGER,
      PRIMARY KEY(market,day,product_id),
      UNIQUE(market,day,position)
    );
    CREATE TABLE IF NOT EXISTS odd_tv_rotation_airings(
      show_id INTEGER PRIMARY KEY REFERENCES odd_tv_shows(id),
      market TEXT NOT NULL,
      day TEXT NOT NULL,
      product_id INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_odd_tv_rotation_product_history
      ON odd_tv_rotation_entries(market,product_id,day DESC);
  `);
  const columns=new Set(db.pragma("table_info(odd_tv_rotation_entries)").map(column=>column.name));
  for(const name of ["script_minutes","script_words_per_minute","script_style_version"]){
    if(!columns.has(name))db.exec(`ALTER TABLE odd_tv_rotation_entries ADD COLUMN ${name} INTEGER`);
  }
}

function dayInMarket(now,timezone) {
  return new Intl.DateTimeFormat("sv-SE",{timeZone:timezone,year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
}
function control(db) {
  return db.prepare("SELECT market,enabled,revision,detail FROM odd_tv_rotation_control WHERE id=1").get();
}
function status(db,timezone,now=Date.now()) {
  const state=control(db);
  const day=dayInMarket(now,timezone);
  const counts=db.prepare(`
    SELECT COUNT(*) AS selected,
      COUNT(CASE WHEN script_minutes=? AND script_words_per_minute=? AND script_style_version=? THEN script END) AS scripted,
      COUNT(CASE WHEN last_started_at IS NOT NULL THEN 1 END) AS started,
      COUNT(CASE WHEN EXISTS (
        SELECT 1 FROM odd_tv_rotation_airings a JOIN odd_tv_product_presentations p ON p.show_id=a.show_id
        WHERE a.market=r.market AND a.day=r.day AND a.product_id=r.product_id AND p.product_id=r.product_id
      ) THEN 1 END) AS aired
    FROM odd_tv_rotation_entries r WHERE market=? AND day=?
  `).get(SEGMENT_MINUTES,ROTATION_WORDS_PER_MINUTE,SCRIPT_STYLE_VERSION,state.market,day);
  return {enabled:Boolean(state.enabled),market:state.market,day,detail:state.detail,
    daily_products:DAILY_PRODUCTS,segment_minutes:SEGMENT_MINUTES,...counts};
}
function active(db,market) {
  const state=control(db);
  return Boolean(state.enabled&&(!market||state.market===market));
}
function playback(db,market,now=Date.now()) {
  const broadcast=tv.getBroadcastControl(db,now);
  const standby=broadcast.desired_state==="running"&&active(db,market);
  return {standby,reconnecting:standby&&broadcast.actual_state!=="running"};
}
function toggle(db,{enabled,market,now=Date.now()}) {
  db.transaction(()=>{
    const state=control(db);
    if(Boolean(state.enabled)===enabled&&(!enabled||state.market===market))return;
    if(enabled&&state.enabled)throw new Error("ROTATION_ALREADY_ENABLED");
    if(enabled&&db.prepare("SELECT 1 FROM odd_tv_shows WHERE status='live' AND (end_at IS NULL OR end_at>?) LIMIT 1")
      .get(new Date(now).toISOString()))throw new Error("ANOTHER_SHOW_ACTIVE");
    db.prepare("UPDATE odd_tv_rotation_control SET enabled=?,market=?,revision=revision+1,detail='' WHERE id=1")
      .run(enabled?1:0,enabled?market:state.market);
    if(!enabled){
      db.prepare(`UPDATE odd_tv_shows SET status='ended',end_at=?
        WHERE status='live' AND id IN (SELECT show_id FROM odd_tv_rotation_airings)`)
        .run(new Date(now).toISOString());
    }
    tv.setBroadcastDesired(db,enabled?"running":"stopped",now);
  }).immediate();
}

function eligibleSql() {
  return `p.status='published' AND p.current_price>0
    AND trim(COALESCE(p.image_url,''))<>''
    AND p.affiliate_url LIKE 'https://%'
    AND ${sourceSql("p")}`;
}
function seedDay(db,market,day) {
  if(db.prepare("SELECT 1 FROM odd_tv_rotation_entries WHERE market=? AND day=? LIMIT 1").get(market,day))return;
  const pool=db.prepare(`
    SELECT p.* FROM products p
    WHERE p.market=? AND ${eligibleSql()}
    ORDER BY (SELECT r.day FROM odd_tv_rotation_entries r
      WHERE r.market=p.market AND r.product_id=p.id AND r.day<?
      ORDER BY r.day DESC LIMIT 1),
    COALESCE(p.ranking_score,p.score,0) DESC,p.id DESC LIMIT 200
  `).all(market,day);
  const insert=db.prepare("INSERT INTO odd_tv_rotation_entries(market,day,product_id,position) VALUES(?,?,?,?)");
  const ranked=uniqueProductsInOrder(pool);
  const selected=[];
  const shops=new Set();
  for(const product of ranked){
    const shop=(product.retailer_name||product.source||"").trim().toLowerCase();
    if(shops.has(shop))continue;
    shops.add(shop);
    selected.push(product);
    if(selected.length===DAILY_PRODUCTS)break;
  }
  for(const product of ranked){
    if(selected.length>=DAILY_PRODUCTS)break;
    if(!selected.includes(product))selected.push(product);
  }
  selected.forEach((product,index)=>insert.run(market,day,product.id,index));
}
function retireFailedShow(db,now) {
  const iso=new Date(now).toISOString();
  const cutoff=new Date(now-PREPARATION_TIMEOUT).toISOString();
  const failed=db.prepare(`
    SELECT s.id,a.market,a.day,a.product_id FROM odd_tv_shows s
    JOIN odd_tv_rotation_airings a ON a.show_id=s.id WHERE s.status='live'
    AND (s.script_error IS NOT NULL OR (s.qna_start_at IS NULL AND s.created_at<=?))
  `).all(cutoff);
  for(const show of failed){
    db.prepare("UPDATE odd_tv_shows SET status='ended',end_at=? WHERE id=?").run(iso,show.id);
    db.prepare("UPDATE odd_tv_rotation_entries SET retry_after=? WHERE market=? AND day=? AND product_id=?")
      .run(now+RETRY_DELAY,show.market,show.day,show.product_id);
  }
}

function offerReadout(db,script,product) {
  let line="Use Shop this find to check the price and availability directly with the retailer.";
  let delivery="For delivery, enter your postal code on the seller’s page to see the cost and estimated arrival.";
  if(product.price_verified&&Number.isFinite(product.price)&&/^[A-Z]{3}$/.test(product.currency||"")){
    const money=new Intl.NumberFormat("en-US",{style:"currency",currency:product.currency});
    line=`The price at our latest check was ${money.format(product.price)}.`;
    if(Number.isFinite(product.reference_price)&&product.reference_price>product.price
      &&money.format(product.reference_price)!==money.format(product.price)){
      line+=` The seller listed ${money.format(product.reference_price)} as the regular price. That’s ${money.format(product.reference_price-product.price)} less at our last check.`;
    }
    const shipping=db.prepare("SELECT shipping_summary,shipping_cost FROM products WHERE id=?").get(product.id);
    const summary=String(shipping?.shipping_summary||"").trim();
    const quoted=summary.match(/^([A-Z]{3}) ([0-9]+(?:\.[0-9]{2})?) shipping(?: via .+)?$/);
    if(shipping?.shipping_cost===0&&/^Free shipping(?: via .+)?$/i.test(summary)){
      delivery="The listing showed a free shipping option at our last check. Enter your postal code to confirm availability and the estimated arrival.";
    }else if(quoted?.[1]===product.currency&&Number(quoted[2])===shipping.shipping_cost&&shipping.shipping_cost>0){
      delivery=`The listing showed shipping at ${money.format(shipping.shipping_cost)} at our last check. Enter your postal code to confirm the cost and estimated arrival.`;
    }else {
      const estimate=summary.match(/^Delivery in about ([1-9][0-9]?) days$/i);
      if(estimate)delivery=`The listing estimated delivery in about ${Number(estimate[1])} days when we checked. Confirm the cost and arrival for your postal code.`;
    }
  }
  const paragraphs=script.trim().split(/\n[ \t]*\n/);
  paragraphs.splice(Math.max(1,Math.floor(paragraphs.length/2)),0,delivery);
  paragraphs.splice(1,0,line);
  return paragraphs.join("\n\n");
}

function airingEntry(db,showId) {
  return db.prepare(`
    SELECT r.* FROM odd_tv_rotation_airings a JOIN odd_tv_rotation_entries r
      ON r.market=a.market AND r.day=a.day AND r.product_id=a.product_id
    WHERE a.show_id=?
  `).get(showId);
}

const countWords=text=>String(text||"").trim().split(/\s+/).filter(Boolean).length;

async function reviseSpeech(db,show,{words,measuredMs,narrationMs,generateScript,now=Date.now()}) {
  const entry=airingEntry(db,show.id);
  if(!entry||!show.script_text||show.qna_start_at||!active(db,show.market))return null;
  const {product}=tv.productById(db,show,entry.product_id,now);
  if(!product)return null;
  const readoutWords=Math.max(0,countWords(show.script_text)-countWords(entry.script));
  const targetWords=Math.max(800,Math.min(2400,Math.round(words*narrationMs/measuredMs-readoutWords)));
  const draft=await generateScript(product,SEGMENT_MINUTES,{includeOfferReadout:true,targetWords});
  return {draft,script_text:offerReadout(db,draft,product)};
}

function saveTimedSpeech(db,showId,{draft,script_text}) {
  const entry=airingEntry(db,showId);
  if(!entry)throw new Error("Show is not in the rotation.");
  db.prepare("UPDATE odd_tv_shows SET script_text=? WHERE id=?").run(script_text,showId);
  db.prepare(`UPDATE odd_tv_rotation_entries SET script=?,script_minutes=?,script_words_per_minute=?,script_style_version=?
    WHERE market=? AND day=? AND product_id=?`)
    .run(draft,SEGMENT_MINUTES,ROTATION_WORDS_PER_MINUTE,SCRIPT_STYLE_VERSION,entry.market,entry.day,entry.product_id);
}

function position(db,showId) {
  return db.prepare(`
    SELECT r.position+1 AS product_index,
      (SELECT COUNT(*) FROM odd_tv_rotation_entries WHERE market=a.market AND day=a.day) AS product_count
    FROM odd_tv_rotation_airings a JOIN odd_tv_rotation_entries r
      ON r.market=a.market AND r.day=a.day AND r.product_id=a.product_id
    WHERE a.show_id=?
  `).get(showId)||null;
}

function availableEntries(db,market,day,now) {
  return db.prepare(`
    SELECT r.* FROM odd_tv_rotation_entries r JOIN products p ON p.id=r.product_id AND p.market=r.market
    WHERE r.market=? AND r.day=? AND r.retry_after<=? AND ${eligibleSql()}
    ORDER BY (r.last_started_at IS NOT NULL), r.last_started_at, r.position
  `).all(market,day,now);
}

function scriptReady(entry) {
  return entry.script&&entry.script_minutes===SEGMENT_MINUTES&&entry.script_words_per_minute===ROTATION_WORDS_PER_MINUTE
    &&entry.script_style_version===SCRIPT_STYLE_VERSION;
}

function publicLineup(db, market, timezone, show, now = Date.now()) {
  if (!active(db, market)) return null;
  const activeId = show?.product?.id ?? null;
  const day = dayInMarket(now, timezone);
  const upcoming = availableEntries(db, market, day, now).filter(entry => entry.product_id !== activeId);
  const preparing = db.prepare(`SELECT a.product_id FROM odd_tv_rotation_airings a
    JOIN odd_tv_shows s ON s.id=a.show_id WHERE a.market=? AND s.status='live' AND s.end_at>?
    AND s.script_error IS NULL AND (s.qna_start_at IS NULL OR s.start_at>?) ORDER BY s.id DESC LIMIT 1`)
    .get(market, new Date(now).toISOString(), new Date(now).toISOString())?.product_id;
  const previous = db.prepare(`SELECT s.id,a.product_id FROM odd_tv_rotation_airings a
    JOIN odd_tv_shows s ON s.id=a.show_id WHERE a.market=? AND s.id<>?
    AND s.qna_start_at IS NOT NULL AND s.start_at<=? AND (s.status='ended' OR s.end_at<=?)
    ORDER BY s.start_at DESC,s.id DESC LIMIT 1`)
    .get(market, show?.show_id ?? 0, new Date(now).toISOString(), new Date(now).toISOString());
  const advertised = preparing ?? upcoming.find(scriptReady)?.product_id;
  const shop = db.prepare("SELECT id,title,image_url,affiliate_url FROM products WHERE id=? AND market=? AND status='published'");
  const items = new Map();
  function add(id, status) {
    if (id == null || items.has(id)) return;
    const product = shop.get(id, market);
    if (product) items.set(id, {...product, status});
  }
  if (previous?.product_id !== activeId && previous?.product_id !== advertised) add(previous?.product_id, "previous");
  add(activeId, "live");
  add(advertised, "next");
  for (const entry of upcoming) add(entry.product_id, "upcoming");
  return {last_show_id: previous?.id ?? null, products: [...items.values()]};
}

function nextSpeech(db,showId,now=Date.now()) {
  const airing=db.prepare(`
    SELECT a.market,a.day FROM odd_tv_rotation_airings a JOIN odd_tv_shows s ON s.id=a.show_id
    WHERE a.show_id=? AND s.status='live' AND s.end_at>?
  `).get(showId,new Date(now).toISOString());
  if(!airing||!active(db,airing.market))return null;
  const entry=availableEntries(db,airing.market,airing.day,now).find(scriptReady);
  if(!entry)return null;
  const {product}=tv.productById(db,{market:airing.market,product_ids:JSON.stringify([entry.product_id])},entry.product_id,now);
  return {script_text:offerReadout(db,entry.script,product),presentation_target_ms:SEGMENT_MINUTES*60000};
}

function createRunner({db,generateScript,timezoneFor,clock=Date.now}) {
  let running=false;
  const claim=db.transaction((now)=>{
    const state=control(db);
    if(!state.enabled||!tv.getBroadcastControl(db,now).controller_online)return null;
    const day=dayInMarket(now,timezoneFor(state.market));
    seedDay(db,state.market,day);
    retireFailedShow(db,now);
    const available=availableEntries(db,state.market,day,now);
    const activeShow=db.prepare("SELECT 1 FROM odd_tv_shows WHERE status='live' AND (end_at IS NULL OR end_at>?) LIMIT 1")
      .get(new Date(now).toISOString());
    const ready=available.find(scriptReady);
    if(!activeShow&&ready){
      const {product}=tv.productById(db,{market:state.market,product_ids:JSON.stringify([ready.product_id])},ready.product_id,now);
      const id=tv.createShow(db,{market:state.market,productIds:[ready.product_id],presentationOnly:true,
        scriptText:offerReadout(db,ready.script,product),scriptTarget:SEGMENT_MINUTES,now});
      tv.startShow(db,id,{now,presentationOnly:true});
      db.prepare("INSERT INTO odd_tv_rotation_airings(show_id,market,day,product_id) VALUES(?,?,?,?)")
        .run(id,state.market,day,ready.product_id);
      db.prepare("UPDATE odd_tv_rotation_entries SET last_started_at=? WHERE market=? AND day=? AND product_id=?")
        .run(now,state.market,day,ready.product_id);
      db.prepare("UPDATE odd_tv_rotation_control SET detail='' WHERE id=1").run();
    }
    const next=available.find(entry=>!scriptReady(entry));
    if(!next){
      if(!activeShow&&!ready){
        const detail="Waiting for eligible products or a retry.";
        db.prepare("UPDATE odd_tv_rotation_control SET detail=? WHERE id=1 AND detail<>?").run(detail,detail);
      }
      return null;
    }
    db.prepare("UPDATE odd_tv_rotation_entries SET retry_after=? WHERE market=? AND day=? AND product_id=?")
      .run(now+RETRY_DELAY,state.market,day,next.product_id);
    const {product}=tv.productById(db,{market:state.market,product_ids:JSON.stringify([next.product_id])},next.product_id,now);
    return {next,product,revision:state.revision};
  });
  return async function tick() {
    if(running)return;
    running=true;
    try{
      const job=claim.immediate(clock());
      if(!job)return;
      const {next,product,revision}=job;
      try{
        const script=await generateScript(product,SEGMENT_MINUTES,{includeOfferReadout:true});
        // Keep a valid draft even if the operator stopped while it was generating.
        db.prepare(`UPDATE odd_tv_rotation_entries SET script=?,script_minutes=?,script_words_per_minute=?,script_style_version=?,retry_after=0
          WHERE market=? AND day=? AND product_id=?
            AND (script IS NULL OR script_minutes IS NOT ? OR script_words_per_minute IS NOT ? OR script_style_version IS NOT ?)`)
          .run(script,SEGMENT_MINUTES,ROTATION_WORDS_PER_MINUTE,SCRIPT_STYLE_VERSION,next.market,next.day,next.product_id,
            SEGMENT_MINUTES,ROTATION_WORDS_PER_MINUTE,SCRIPT_STYLE_VERSION);
        db.prepare("UPDATE odd_tv_rotation_control SET detail='' WHERE id=1 AND revision=?").run(revision);
      }catch(error){
        db.prepare("UPDATE odd_tv_rotation_control SET detail=? WHERE id=1 AND revision=?")
          .run("Script generation failed for one item. The rotation will retry.",revision);
        console.warn("[odd-tv] rotation script generation failed",error.name);
      }
    }finally{running=false;}
  };
}

module.exports={init,status,control,active,toggle,createRunner,dayInMarket,position,nextSpeech,playback,publicLineup,reviseSpeech,saveTimedSpeech};
