import test from "node:test";
import assert from "node:assert/strict";
import {SETTINGS_INDEX,searchSettings,allowedSettings} from "../frontend/domain/settings-index.ts";
const labels=Object.fromEntries(SETTINGS_INDEX.map(e=>[e.id,{label:e.id,tabLabel:e.tab}]));
const viewer={signedIn:true,member:true},owner={...viewer,edit:true,owner:true};
const ids=c=>allowedSettings(c).map(e=>e.id);
test("capability groups",()=>{
 assert.equal(new Set(SETTINGS_INDEX.map(x=>x.id)).size,SETTINGS_INDEX.length);
 assert.deepEqual(ids({}),[]);
 for(const id of ["agent.provider"])assert(ids(viewer).includes(id));
 for(const id of ["members.groups","workspace.import","admin.signup","agent.external","agent.model","agent.effort","organization.manual"])assert(!ids(viewer).includes(id));
 assert(ids({...viewer,edit:true}).includes("workspace.import"));
 assert(ids({...viewer,global:true}).includes("admin.signup"));
 assert(!ids({...owner,global:true}).includes("organization.local"));
 assert(ids({...owner,global:true,legacy:true}).includes("organization.local"));
});
test("bilingual keywords and normalization",()=>{
 for(const [q,id] of [["그룹","members.groups"],["invite","members.invite"],["PROVIDER","agent.provider"],["내보내기","workspace.export"],["회원가입","admin.signup"],["workspace export","workspace.export"]])
 assert(searchSettings(q.normalize("NFD"),{...owner,global:true},labels).some(x=>x.id===id),q);
 assert.deepEqual(searchSettings("invite",viewer,labels),[]);
});
test("design system search and original theme order",()=>{
 const caps={signedIn:true,member:true};
 assert(!allowedSettings({}).some(e=>e.id==="general.designSystem"));
 assert(ids(caps).includes("general.designSystem"));
 for(const q of ["디자인 시스템","디자인시스템","Design system","design"]){
  for(const form of [q,q.normalize("NFD")])
   assert(searchSettings(form,caps,labels).some(x=>x.id==="general.designSystem"),form);
 }
 for(const q of ["theme","테마","외관","appearance"])
  assert.equal(searchSettings(q,caps,labels)[0].id,"general.theme",q);
});
