import {chatFixture} from "./chat-fixture.mjs";
import {createRequire} from "node:module";
import {existsSync} from "node:fs";
import {join,basename} from "node:path";
import assert from "node:assert/strict";
import {navigationFixture} from "./navigation-fixture.mjs";
const {chromium}=createRequire(import.meta.url)("playwright-core");
const dist=process.argv[2]||"frontend/dist";
export async function suite(cases){
 const browser=await chromium.launch({channel:"chrome",headless:true});
 try{
 for(const width of [1280,390])for(const [name,run] of Object.entries(cases)){
  if(process.env.NAV_CASES&&!process.env.NAV_CASES.split(",").includes(name))continue;
  const page=await browser.newPage({locale:"en-US",viewport:{width,height:width===390?844:900}});
  page.setDefaultTimeout(1600);
  const ids=[..."abcdefg"],role=["viewer","editor","foreign"].includes(name)?name==="editor"?"editor":"viewer":"owner";
  const wid=name==="legacy"?"00000000-0000-0000-0000-000000000001":"w";
  const note=id=>({id,workspace_id:name==="foreign"?"other":wid,title:"Page "+id,body:"Test",rev:2,indexed:2,updated:"2026-01-01T00:00:00Z"});
  const nav=navigationFixture({recent_note_ids:ids,landing_note_id:"b"});
  const writes=[],errors=[],gets=[];
  const l=s=>page.locator(s);
  page.on("pageerror",e=>errors.push(e.message));
  const chats=chatFixture();
  await page.route("**/*",async route=>{
   const req=route.request(),path=new URL(req.url()).pathname,k=path.slice(4);
   if(k.startsWith("/agent/sessions"))return chats.serve(route);
    if(path==="/"||path.startsWith("/s/"))return route.fulfill({path:"app/static/index.html"});
   if(path.startsWith("/static/")){const f=join(dist,basename(path));return route.fulfill({path:existsSync(f)?f:join("app",path)})}
   if(k==="/workspace/me/navigation"){
    if(name==="clearRace"&&req.method()==="PUT"&&req.postDataJSON().visit_note_id)
     await new Promise(r=>setTimeout(r,1000));
    return nav.serve(route);
   }
   if(req.method()==="GET")gets.push(k);else if(!k.startsWith("/preview"))writes.push(k);
   const data={"/session":{csrf:"fixture",workspace_id:wid,role,user:{id:"u",display_name:"User",is_admin:["global","legacy","codex"].includes(name)}},"/workspaces":[{id:wid,role,name:"Alpha"}],"/notes":ids.map(note),"/graph":{nodes:[],edges:[]},"/status":{jobs:[],indexed:2,total:2},"/organization/settings":{enabled:false},"/setup/status":{enabled:false},"/preview-blocks":{html:["<p>Body</p>"]},"/agent/settings":{enabled:false,provider_id:null,config_id:null,base_url:"",model:"",has_api_key:false,reasoning_effort:null,providers:[]},"/agent/models":{config_id:null,groups:[]},"/agent/desktop-status":{running:true,connected:false,pending:false}};
   for(const id of ids){
    const base="/notes/"+id;
    data[base]=note(id);
    data[base+"/annotations"]={manual:{tags:[],categories:[],related:[]},related:[],derived:null};
    data[base+"/permissions"]={id,read:true,write:role!=="viewer",admin:role==="owner",restricted:false,parent_id:null,grants:[]};
    data[base+"/versions"]={id,current_rev:2,items:[],next_before_rev:null,collaborative:false};
   }
   if(k.startsWith("/public/share/"))data[k]={kind:"invite",scope_type:"note",note_title:"Invite",workspace_name:"Alpha",role:"viewer",expires:null};
   return route.fulfill({json:data[k]??[]});
  });
  async function side(){if(width===390&&!await l(".drawer").isVisible())await l("[data-sidebar-toggle=true]:visible").first().click()}
  const input=l(".settings-search-input");
  async function settings(){await side();await l('.account:visible').first().click();const menu=l('.pop.account-menu');await menu.waitFor();await menu.locator('[role="menuitem"]').filter({hasText:'Settings'}).click();await input.waitFor()}
  try{
   const suffix=name==="landing"?"/":name==="invite"?"/s/synthetic_example_12345":"/?workspace="+wid+"&note=a"+(name==="history"?"&history=1":"");
   await page.goto("https://example.invalid"+suffix);
   if(name!=="invite")await l("#note-title").waitFor();
   await run({page,l,side,nav,input,settings,gets,writes,width});
   assert.deepEqual(errors,[]);assert.deepEqual(writes,name==="logout"?["/logout"]:[]);
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"overflow");
   console.log("PASS",width,name);
  }catch(e){console.log("FAIL",width,name,"navigation GETs",nav.reads(),errors.slice(0,1),e.stack.slice(0,240));process.exitCode=1}
  finally{await page.close()}
 }
 }finally{await browser.close()}
}
