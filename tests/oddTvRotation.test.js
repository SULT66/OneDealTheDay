"use strict";

const {test}=require("node:test");
const assert=require("node:assert/strict");
const Database=require("better-sqlite3");

process.env.EBAY_CLIENT_ID="fixture";
process.env.EBAY_CLIENT_SECRET="fixture";
process.env.EBAY_CAMPAIGN_ID="1234567890";
process.env.PUBLIC_PRODUCT_SOURCES="ebay";
const tv=require("../src/oddTvChannel");
const rotation=require("../src/oddTvRotation");
const media=require("../src/oddTvMedia");
const start=Date.parse("2026-12-02T20:00:00Z");
const timezone="America/New_York";

function setup(t) {
  const db=new Database(":memory:");
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE products(
      id INTEGER PRIMARY KEY,market TEXT,status TEXT,title TEXT,brand TEXT,
      retailer_name TEXT,description TEXT,current_price REAL,currency TEXT,
      checked_at TEXT,image_url TEXT,affiliate_url TEXT,availability TEXT,
      original_price REAL,source TEXT,ranking_score REAL,score REAL,shipping_summary TEXT,shipping_cost REAL
    )
  `);
  const insert=db.prepare(`INSERT INTO products VALUES(?,'us','published',?,'Fixture',?,
    'A catalog feature description.',29.99,'USD',?,'https://example.com/photo',
    'https://example.com/buy',?,39.99,'ebay',?,0,'Free shipping',0)`);
  const titles=["Portable Espresso Coffee Maker","Wireless Noise Cancelling Headphones",
    "Stainless Steel Mixing Bowl","Rechargeable Camping Lantern","Portable Air Pump Compressor",
    "Adjustable Laptop Desk Stand","Cordless Pet Hair Vacuum","Ceramic Nonstick Frying Pan",
    "Waterproof Outdoor Hiking Backpack","Mechanical USB Gaming Keyboard","Digital Kitchen Food Scale",
    "Automatic Plant Watering System","Compact Smart Home Projector","Electric Kettle Temperature Control",
    "Rechargeable Electric Toothbrush"];
  titles.forEach((title,index)=>insert.run(index+1,title,"Store "+(index%3),new Date(start).toISOString(),
    index===14?"out of stock":"in stock",100-index));
  tv.init(db);
  rotation.init(db);
  let now=start;
  let calls=0;
  const clock=()=>now;
  const runner=rotation.createRunner({db,clock,timezoneFor:()=>timezone,generateScript:async(_product,minutes)=>{
    assert.equal(minutes,10);
    calls++;
    return "An example product introduction with concrete buyer considerations.\n\nTap Shop this find.";
  }});
  function at(time){
    now=time;
    tv.updateBroadcastHeartbeat(db,{state:"running"},now);
  }
  return {db,runner,at,calls:()=>calls};
}

test("public lineup distinguishes the previous, live and next scheduled products",async t=>{
  const {db,runner,at}=setup(t);
  at(start);
  assert.equal(rotation.publicLineup(db,"us",timezone,null,start),null);
  rotation.toggle(db,{enabled:true,market:"us",now:start});
  for(let i=0;i<10;i++)await runner();
  const first=db.prepare("SELECT * FROM odd_tv_shows").get();
  const firstId=JSON.parse(first.product_ids)[0];
  const preparing=rotation.publicLineup(db,"us",timezone,null,start);
  assert.equal(preparing.products[0].id,firstId);
  assert.equal(preparing.products[0].status,"next");
  const timing=tv.prepareScriptedShow(db,first,600000,start);
  const onAir=Date.parse(timing.start_at);
  const firstLive=tv.publicShow(db,"us",onAir);
  const firstLineup=rotation.publicLineup(db,"us",timezone,firstLive,onAir);
  const secondId=firstLineup.products.find(item=>item.status==="next").id;
  assert.deepEqual(firstLineup.products.slice(0,2).map(item=>[item.id,item.status]),[[firstId,"live"],[secondId,"next"]]);
  const ended=Date.parse(timing.end_at);
  at(ended);
  await runner();
  const between=rotation.publicLineup(db,"us",timezone,null,ended);
  assert.equal(between.last_show_id,first.id);
  assert.deepEqual(between.products.slice(0,2).map(item=>[item.id,item.status]),[[firstId,"previous"],[secondId,"next"]]);
  assert.equal(new Set(between.products.map(item=>item.id)).size,between.products.length);
});

test("live media belongs to one product and rejects unusable links and cue times",t=>{
  const {db}=setup(t);
  const input={images:["https://example.com/a.jpg","https://example.com/a.jpg","https://example.com/b.jpg"],
    video_url:"https://example.com/demo.mp4",video_start_seconds:45};
  assert.equal(media.save(db,1,{...input,images:["javascript:alert(1)"]}),null);
  assert.equal(media.save(db,1,{...input,video_start_seconds:-1}),null);
  media.save(db,1,input);
  assert.deepEqual(media.get(db,1),{...input,images:[input.images[0],input.images[2]]});
  assert.deepEqual(media.get(db,2),{images:[],video_url:null,video_start_seconds:30});
  media.save(db,1,{images:[],video_url:null,video_start_seconds:45});
  assert.equal(media.get(db,1).video_url,null);
});

test("rotation is opt-in, prepares ten unique eligible products, and repeats saved scripts",async t=>{
  const {db,runner,at,calls}=setup(t);
  at(start);
  await runner();
  assert.equal(calls(),0);
  rotation.toggle(db,{enabled:true,market:"us",now:start});
  await runner();
  assert.equal(calls(),1);
  assert.equal(rotation.status(db,timezone,start).selected,10);
  at(start+10000);
  await runner();
  const first=db.prepare("SELECT * FROM odd_tv_shows").get();
  assert.match(first.script_text,/\$29\.99.*\$39\.99/s);
  assert.match(first.script_text,/\$10\.00 less at our last check/);
  assert.match(first.script_text,/showed a free shipping option/);
  assert.equal(first.script_target_minutes,10);
  assert.equal(tv.presentationTargetMs(first),600000);
  assert.deepEqual(rotation.position(db,first.id),{product_index:1,product_count:10});
  assert.equal(tv.getBroadcastControl(db,start+10000).desired_state,"running");
  for(let i=0;i<12;i++)await runner();
  assert.equal(calls(),10);
  assert.equal(rotation.status(db,timezone,start).scripted,10);
  assert.equal(rotation.status(db,timezone,start).started,1);
  assert.equal(rotation.status(db,timezone,start).aired,0);
  assert.equal(tv.markProductPresented(db,first.id,JSON.parse(first.product_ids)[0],start+10000),true);
  assert.equal(rotation.status(db,timezone,start).aired,1);
  const prefetched=rotation.nextSpeech(db,first.id,start+10000);
  assert.equal(prefetched.presentation_target_ms,600000);
  const endShow=db.prepare("UPDATE odd_tv_shows SET status='ended' WHERE status='live'");
  for(let count=1;count<=10;count++){
    endShow.run();
    at(start+10000+count*1000);
    await runner();
    if(count===1)assert.equal(db.prepare("SELECT script_text FROM odd_tv_shows WHERE status='live'").get().script_text,prefetched.script_text);
  }
  const items=db.prepare("SELECT product_id FROM odd_tv_rotation_airings ORDER BY show_id").all().map(x=>x.product_id);
  assert.equal(new Set(items.slice(0,10)).size,10);
  assert.equal(items[0],items[10]);
  const repeat=db.prepare("SELECT id FROM odd_tv_shows WHERE status='live'").get();
  assert.equal(tv.markProductPresented(db,repeat.id,items[10],start+20000),true);
  assert.equal(rotation.status(db,timezone,start).aired,1);
  assert.equal(calls(),10);
  assert.ok(!items.includes(15));
  rotation.toggle(db,{enabled:false,now:start+25000});
  assert.deepEqual(rotation.playback(db,"us",start+25000),{standby:false,reconnecting:false});
  assert.equal(tv.getBroadcastControl(db,start+25000).desired_state,"stopped");
  assert.equal(db.prepare("SELECT 1 FROM odd_tv_shows WHERE status='live'").get(),undefined);
});

test("a stale controller heartbeat keeps rotation visible while reconnecting",t=>{
  const {db,at}=setup(t);
  at(start);
  rotation.toggle(db,{enabled:true,market:"us",now:start});
  assert.deepEqual(rotation.playback(db,"us",start),{standby:true,reconnecting:false});
  assert.deepEqual(rotation.playback(db,"us",start+31000),{standby:true,reconnecting:true});
  assert.deepEqual(rotation.playback(db,"ca",start+31000),{standby:false,reconnecting:false});
  at(start+32000);
  assert.deepEqual(rotation.playback(db,"us",start+32000),{standby:true,reconnecting:false});
});

test("a failed presentation is retired and the rotation continues without a fresh price claim",async t=>{
  const {db,runner,at}=setup(t);
  const later=start+61*60000;
  at(later);
  rotation.toggle(db,{enabled:true,market:"us",now:later});
  await runner();
  await runner();
  const first=db.prepare("SELECT * FROM odd_tv_shows WHERE status='live'").get();
  assert.match(first.script_text,/check the price and availability/);
  assert.doesNotMatch(first.script_text,/\$29\.99/);
  assert.doesNotMatch(first.script_text,/free shipping/);
  db.prepare("UPDATE odd_tv_shows SET script_error='render_failed' WHERE id=?").run(first.id);
  await runner();
  const next=db.prepare("SELECT * FROM odd_tv_shows WHERE status='live'").get();
  assert.notEqual(next.id,first.id);
  assert.notEqual(next.product_ids,first.product_ids);
  assert.equal(tv.getBroadcastControl(db,later).desired_state,"running");
});

test("rotation uses the selected market's calendar day",()=>{
  assert.equal(rotation.dayInMarket(Date.parse("2026-12-03T03:30:00Z"),timezone),"2026-12-02");
  assert.equal(rotation.dayInMarket(Date.parse("2026-12-03T05:30:00Z"),timezone),"2026-12-03");
});

test("an existing three-minute script is replaced before starting a ten-minute show",async t=>{
  const {db,runner,at,calls}=setup(t);
  at(start);
  rotation.toggle(db,{enabled:true,market:"us",now:start});
  db.exec("ALTER TABLE odd_tv_rotation_entries DROP COLUMN script_minutes");
  db.prepare(`INSERT INTO odd_tv_rotation_entries(market,day,product_id,position,script)
    VALUES('us','2026-12-02',1,0,?)`).run("Old three-minute presentation.");
  rotation.init(db);
  assert.equal(rotation.status(db,timezone,start).scripted,0);
  await runner();
  assert.equal(calls(),1);
  assert.equal(db.prepare("SELECT 1 FROM odd_tv_shows").get(),undefined);
  assert.equal(rotation.status(db,timezone,start).scripted,1);
  await runner();
  const show=db.prepare("SELECT * FROM odd_tv_shows").get();
  assert.equal(show.script_target_minutes,10);
  assert.doesNotMatch(show.script_text,/Old three-minute/);
});

test("a ten-minute script in the old style is refreshed while keeping its lineup position",async t=>{
  const {db,runner,at,calls}=setup(t);
  at(start);
  rotation.toggle(db,{enabled:true,market:"us",now:start});
  db.exec("ALTER TABLE odd_tv_rotation_entries DROP COLUMN script_style_version");
  db.prepare(`INSERT INTO odd_tv_rotation_entries(market,day,product_id,position,script,script_minutes,script_words_per_minute)
    VALUES('us','2026-12-02',1,2,?,10,160)`).run("A script using the previous style.");
  rotation.init(db);
  assert.equal(rotation.status(db,timezone,start).scripted,0);
  await runner();
  assert.equal(calls(),1);
  assert.equal(rotation.status(db,timezone,start).scripted,1);
  await runner();
  const show=db.prepare("SELECT * FROM odd_tv_shows").get();
  assert.doesNotMatch(show.script_text,/previous style/);
  assert.equal(rotation.position(db,show.id).product_index,3);
});

test("rotation recalculates narration words from the natural audio and reuses the fitted draft",async t=>{
  const {db,runner,at}=setup(t);
  at(start);
  rotation.toggle(db,{enabled:true,market:"us",now:start});
  await runner();
  await runner();
  const show=db.prepare("SELECT * FROM odd_tv_shows WHERE status='live'").get();
  const entry=db.prepare("SELECT script FROM odd_tv_rotation_entries WHERE product_id=?").get(JSON.parse(show.product_ids)[0]);
  const readoutWords=show.script_text.split(/\s+/).length-entry.script.split(/\s+/).length;
  const replacement=await rotation.reviseSpeech(db,show,{
    words:1200,measuredMs:480000,narrationMs:588000,now:start,
    generateScript:async(product,minutes,options)=>{
      assert.ok(product.title);
      assert.equal(minutes,10);
      assert.deepEqual(options,{includeOfferReadout:true,targetWords:1470-readoutWords});
      return "A revised presentation with a measurable reading time.\n\nTap Shop this find.";
    },
  });
  assert.match(replacement.script_text,/\$29\.99/);
  assert.notEqual(replacement.script_text,show.script_text);
  rotation.saveTimedSpeech(db,show.id,replacement);
  assert.equal(db.prepare("SELECT script_text FROM odd_tv_shows WHERE id=?").get(show.id).script_text,replacement.script_text);
  assert.equal(db.prepare("SELECT script FROM odd_tv_rotation_entries WHERE product_id=?").get(JSON.parse(show.product_ids)[0]).script,replacement.draft);
});
