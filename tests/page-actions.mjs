import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PAGE_ACTIONS, resolvePageActions, matchesPageAction } from "../frontend/domain/page-actions.ts";
import { countMarkdownStats } from "../frontend/presentation/plugin-runtime.ts";

const owner = {targetKind:"saved", isCurrent:true, localWorkspace:true, workspaceRole:"owner",
 hasVisibleSummary:true, pinned:false, dirty:false, conflict:false, saving:false,
 permissionsState:"ready", canRead:true, canWrite:true, canAdmin:true};
const actions = (changes={}, surface="header") => resolvePageActions({...owner,...changes},surface);
const item = (id,c,s) => actions(c,s).find(a=>a.id===id);
const enabled = (id,c,s) => !!item(id,c,s)?.enabled;
const writes = ["page.subpage","page.move","page.delete","page.duplicate"];
test("unique IDs, real icons and ordered surfaces",()=>{
 const icons=readFileSync(new URL("../app/static/design-icons.js",import.meta.url),"utf8");
 assert.equal(new Set(PAGE_ACTIONS.map(a=>a.id)).size,12);
 for(const a of PAGE_ACTIONS)assert.match(icons,new RegExp("\\b"+a.icon+":\\["));
 for(const s of ["header","palette","tree"]){
  const ids=actions({},s).map(a=>a.id);
  assert.equal(ids.includes("page.open"),s==="tree");
  assert.equal(ids.includes("core.trash"),s!=="tree");
  assert.equal(ids.at(-1),"page.delete");
  assert.deepEqual(actions({},s).filter(a=>a.danger).map(a=>a.id),["page.delete"]);
 }
});
test("Korean and English aliases, normalization and empty search",()=>{
 const fields=item("page.copySource").aliases;
 for(const q of [" 원문 ".normalize("NFD"),"마크","MARKdown","Raw"," "]) assert(matchesPageAction(q,fields));
 assert(!matchesPageAction("없는작업",fields));
 assert.deepEqual(actions().filter(a=>matchesPageAction("휴지통",a.aliases)).map(a=>a.id),["core.trash","page.delete"]);
});
test("draft, none, row source and pin label",()=>{
 assert.deepEqual(actions({targetKind:"draft"}).map(a=>a.id),["page.copySource","page.toc","core.trash"]);
 assert.equal(item("core.share",{targetKind:"none"},"palette").labelKey,"share.workspaceShare");
 assert.equal(item("page.copySource",{isCurrent:false},"tree").labelKey,"pageActions.openToCopy");
 assert.equal(item("page.pin",{pinned:true}).labelKey,"pageActions.removeFavorite");
 assert.equal(item("page.pin").labelKey,"pageActions.addFavorite");
 assert.equal(item("page.pin").icon,"star");
});
for(const [name,c,allowed] of [
 ["owner",{},writes],["viewer",{workspaceRole:"viewer"},[]],["editor",{workspaceRole:"editor",canAdmin:false},writes.filter(x=>x!=="page.move")],
 ["read only editor",{workspaceRole:"editor",canWrite:false,canAdmin:false},["page.duplicate"]],
 ["foreign",{localWorkspace:false},[]],["loading",{permissionsState:"loading"},[]],["error",{permissionsState:"error"},[]],
 ["saving",{saving:true},[]],["collaborative",{collaborative:true},writes.filter(x=>x!=="page.delete")]
])test(name,()=>{
 for(const s of ["header","tree","palette"])assert.deepEqual(writes.filter(id=>enabled(id,c,s)),allowed);
 assert(enabled("page.copySource",c));
 assert.equal(enabled("core.versionHistory",c),["owner","collaborative"].includes(name));
});
for(const key of ["dirty","conflict","saving"])test(key+" blocks stale operations",()=>{
 for(const id of ["page.delete","page.duplicate","core.versionHistory"])assert(!enabled(id,{[key]:true}));
});
test("no row navigation during a save",()=>{
 for(const id of ["page.open","page.copySource","core.share","page.toc"])assert(!enabled(id,{saving:true,isCurrent:false},"tree"),id);
});
test("Markdown word counts",()=>{
 for(const [s,n] of [["",0],["한글 문서입니다",2],["---\na: b\n---\n한글\tEnglish\r\n세 번째",4],["\x60\x60\x60js\nlet a\n\x60\x60\x60",0]])assert.equal(countMarkdownStats(s).words,n);
});
