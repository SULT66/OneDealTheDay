"use strict";

const {randomUUID}=require("node:crypto");
const RELAY_FRESH_MS=35_000;
const START_TIMEOUT_MS=60_000;

function init(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS odd_tv_diana_recovery (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seen_at INTEGER,
      request_id TEXT,
      requested_at INTEGER,
      result TEXT
    );
    INSERT OR IGNORE INTO odd_tv_diana_recovery(id) VALUES(1);
  `);
}

function status(db,now){
  const row=db.prepare("SELECT * FROM odd_tv_diana_recovery WHERE id=1").get();
  const relay_online=row.seen_at!==null&&now-row.seen_at<RELAY_FRESH_MS;
  if(!row.request_id)return {relay_online,phase:"idle"};
  const phase=row.result==="failed"?"failed":now-row.requested_at>=START_TIMEOUT_MS?"timed_out":row.result;
  return {relay_online,phase};
}

function requestStart(db,now){
  const current=status(db,now);
  if(!current.relay_online)return false;
  if(current.phase==="queued"||current.phase==="claimed"||current.phase==="starting")return true;
  db.prepare("UPDATE odd_tv_diana_recovery SET request_id=?,requested_at=?,result='queued' WHERE id=1")
    .run(randomUUID(),now);
  return true;
}

function poll(db,{completedId,accepted,controllerOnline,now}){
  return db.transaction(()=>{
    db.prepare("UPDATE odd_tv_diana_recovery SET seen_at=? WHERE id=1").run(now);
    if(typeof completedId==="string"&&typeof accepted==="boolean"){
      db.prepare("UPDATE odd_tv_diana_recovery SET result=? WHERE id=1 AND request_id=? AND result='claimed'")
        .run(accepted?"starting":"failed",completedId);
    }
    if(controllerOnline){
      db.prepare("UPDATE odd_tv_diana_recovery SET request_id=NULL,requested_at=NULL,result=NULL WHERE id=1 AND request_id IS NOT NULL").run();
      return {start_id:null};
    }
    const claimed=db.prepare(`
      UPDATE odd_tv_diana_recovery SET result='claimed'
      WHERE id=1 AND result='queued' AND requested_at>? RETURNING request_id
    `).get(now-START_TIMEOUT_MS);
    return {start_id:claimed?.request_id??null};
  })();
}

function register({app,db,enabled,admin,workerAuth,controllerOnline}){
  if(enabled)init(db);
  app.post("/api/admin/odd-tv/broadcast/connect",admin,(req,res)=>{
    res.set("Cache-Control","no-store");
    if(!enabled)return res.status(503).json({error:"ODD TV disabled."});
    const now=Date.now();
    if(controllerOnline(now))return res.json({ok:true});
    if(!requestStart(db,now))return res.status(409).json({error:"The Diana remote starter is offline."});
    return res.status(202).json({ok:true});
  });
  app.post("/api/odd-tv/worker/connect",workerAuth,(req,res)=>{
    res.set("Cache-Control","no-store");
    if(!enabled)return res.status(503).json({error:"ODD TV disabled."});
    const now=Date.now();
    return res.json(poll(db,{
      completedId:req.body?.completed_id,accepted:req.body?.accepted,controllerOnline:controllerOnline(now),now,
    }));
  });
}

module.exports={init,status,requestStart,poll,register};
