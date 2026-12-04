"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const Database=require("better-sqlite3");
const tv=require("../src/oddTvChannel");
const time=Date.parse("2026-11-10T20:00:00Z");
function setup(){
 const db=new Database(":memory:");
 db.exec("CREATE TABLE products(id INTEGER PRIMARY KEY,market TEXT,status TEXT,title TEXT,brand TEXT,retailer_name TEXT,description TEXT,current_price REAL,currency TEXT,checked_at TEXT,image_url TEXT,affiliate_url TEXT,availability TEXT,original_price REAL)");
 for(let i=1;i<=10;i++)db.prepare("INSERT INTO products VALUES(?, 'us', 'published', ?, 'Demo', 'Store', 'Listing description', 29.99, 'USD', ?, '', '', 'unknown', NULL)").run(i,"Product "+i,new Date(time).toISOString());
 tv.init(db);
 return db;
}
test("accepts a two-product pilot and rejects unpublished products",()=>{
 const db=setup();
 const id=tv.createShow(db,{productIds:[1,2],now:time});
 const show=db.prepare("SELECT * FROM odd_tv_shows WHERE id=?").get(id);
 tv.startShow(db,id,{now:time});
 assert.equal(tv.publicShow(db,"us",time+29*60000).product.id,1);
 assert.equal(tv.publicShow(db,"us",time+30*60000).product.id,2);
 assert.throws(()=>tv.createShow(db,{productIds:[1,99]}),/PRODUCT_NOT_PUBLISHED/);
 db.close();
});
test("60-minute pilot keeps each of two products on air for 30 minutes",()=>{
 const db=setup();
 const showId=tv.createShow(db,{productIds:[1,2],now:time});
 const started=tv.startShow(db,showId,{now:time});
 assert.equal(Date.parse(started.end_at)-time,60*60000);
 assert.equal(tv.publicShow(db,"us",time).product.id,1);
 assert.equal(tv.publicShow(db,"us",time+29*60000).product.id,1);
 assert.equal(tv.publicShow(db,"us",time+30*60000).product.id,2);
 assert.equal(tv.publicShow(db,"us",time+61*60000),null);
 db.close();
});
test("only one show may be live at a time",()=>{
 const db=setup();
 const one=tv.createShow(db,{productIds:[1,2],now:time});
 tv.startShow(db,one,{now:time});
 assert.throws(()=>tv.createShow(db,{productIds:[1,2],now:time}),/ANOTHER_SHOW_ACTIVE/);
 db.close();
});
test("chat rate limits and remains queued until ACK",()=>{
 const db=setup();
 const id=tv.createShow(db,{productIds:[1,2],now:time});
 tv.startShow(db,id,{now:time});
 const q=tv.postQuestion(db,{showId:id,sessionId:"safe-session",text:"Is this BPA free?",now:time});
 assert.equal(tv.nextQuestion(db,id).id,q);
 assert.throws(()=>tv.postQuestion(db,{showId:id,sessionId:"safe-session",text:"Another?",now:time+1000}),/CHAT_RATE_LIMIT/);
 assert.equal(tv.messages(db,id).length,1);
 assert.equal(tv.markSent(db,id,q,time+1000),true);
 assert.equal(tv.markSent(db,id,q,time+2000),false);
 assert.equal(tv.nextQuestion(db,id),null);
 db.close();
});
test("stale product price is not spoken as current",()=>{
 const db=setup();
 const id=tv.createShow(db,{productIds:[1,2],now:time});
 tv.startShow(db,id,{now:time});
 db.prepare("UPDATE products SET checked_at=? WHERE id=1").run(new Date(time-2*60*60000).toISOString());
 const at=tv.currentShow(db,"us",time+1000);
 assert.ok(at);
 const p=tv.currentProduct(db,at,time+1000).product;
 assert.equal(p.price,null);
 assert.equal(p.last_checked_offer,undefined);
 const onAir=tv.publicShow(db,"us",time+1000).product;
 assert.equal(onAir.price,null);
 assert.equal(onAir.reference_price,null);
 assert.deepEqual(onAir.last_checked_offer,{price:29.99,checked_at:new Date(time-2*60*60000).toISOString()});
 db.close();
});

