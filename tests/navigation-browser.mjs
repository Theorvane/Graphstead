import assert from "node:assert/strict";
import {suite} from "./navigation-chrome.mjs";
await suite({
 async rebase({page,l,nav}){
  await l('[aria-label="Page menu"]').first().click();
  const add=l('[id$="page.pin"][aria-disabled=false]');
  await add.waitFor();
  nav.prefs.pinned_note_ids=["b"];
  nav.prefs.rev++;
  await add.click();
  await page.waitForTimeout(300);
  assert.deepEqual(nav.prefs.pinned_note_ids,["a","b"], "lost concurrent favorite");
 },
 async clearRace({settings,input,l,page,nav}){
  await settings();await input.fill("recent");await input.press("Enter");
  page.on("dialog",d=>d.accept());
  await l(".settings-inline-actions button").getByText("Clear recent",{exact:true}).first().click();
  await page.waitForTimeout(1200);
  assert(nav.writes.some(w=>w.visit_note_id),"no pending visit");
  assert(nav.writes.some(w=>w.clear_recent),"lost explicit clear");
  assert.deepEqual(nav.prefs.recent_note_ids,[]);
 },
 async stable({page,nav}){await page.waitForTimeout(450);assert(nav.reads()>0&&nav.reads()<5,"navigation request loop")},
 async landing({l}){assert.equal(await l("#note-title").inputValue(),"Page b")},
 async history({l,gets}){await l(".version-panel").waitFor();assert(!gets.includes("/notes/b"))},
 async invite({l,gets}){await l(".pub-invite-card").waitFor();assert(!gets.includes("/notes/b"))},
 async favorite({page,l,nav}){
  await l('[aria-label="Page menu"]').first().click();await l('[id$="page.pin"]').click();
  await page.waitForTimeout(200);assert.deepEqual(nav.prefs.pinned_note_ids,["a"]);
  await page.reload();await l("#note-title").waitFor();await l('[aria-label="Page menu"]').first().click();
  await l('[id$="page.pin"]').getByText("Remove from favorites").waitFor();assert.equal(await l(".doc-tab-pin").count(),0);
 },
 async recent({l,side}){
  await side();
  const more=l(".nav-recent-more:visible").first();
  await more.waitFor();
  assert.equal(await l('[aria-describedby*="-recent-"]:visible').count(),5);
  await more.click();
  await l(".share-list").waitFor();
  assert.equal(await l(".share-list .share-row").count(),7);
 },
 async layout({settings,input,l,page,nav}){
  await settings();await input.fill("sidebar");await input.press("Enter");
  const row=l(".nav-settings-row").first();
  await row.locator(".switch").first().click();await row.locator(".switch").last().click();await row.locator("button").nth(1).click();
  await page.waitForTimeout(300);assert.deepEqual(nav.prefs.section_hidden,["favorites"]);assert.deepEqual(nav.prefs.section_collapsed,["favorites"]);assert.equal(nav.prefs.section_order[0],"recent");
 },
 async clear({settings,input,l,page,nav}){
  await settings();await input.fill("recent");await input.press("Enter");page.on("dialog",d=>d.accept());
  await l('[data-setting-id="workspace.recent"]').click();await l("button").getByText("Clear recent",{exact:true}).first().click();
  await page.waitForTimeout(200);assert(!nav.prefs.recent_enabled);assert.deepEqual(nav.prefs.recent_note_ids,[]);
 },
 async tabs({l,page,side,nav,gets}){
  await l(".doc-tab").first().click({button:"right"});await page.getByText("Pin tab",{exact:true}).click();await l(".doc-tab-pin").waitFor();assert.deepEqual(nav.prefs.pinned_note_ids,[]);
  await side();await l(".page-name:visible").getByText("Page b",{exact:true}).first().click();await l(".doc-tab").nth(1).waitFor();
  await l(".doc-tab-more").first().click();await page.getByText("Close other tabs",{exact:true}).click();await l(".doc-tab").nth(1).waitFor({state:"hidden"});
  await l(".doc-tab-more").first().click();await page.getByText("Reopen closed tab",{exact:true}).click();await l(".doc-tab").nth(1).waitFor();
  assert.equal(gets.filter(k=>k==="/notes/b").length,2);
 },
 async dirty({l,page}){await l("#note-title").fill("Dirty");page.once("dialog",d=>d.dismiss());await l(".doc-tab-close:not(.doc-tab-more)").first().click();assert.equal(await l("#note-title").inputValue(),"Dirty")},
 async footerAccount({page,l,side}){
  await side();
  await l(".account:visible").first().click();
  const menu2=l(".pop.account-menu");
  await menu2.waitFor();
  assert.equal(await menu2.locator('[role="menuitem"]').filter({hasText:"Settings"}).count(),1);
  assert.equal(await menu2.locator('[role="menuitem"]').filter({hasText:"Invite members"}).count(),1);
  assert.equal(await menu2.locator('[role="menuitemradio"]').count(),1);
  assert.equal(await menu2.locator('[role="menuitemradio"][aria-checked="true"]').count(),1);
  assert.equal(await menu2.locator(".ws-check").count(),1);
  assert.equal(await menu2.locator('[role="menuitem"]').filter({hasText:"New workspace"}).count(),1);
  await page.keyboard.press("Escape");
  await menu2.waitFor({state:"hidden"});
  await l(".account:visible").first().click();
  await menu2.waitFor();
  await menu2.locator('[role="menuitem"]').filter({hasText:"Invite members"}).click();
  await l(".settings-dlg").waitFor();
  await page.waitForFunction(()=>document.activeElement?.closest('[data-setting-id]')?.dataset.settingId==="members.invite");
  await page.keyboard.press("Escape");
  await l(".settings-dlg").waitFor({state:"hidden"});
  await page.waitForFunction(()=>document.activeElement?.closest('.account,[data-sidebar-toggle="true"]')!==null,{timeout:1000});
 },
 async logout({l,side}){await side();await l(".account:visible").first().click();await l(".pop .del").click();await l("#note-title").waitFor({state:"hidden"});assert.equal(await l(".doc-tab").count(),0)}
});
