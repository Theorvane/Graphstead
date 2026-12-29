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
 designEn:c=>jump(c,"design system","general.designSystem"),
 designKo:c=>jump(c,"디자인 시스템","general.designSystem"),
 async designEnter({settings,input,page}){
  await settings();await input.fill("design system");
  await page.waitForFunction(()=>document.querySelector(".settings-search-item")?.getAttribute("id")?.endsWith("general.designSystem"));
  await input.press("Enter");
  await page.waitForFunction(()=>document.activeElement?.matches('[data-setting-id="general.designSystem"]'));
  assert.equal(await page.locator(".ds").count(),0);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".settings-dlg",{state:"hidden"});
  await page.waitForFunction(()=>document.activeElement?.matches(".ds h1"));
  await page.keyboard.press("Escape");
 },
 async workspaceCreate({settings,input,page,l}){
  await settings();await input.fill("create workspace");await input.press("Enter");
  await page.waitForFunction(()=>document.activeElement?.matches('[data-setting-id="workspace.create"]'));
  assert.equal(await page.locator('[data-setting-id="workspace.create"]').first().evaluate(el=>el.tagName),"INPUT");
  assert.equal(await page.locator('[data-setting-id="workspace.create"]').first().isDisabled(),false);
 },
 viewer:c=>gate(c,[["invite","members.invite",false],["provider","agent.provider",true],["model","agent.model",false],["effort","agent.effort",false],["external","agent.external",false],["signup","admin.signup",false],["export","workspace.export",true]]),
 editor:c=>gate(c,[["import","workspace.import",true],["groups","members.groups",false]]),
 owner:c=>gate(c,[["invite","members.invite",true],["jev","organization.jev",false],["signup","admin.signup",false]]),
 global:c=>gate(c,[["회원가입","admin.signup",true],["jev","organization.jev",false]]),
 legacy:c=>gate(c,[["jev","organization.jev",true]]),
 foreign:c=>gate(c,[["manual","organization.manual",false]]),
 async ime({settings,input}){await settings();await input.fill("theme");await input.dispatchEvent("compositionstart");await input.press("Enter");await input.press("Escape");assert.equal(await input.inputValue(),"theme");await input.dispatchEvent("compositionend");await input.press("Escape");assert.equal(await input.inputValue(),"");await input.press("Escape");await input.waitFor({state:"hidden"})}
});
