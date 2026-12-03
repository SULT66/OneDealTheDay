"use strict";

const assert=require("node:assert/strict");
const {test}=require("node:test");
const Database=require("better-sqlite3");
const recovery=require("../src/oddTvDianaRecovery");

test("remote starter claims one request and keeps start distinct from online",t=>{
  const db=new Database(":memory:");
  t.after(()=>db.close());
  recovery.init(db);
  assert.equal(recovery.requestStart(db,100),false);
  assert.equal(recovery.poll(db,{now:101}).start_id,null);
  assert.equal(recovery.requestStart(db,102),true);
  assert.equal(recovery.requestStart(db,103),true);
  const {start_id:id}=recovery.poll(db,{now:104});
  assert.match(id,/^[0-9a-f-]{36}$/);
  assert.equal(recovery.poll(db,{now:105}).start_id,null);
  assert.deepEqual(recovery.status(db,105),{relay_online:true,phase:"claimed"});
  recovery.poll(db,{completedId:id,accepted:true,now:106});
  assert.equal(recovery.status(db,106).phase,"starting");
  recovery.poll(db,{now:107,controllerOnline:true});
  assert.deepEqual(recovery.status(db,107),{relay_online:true,phase:"idle"});
});

test("stale relay or stale start cannot launch, and failures can be retried",t=>{
  const db=new Database(":memory:");
  t.after(()=>db.close());
  recovery.init(db);
  recovery.poll(db,{now:0});
  assert.equal(recovery.requestStart(db,35000),false);
  recovery.poll(db,{now:36000});
  assert.equal(recovery.requestStart(db,36001),true);
  assert.equal(recovery.poll(db,{now:96001}).start_id,null);
  assert.equal(recovery.status(db,96001).phase,"timed_out");
  assert.equal(recovery.requestStart(db,96002),true);
  const {start_id:id}=recovery.poll(db,{now:96003});
  recovery.poll(db,{completedId:"wrong",accepted:false,now:96004});
  assert.equal(recovery.status(db,96004).phase,"claimed");
  recovery.poll(db,{completedId:id,accepted:false,now:96005});
  assert.equal(recovery.status(db,96005).phase,"failed");
  assert.equal(recovery.requestStart(db,96006),true);
});