test("live graphics receive a seller list price only for a fresh offer with a real price difference",()=>{
 const db=setup();
 const id=tv.createShow(db,{productIds:[1,2],now:time});
 tv.startShow(db,id,{now:time});
 db.exec("UPDATE products SET original_price=39.99 WHERE id=1");
 const offer=()=>tv.publicShow(db,"us",time+1000).product;
 assert.equal(offer().reference_price,39.99);
 db.exec("UPDATE products SET original_price=current_price WHERE id=1");
 assert.equal(offer().reference_price,null);
 db.exec("UPDATE products SET original_price=39.99, checked_at=NULL WHERE id=1");
 assert.equal(offer().price,null);
 assert.equal(offer().reference_price,null);
 assert.equal(offer().last_checked_offer,undefined);
 db.close();
});

test("a rehearsal draft can be read by Diana and cannot appear as a public show",()=>{
 const db=setup();
 const scheduledAt=new Date(time+60000).toISOString();
 const opts={productIds:[1],scriptText:"A private Chloe presentation for the example item.",
   scriptTarget:10,presentationOnly:true,scheduledAt,now:time};
 const publicId=tv.createShow(db,opts);
 const id=tv.createShow(db,{...opts,rehearsalOnly:true});
 assert.equal(tv.rehearsalDraft(db,publicId,time),null);
 const draft=tv.rehearsalDraft(db,id,time);
 assert.equal(draft.script_text,opts.scriptText);
 assert.equal(draft.scheduled_at,scheduledAt);
 assert.equal(draft.presentation_target_ms,600000);
 assert.equal(draft.product.id,1);
 assert.throws(()=>tv.startShow(db,id,{now:time,presentationOnly:true}),/REHEARSAL_IS_PRIVATE/);
 assert.equal(tv.publicShow(db,"us",time+60000),null);
 assert.equal(tv.workerShow(db,"us",time),null);
 db.close();
});

test("scripted broadcasts wait for media, honor the schedule, and have ten minutes of live Q&A",()=>{
 const db=setup();
 const scheduled=new Date(time+45*60000).toISOString();
 const id=tv.createShow(db,{productIds:[1],scriptText:"A finished presentation for one item.",scheduledAt:scheduled,now:time});
 assert.equal(tv.startShow(db,id,{now:time}).state,"preparing");
 const work=tv.workerShow(db,"us",time);
 assert.equal(work.show.id,id);
 assert.equal(tv.publicShow(db,"us",Date.parse(scheduled)),null);
 const timing=tv.prepareScriptedShow(db,work.show,74000,time+60000);
 const questionsStart=Date.parse(timing.qna_start_at);
 assert.equal(timing.start_at,scheduled);
 assert.equal(questionsStart-Date.parse(scheduled),74000);
 assert.equal(Date.parse(timing.end_at)-questionsStart,600000);
 assert.equal(tv.publicShow(db,"us",Date.parse(scheduled)).product.id,1);
 assert.throws(()=>tv.postQuestion(db,{showId:id,sessionId:"viewer",text:"How large is it?",now:questionsStart-1}),/QUESTION_WINDOW_NOT_OPEN/);
 assert.ok(tv.postQuestion(db,{showId:id,sessionId:"viewer",text:"How large is it?",now:questionsStart}));
 assert.equal(tv.publicShow(db,"us",Date.parse(timing.end_at)),null);
 db.close();
});

test("configured runtime includes exactly ten minutes of questions and rejects a mismatched clip",()=>{
 const db=setup();
 const id=tv.createShow(db,{productIds:[1],scriptText:"An editable script at the requested duration.",scriptTarget:18,now:time});
 tv.startShow(db,id,{now:time});
 const show=tv.workerShow(db,"us",time).show;
 assert.throws(()=>tv.prepareScriptedShow(db,show,300000,time),/SCRIPT_PRESENTATION_DURATION_MISMATCH/);
 const prepared=tv.prepareScriptedShow(db,show,480000,time);
 assert.equal(Date.parse(prepared.qna_start_at)-Date.parse(prepared.start_at),8*60000);
 assert.equal(Date.parse(prepared.end_at)-Date.parse(prepared.start_at),18*60000);
 assert.throws(()=>tv.createShow(db,{productIds:[1],scriptText:"A longer edited script for a new show.",scriptTarget:10,now:time}),/SCRIPT_SHOW_DURATION_MUST_BE_11_TO_30_MINUTES/);
 db.close();
});

