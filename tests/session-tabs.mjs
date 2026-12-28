import test from "node:test";
import assert from "node:assert/strict";
import * as t from "../frontend/domain/session-tabs.ts";
test("pin limit, eviction and close protections",()=>{
 let s=t.emptySessionTabs();
 for(let i=0;i<12;i++)s=t.togglePinSessionTab(t.openSessionTab(s,String(i)),String(i)).state;
 assert.equal(t.togglePinSessionTab(s,"11").limited,true);
 assert(!t.closeSessionTab(s,"0","0").closed);
 s=t.openSessionTab(s,"x");
 assert.equal(s.open.length,12);
 assert(!s.open.some(x=>x.id==="11"));
 assert.deepEqual(Object.keys(s.open[0]).sort(),["id","pinned"]);
});
test("close others keeps pins and target, prune on ACL loss",()=>{
 let s=["a","b","c"].reduce(t.openSessionTab,t.emptySessionTabs());
 s=t.togglePinSessionTab(s,"a").state;
 const result=t.closeOtherSessionTabs(s,"b","c");
 assert.deepEqual(result.removedIds,["c"]);
 assert.equal(t.popReopenTabId(result.state),"c");
 assert.deepEqual(t.pruneSessionTabs(result.state,new Set(["b"])),{open:[{id:"b",pinned:false}],closed:[]});
});
test("closed IDs bounded and removed after reopening",()=>{
 let s=t.emptySessionTabs();
 for(let i=0;i<25;i++)s=t.closeSessionTab(t.openSessionTab(s,String(i)),String(i),String(i)).state;
 assert.equal(s.closed.length,20);
 assert(!t.openSessionTab(s,"24").closed.includes("24"));
});
