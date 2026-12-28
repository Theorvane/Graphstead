import {navigationFixture} from "./navigation-fixture.mjs";
// Synthetic requests only. Run from repository root with playwright-core on NODE_PATH.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {existsSync} from "node:fs";
import {join,basename} from "node:path";
const {chromium}=createRequire(import.meta.url)("playwright-core");
const browser=await chromium.launch({channel:"chrome",headless:true});
const dist=process.argv[2]||"frontend/dist";
const exact="\uFEFF한글\r\n😀\r끝  \n";
async function scenario(width,mode){
 const page=await browser.newPage({locale:mode==="ko"?"ko-KR":"en-US",viewport:{width,height:width===390?844:900}});
 page.setDefaultTimeout(1800);
 const writes=[],errors=[],role=mode==="viewer"?"viewer":"owner";
 page.on("pageerror",e=>errors.push(e.message));
 await page.addInitScript(()=>{
  Object.defineProperty(navigator,"platform",{value:"MacIntel"});
  Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>{if(window.deny)throw Error("denied");window.copied=s}}});
 });
 const note=id=>({id,workspace_id:mode==="foreign"?"other":"w",title:"Page "+id,body:"문서 "+id,rev:2,indexed:2,updated:id==="a"?"2026-01-01T00:00:00Z":"invalid"});
 let retry=false;
 const navMock=navigationFixture();
 await page.route("**/*",async route=>{
  if(new URL(route.request().url()).pathname==="/api/workspace/me/navigation")return navMock.serve(route);
  const req=route.request(),path=new URL(req.url()).pathname,k=path.slice(4);
  if(path==="/")return route.fulfill({path:"app/static/index.html"});
  if(path.startsWith("/static/")){const f=join(dist,basename(path));return route.fulfill({path:existsSync(f)?f:join("app",path)})}
  if(req.method()!=="GET"&&!k.startsWith("/preview"))writes.push([req.method(),k]);
  const data={"/session":{csrf:"fixture",workspace_id:"w",role,user:{id:"u",display_name:"User"}},"/workspaces":[{id:"w",role,name:"Alpha"}],"/notes":[note("a"),note("b")],"/graph":{nodes:[],edges:[]},"/status":{jobs:[],indexed:2,total:2},"/organization/settings":{enabled:false},"/setup/status":{enabled:false},"/preview-blocks":{html:["<p>Body</p>"]}};
  for(const id of ["a","b"]){
   const base="/notes/"+id;
   data[base]=note(id);
   data[base+"/annotations"]={manual:{tags:[],categories:[],related:[]},related:[],derived:null};
   data[base+"/permissions"]={id,read:true,write:role==="owner",admin:role==="owner"&&mode!=="foreign",restricted:false,parent_id:null,grants:[]};
   if(k===base+"/permissions"&&["failed","permPalette"].includes(mode)&&!retry){await new Promise(r=>setTimeout(r,450));return route.fulfill({status:503,json:{detail:"Unavailable"}})}
  }
  return route.fulfill({json:data[k]??[]});
 });
 const l=s=>page.locator(s),header=l('[aria-label="Page menu"],[aria-label="문서 메뉴"]').first(),input=l(".page-actions-search"),footer=l(".page-actions-footer");
 const opt=id=>l('[role=option][id$="'+id+'"]');
 const open=async()=>{await header.click();await input.waitFor()};
 const palette=async q=>{await page.keyboard.press("Control+p");await l(".palette-input").fill(">"+q)};
 const copy=()=>page.evaluate(()=>window.copied);
 const shortcut=opts=>page.evaluate(opts=>!document.body.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,metaKey:true,...opts})),opts);
 try{
  await page.goto("https://example.invalid/?workspace=w&note=a");
  await l("#note-title").waitFor();
  if(mode==="keys"||mode==="failedKeys"){
   for(const key of ["l","d"])assert.equal(await shortcut({key}),false);
   if(mode==="failedKeys")assert.equal(await shortcut({key:"p",shiftKey:true,cancelable:false}),false);
   else assert(await shortcut({key:"p",shiftKey:true}));
   await page.waitForTimeout(120);await l(".move-panel").waitFor({state:mode==="keys"?"visible":"hidden"});
  }else if(mode==="palette"){
   await palette("원문");await l(".palette-input").press("Enter");assert.equal(await copy(),"문서 a");
   await palette("Create new page");await l(".palette-input").press("Enter");await open();assert.match(await footer.innerText(),/Unsaved draft/);
  }else if(mode==="stalePin"){
   await open();await opt("page.pin").click();await palette("favorite");await l(".palette-list").getByText("Remove from favorites").waitFor();
  }else if(mode==="permPalette"){
   await open();await l(".page-actions-perm-error").waitFor();await input.press("Escape");await palette("duplicate");assert.equal(await l(".palette-item").count(),0);
  }else if(mode==="tree"){
   if(width===390)await l("[data-sidebar-toggle=true]:visible").first().click();
   await l('.row-action[aria-describedby$="-page-b"]:visible').first().click();
   assert.match(await footer.innerText(),/unknown/);await opt("page.copySource").click();
   await page.waitForFunction(()=>document.querySelector("#note-title").value==="Page b");
   await input.waitFor();assert.equal(await copy(),undefined);
   assert.match(await input.getAttribute("aria-activedescendant"),/copySource$/);
   await input.press("Enter");assert.equal(await copy(),"문서 b");
  }else{
   await open();
   if(mode==="failed"){
    assert.equal(await opt("page.delete").getAttribute("aria-disabled"),"true");
    await l(".page-actions-perm-error").waitFor();retry=true;await l(".page-actions-perm-error button").click();
    await l('[id$="page.delete"][aria-disabled=false]').waitFor();
   }else if(["viewer","foreign"].includes(mode)){
    await page.waitForTimeout(180);
    for(const id of ["page.delete","page.move","page.duplicate","core.versionHistory"])assert.equal(await opt(id).count(),0,id);
    await opt("page.copySource").click();assert.equal(await copy(),"문서 a");
   }else if(mode==="copy"){
    for(const value of [exact,""]){
     await page.evaluate(v=>window.wikiFlushBlock=()=>v,value);
     await opt("page.copySource").click();assert.equal(await copy(),value);await open();
    }
    await page.evaluate(()=>window.deny=true);await opt("page.copySource").click();await l("#toast").getByText(/Could not copy/).waitFor();
   }else if(mode==="dirty"){
    await page.evaluate(()=>window.wikiFlushBlock=()=>"uncommitted");
    await page.waitForTimeout(250); if(await opt("page.duplicate").getAttribute("aria-disabled")==="false")await opt("page.duplicate").click();await page.waitForTimeout(150);
   }else if(mode==="ime"){
    await input.fill("원문");await input.dispatchEvent("compositionstart");await input.press("Enter");await input.press("Escape");
    assert(await input.isVisible());assert.equal(await copy(),undefined);await input.dispatchEvent("compositionend");
   }else{
    assert(await input.evaluate(e=>e===document.activeElement));
    assert.match(await footer.innerText(),/2026/);assert.match(await footer.innerText(),/Words · 2|2어절/);
    const box=await l(".page-actions-dialog").boundingBox();
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
    assert(await l(".page-actions-dialog").evaluate(e=>e.scrollWidth<=e.clientWidth));
    if(width===390)assert(Math.abs(box.y+box.height-844)<2,JSON.stringify(box));
    const sw=l(".page-actions-styles .switch").first(),old=await sw.getAttribute("aria-checked");await sw.click();assert.notEqual(await sw.getAttribute("aria-checked"),old);
    await input.fill("copy");await input.press("ArrowDown");assert.match(await input.getAttribute("aria-activedescendant"),/copySource$/);
    await input.press("ArrowUp");await input.press("Escape");await page.waitForTimeout(120);assert(await header.evaluate(e=>e===document.activeElement));
    await open();await input.fill(mode==="ko"?"outline":"목차");await input.press("Enter");await l(".toc:visible").first().waitFor();assert.equal(overflow,0,"document overflow");
   }
  }
  assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);console.log("PASS",width,mode);
 }catch(e){console.log("FAIL",width,mode,errors,writes,e.stack.slice(0,340));process.exitCode=1}
 finally{await page.close()}
}
try{for(const width of [1280,390])for(const mode of ["owner","ko","ime","copy","viewer","foreign","tree","palette","failed","keys","failedKeys","dirty","stalePin","permPalette"])await scenario(width,mode)}
finally{await browser.close()}
