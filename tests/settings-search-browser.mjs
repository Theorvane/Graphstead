import assert from "node:assert/strict";
import {suite} from "./navigation-chrome.mjs";
async function jump({settings,input,page},q,id){
 await settings();await input.fill(q);await input.press("Enter");
 await page.waitForFunction(id=>document.activeElement.closest("[data-setting-id]")?.dataset.settingId===id,id,{timeout:1400});
}
async function gate({settings,input,l},queries){
 await settings();
 for(const [q,id,want] of queries){
  await input.fill(q);assert.equal(await l('.settings-search-item[id$="'+id+'"]').count(),Number(want),id);
 }
}
await suite({
 groups:c=>jump(c,"그룹","members.groups"),
 export:c=>jump(c,"내보내기","workspace.export"),
 inviteJump:c=>jump(c,"invite","members.invite"),
 codex:c=>jump(c,"공급자","agent.provider"),
 viewer:c=>gate(c,[["invite","members.invite",false],["provider","agent.provider",true],["model","agent.model",false],["effort","agent.effort",false],["external","agent.external",false],["signup","admin.signup",false],["export","workspace.export",true]]),
 editor:c=>gate(c,[["import","workspace.import",true],["groups","members.groups",false]]),
 owner:c=>gate(c,[["invite","members.invite",true],["jev","organization.jev",false],["signup","admin.signup",false]]),
 global:c=>gate(c,[["회원가입","admin.signup",true],["jev","organization.jev",false]]),
 legacy:c=>gate(c,[["jev","organization.jev",true]]),
 foreign:c=>gate(c,[["manual","organization.manual",false]]),
 async ime({settings,input}){await settings();await input.fill("theme");await input.dispatchEvent("compositionstart");await input.press("Enter");await input.press("Escape");assert.equal(await input.inputValue(),"theme");await input.dispatchEvent("compositionend");await input.press("Escape");assert.equal(await input.inputValue(),"");await input.press("Escape");await input.waitFor({state:"hidden"})}
});
