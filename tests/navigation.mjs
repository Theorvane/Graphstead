import test from "node:test";
import assert from "node:assert/strict";
import * as n from "../frontend/domain/navigation.ts";
const base=n.defaultNavigationPreferences();
test("reject bad sections, bounds and revisions",()=>{
 assert.deepEqual(n.validateNavigationPreferences(base),base);
 for(const patch of [{section_hidden:["xx"]},{section_order:["pages"]},{section_collapsed:["pages","pages"]},{rev:-1},{rev:true},{recent_note_ids:Array(51).fill("a")},{pinned_note_ids:Array(101).fill("a")},{recent_enabled:1}])assert.equal(n.validateNavigationPreferences({...base,...patch}),null);
});
test("visits recency, cap, disable, clear and immutability",()=>{
 let p=base;
 for(let i=0;i<51;i++)p=n.applyNavigationPatch(p,{visit_note_id:String(i)});
 p=n.applyNavigationPatch(p,{visit_note_id:"20"});
 assert.equal(p.recent_note_ids.length,50);
 assert.deepEqual(p.recent_note_ids.slice(0,n.RECENT_PREVIEW_COUNT),["20","50","49","48","47"]);
 for(const patch of [{clear_recent:true},{recent_enabled:false}])assert.deepEqual(n.applyNavigationPatch(p,patch).recent_note_ids,[]);
 assert.deepEqual(base.recent_note_ids,[]);
});
test("ordered favorite intents and layout",()=>{
 assert.deepEqual(n.toggleFavoriteIds(["a"],"b",true),["b","a"]);
 assert.deepEqual(n.toggleFavoriteIds(["a"],"a",true),["a"]);
 assert.deepEqual(n.toggleFavoriteIds(["a"],"a",false),[]);
 assert.equal(n.moveSection(base.section_order,"recent",-1)[0],"recent");
 assert.deepEqual(n.toggleSectionFlag(["pages"],"pages"),[]);
 assert.equal(n.applyNavigationPatch({...base,landing_note_id:"a"},{landing_note_id:null}).landing_note_id,null);
});