test("product picker ranks names above stores and tolerates typos across brands", () => {
 const { searchOddTvProducts } = require("../src/oddTvProductSearch");
 const db = new Database(":memory:");
 try {
  db.exec(`CREATE TABLE products(
    id INTEGER PRIMARY KEY, market TEXT, status TEXT, title TEXT, brand TEXT,
    retailer_name TEXT, current_price REAL, currency TEXT, image_url TEXT,
    ranking_score REAL, score REAL, updated_at TEXT, source TEXT
  )`);
  const insert = db.prepare(`
    INSERT INTO products (id,market,status,title,brand,retailer_name,ranking_score,source)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  insert.run(1, "us", "published", "Nano Portable Espresso Machine", "OutIn", "OutIn", 10, "approved");
  insert.run(2, "us", "published", "Paper Shredder", "Fast Premium Outlet", "eBay", 100, "approved");
  insert.run(3, "us", "published", "Outdoor Power Outlet", "", "Example", 80, "approved");
  insert.run(4, "us", "published", "Wireless Earbuds", "Sony", "Example", 10, "approved");
  insert.run(5, "ca", "published", "Nano Portable Espresso Machine", "OutIn", "OutIn", 100, "approved");
  insert.run(6, "us", "draft", "Nano Portable Espresso Machine", "OutIn", "OutIn", 100, "approved");
  insert.run(7, "us", "published", "Nano Portable Espresso Machine", "OutIn", "OutIn", 100, "hidden");

  const find = query => searchOddTvProducts(db, { market:"us", query, sourceFilter:"source='approved'" }).map(row => row.id);
  assert.deepEqual(find("outin nano"), [1]);
  assert.deepEqual(find("outln nano"), [1]);
  assert.deepEqual(find("outl"), [1, 3, 2]);
  assert.deepEqual(find("outlet"), [3, 2]);
  assert.deepEqual(find("sonny wireless earbdus"), [4]);
  assert.deepEqual(find("fast premium"), [2]);
 } finally {
  db.close();
 }
});

test("a delayed script remains available to the worker after the original end time",()=>{
 const db=setup();
 const scheduled=new Date(time+60000).toISOString();
 const id=tv.createShow(db,{productIds:[1],scriptText:"The editable voice-over for the example item.",scriptTarget:12,scheduledAt:scheduled,now:time});
 tv.startShow(db,id,{now:time});
 assert.deepEqual(tv.publicChannelStatus(db,"us",time),{state:"preparing",start_at:scheduled});
 assert.equal(tv.publicChannelStatus(db,"ca",time),null);
 const delayed=time+70*60000;
 assert.deepEqual(tv.publicChannelStatus(db,"us",delayed),{state:"preparing",start_at:null});
 assert.equal(tv.publicShow(db,"us",delayed),null);
 const job=tv.workerShow(db,"us",delayed);
 assert.equal(job.show.id,id);
 const timing=tv.prepareScriptedShow(db,job.show,120000,delayed);
 assert.deepEqual(tv.publicChannelStatus(db,"us",delayed),{state:"scheduled",start_at:timing.start_at});
 assert.deepEqual(tv.publicChannelStatus(db,"us",Date.parse(timing.start_at)),{state:"live"});
 assert.equal(Date.parse(timing.end_at)-Date.parse(timing.start_at),720000);
 assert.equal(tv.publicChannelStatus(db,"us",Date.parse(timing.end_at)),null);
 db.close();
});

test("a presentation fills the scheduled runtime without a question window",()=>{
 const db=setup();
 const start=time+60000;
 const id=tv.createShow(db,{productIds:[1],scriptText:"The presenter introduces the featured product.",
   scheduledAt:new Date(start).toISOString(),scriptTarget:10,presentationOnly:true,now:time});
 tv.startShow(db,id,{now:time});
 const show=tv.workerShow(db,"us",time).show;
 assert.equal(tv.presentationTargetMs(show),600000);
 const timing=tv.prepareScriptedShow(db,show,600000,time);
 assert.equal(Date.parse(timing.start_at),start);
 assert.equal(Date.parse(timing.end_at),start+600000);
 assert.equal(tv.publicShow(db,"us",start).show_id,id);
 assert.equal(tv.publicShow(db,"us",start+600000),null);
 db.close();
});

test("adaptive shows open chat at showtime and size the question windows to the runtime",()=>{
 const db=setup();
 assert.deepEqual(tv.adaptiveQuestionMinutes(10),[5]);
 assert.deepEqual(tv.adaptiveQuestionMinutes(15),[6,12]);
 assert.deepEqual(tv.adaptiveQuestionMinutes(30),[5,10,15,20,25]);
 const id=tv.createShow(db,{productIds:[1],scriptText:"A complete adaptive product presentation.",scriptTarget:10,adaptive:true,now:time});
 tv.startShow(db,id,{now:time});
 const timing=tv.prepareScriptedShow(db,tv.workerShow(db,"us",time).show,600000,time);
 const start=Date.parse(timing.start_at);
 assert.equal(Date.parse(timing.end_at)-start,600000);
 const show=tv.currentShow(db,"us",start);
 const question=tv.postQuestion(db,{showId:id,sessionId:"viewer",text:"What is the size?",now:start});
 assert.deepEqual(tv.messages(db,id),[]);
 db.prepare("UPDATE odd_tv_chat SET answer_text=? WHERE id=?").run("The listing does not confirm the size.",question);
 assert.equal(tv.messages(db,id)[0].answer_text,"The listing does not confirm the size.");
 assert.deepEqual(tv.adaptiveSlot(show,start),null);
 assert.deepEqual(tv.adaptiveSlot(show,start+240000),{slotMinute:5,playAt:start+300000});
 assert.equal(tv.adaptiveSlot(show,start+300000),null);
 assert.equal(tv.setVoicePriority(db,id,question,1),true);
 assert.equal(tv.adaptiveQuestions(db,id)[0].voice_priority,1);
 assert.equal(tv.setVoicePriority(db,id,question,-1),true);
 assert.deepEqual(tv.adaptiveQuestions(db,id),[]);
 assert.equal(tv.adaptiveQuestions(db,id,true)[0].id,question);
 db.close();
});

test("prepared video stays private until the operator releases it",()=>{
 const db=setup();
 const id=tv.createShow(db,{productIds:[1],scriptText:"The presenter introduces the featured product.",
   scriptTarget:5,presentationOnly:true,manualStart:true,now:time});
 tv.startShow(db,id,{now:time});
 const job=tv.workerShow(db,"us",time).show;
 assert.throws(()=>tv.releasePreparedShow(db,id,null,time),/SHOW_NOT_READY/);
 assert.throws(()=>tv.prepareScriptedShow(db,job,300000,time),/SHOW_AWAITING_RELEASE/);
 assert.equal(tv.publicChannelStatus(db,"us",time),null);
 tv.holdPreparedShow(db,job,300000,time);
 const tomorrow=time+24*60*60000;
 assert.equal(tv.workerShow(db,"us",tomorrow),null);
 assert.equal(tv.publicChannelStatus(db,"us",tomorrow),null);
 assert.equal(tv.publicShow(db,"us",tomorrow),null);

 const delivery=new Date(tomorrow+30*60000).toISOString();
 tv.releasePreparedShow(db,id,delivery,tomorrow);
 const released=tv.workerShow(db,"us",tomorrow).show;
 assert.equal(released.prepared_duration_ms,300000);
 assert.equal(released.manual_start,0);
 assert.throws(()=>tv.releasePreparedShow(db,id,null,tomorrow),/SHOW_NOT_READY/);
 const timing=tv.prepareScriptedShow(db,released,300000,tomorrow);
 assert.equal(timing.start_at,delivery);
 assert.equal(Date.parse(timing.end_at)-Date.parse(delivery),300000);
 assert.deepEqual(tv.publicChannelStatus(db,"us",tomorrow),{state:"scheduled",start_at:delivery});
 db.close();
});

test("the public broadcast clock keeps its start through product changes and reconnects",()=>{
 const db=setup();
 try {
  tv.setBroadcastDesired(db,"running",time);
  tv.updateBroadcastHeartbeat(db,{state:"starting"},time+1000);
  assert.equal(tv.publicBroadcastInfo(db,"us",time+1000),null);
  tv.updateBroadcastHeartbeat(db,{state:"running"},time+2000);
  const started=new Date(time+2000).toISOString();
  assert.deepEqual(tv.publicBroadcastInfo(db,"us",time+2000),{started_at:started,title:null});
  const id=tv.createShow(db,{productIds:[1,2],now:time+3000});
  tv.startShow(db,id,{now:time+3000});
  assert.deepEqual(tv.publicBroadcastInfo(db,"us",time+4000),{started_at:started,title:"Product 1"});
  const later=time+31*60000;
  assert.equal(tv.publicBroadcastInfo(db,"us",later),null);
  tv.updateBroadcastHeartbeat(db,{state:"running"},later);
  assert.deepEqual(tv.publicBroadcastInfo(db,"us",later),{started_at:started,title:"Product 2"});
  tv.setBroadcastDesired(db,"stopped",later+1000);
  assert.equal(tv.publicBroadcastInfo(db,"us",later+1000),null);
  tv.setBroadcastDesired(db,"running",later+2000);
  tv.updateBroadcastHeartbeat(db,{state:"running"},later+3000);
  assert.equal(tv.publicBroadcastInfo(db,"us",later+3000).started_at,new Date(later+3000).toISOString());
 } finally {
  db.close();
 }
});
