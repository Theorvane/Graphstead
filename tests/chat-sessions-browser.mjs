import {chatFixture} from "./chat-fixture.mjs";
import { createRequire } from "node:module";
import { join, basename } from "node:path";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { navigationFixture } from "./navigation-fixture.mjs";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const browser = await chromium.launch({ channel: "chrome", headless: true });
async function check(width, ko) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript(theme=>localStorage.setItem("wiki-theme",theme),ko?"light":"dark");
  page.setDefaultTimeout(5500);
  const errors = [], nav = navigationFixture(), runs = [];
  let failRun = false, heldRecovery = null, failedRunBody = null;
  const notes = ["a","b"].map(id => ({id, title:"Page "+id, body:"Fixture", rev:1, workspace_id:"w"}));
  const data = {
    "/session": {csrf:"fixture", workspace_id:"w",role:"owner",user:{id:"admin",display_name:"User",is_admin:true}},
    "/workspaces":[{id:"w",role:"owner",name:"Alpha"}],
    "/notes":notes, "/notes/a":notes[0], "/notes/b":notes[1],
    "/graph":{nodes:[],edges:[]}, "/status":{jobs:[],indexed:0,total:0},
    "/organization/settings":{enabled:false}, "/setup/status":{enabled:false},
    "/agent/settings":{enabled:true,config_id:"cfg",base_url:"https://fixture.invalid",model:"one",reasoning_effort:null,has_api_key:true},
    "/agent/models":{models:["one"],items:[{id:"one",label:"One",efforts:[],default_effort:null}]},
  };
  page.on("pageerror", e=>errors.push(e.message));
  const chats=chatFixture();
  await page.route("**/*",async route=>{
    const req=route.request(), path=new URL(req.url()).pathname,k=path.slice(4);
    if(k.startsWith("/agent/sessions")){
      if(k.endsWith("/recover")){
        if(heldRecovery){
          const held=heldRecovery;heldRecovery=null;
          held.started();
          await held.release;
        }
        if(failedRunBody){
          chats.append(failedRunBody,"Recovered response");
          failedRunBody=null;
        }
      }
      return chats.serve(route);
    }
    if(path==="/") return route.fulfill({path:"app/static/index.html"});
    if(path.startsWith("/static/")){
      const f=join(process.argv[2],basename(path));
      return route.fulfill({path:existsSync(f)?f:join("app",path)});
    }
    if(k==="/workspace/me/navigation") return nav.serve(route);
    if(k.endsWith("/annotations")) return route.fulfill({json:{manual:{tags:[],categories:[],related:[]},related:[],derived:null}});
    if(k==="/preview-blocks") return route.fulfill({json:{html:["<p>Fixture</p>"]}});
    if(k.endsWith("/permissions")) return route.fulfill({json:{read:true,write:true,admin:true,parent_id:null,restricted:false,grants:[]}});
    if(k==="/agent/run"){
      const body=req.postDataJSON(), chat=body.scope==="chat";
      if(failRun){
        failedRunBody=body;
        return route.fulfill({status:503,json:{detail:"chat_unavailable"}});
      }
      runs.push(body);
      const appended=chats.append(body,"Answer "+runs.length);
      return route.fulfill({json:{
        ...appended,answer:appended.answer,mode:"llm_rag",action:"ask",replace_allowed:false,
        suggested_links:[],tasks:[],source_truncated:false,insertable_markdown:"Result",suggested_title:"",
        citations:chat?[]:[{id:"b",title:"Page b",revision:1,anchor:"",snippet:"x",heading:"Page b"}],
        steps:chat?[]:[{tool:"list_notes",label:"List",detail:"2",status:"done"},
          {tool:"read_note",label:"Read",detail:"unavailable",status:"error"}],
      }});
    }
    return route.fulfill({json:data[k]??[]});
  });
  const l=s=>page.locator(s).first();
  try {
    const openAI=async()=>{await page.goto("https://example.invalid/?workspace=w&note=a");
    await l("#note-title").waitFor();
    if(width===390) await l("[data-sidebar-toggle=true]:visible").click();
    await page.locator(".nav-quick-item:visible").getByText(ko?"AI 에이전트":"AI agent",{exact:true}).click();
    await l(".agent-composer-model:visible").getByText("One",{exact:true}).waitFor();
    };
    const menu=l(".chat-sessions-pop"), row=l(".chat-session-row"), input=l(".chat-session-rename-input");
    const open=async()=>{
      if(!await menu.isVisible())await l('[aria-label="'+(ko?"대화 세션":"Chat sessions")+'"]:visible').click();
      await row.waitFor();
    };
    const close=async()=>{if(await menu.isVisible())await page.keyboard.press("Escape");await menu.waitFor({state:"hidden"})};
    const send=async(text,n)=>{
      await l(".agent-composer-input:visible").fill(text);
      await l(".agent-send-btn:visible").click();
      await page.getByText("Answer "+n,{exact:true}).first().waitFor();
    };
    await openAI();
    assert.equal(chats.all.size,0);
    await send("Private one",1);
    assert.equal(chats.all.size,1);
    const first=runs[0].session_id;
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),first);
    await page.reload();
    await openAI();
    await page.getByText("Answer 1",{exact:true}).first().waitFor();
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    await send("Private two",2);
    assert.notEqual(runs[1].session_id,first);
    await open();
    await page.locator(".chat-session-main").filter({hasText:"Private one"}).click();
    await close();
    await page.getByText("Answer 1",{exact:true}).first().waitFor();
    assert.equal(await page.getByText("Answer 2",{exact:true}).count(),0);
    await open();
    await page.waitForTimeout(180);
    if(process.argv[3])await menu.screenshot({path:join(process.argv[3],"sessions-"+(ko?"":"dark-")+width+".png")});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert(await menu.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    const edit=page.locator(".chat-session-row.is-active .chat-session-actions button").first();
    await edit.click();
    await input.fill("Renamed");
    await input.dispatchEvent("keydown",{key:"Enter",isComposing:true});
    assert.equal(chats.all.get(first).session.title,"Private one");
    await input.press("Escape");
    await input.waitFor({state:"hidden"});
    await open();
    await edit.click();
    await input.fill("Renamed");
    await input.press("Enter");
    await menu.getByText("Renamed",{exact:true}).waitFor();
    assert(!/Private one|Private two|Answer [12]|Renamed/.test(await page.evaluate(()=>JSON.stringify(localStorage))));
    const del=l(".chat-session-row.is-active .del");
    page.once("dialog",d=>d.dismiss());
    await del.click();
    assert.equal(chats.all.size,2);
    page.once("dialog",d=>d.accept());
    const deletion=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(first));
    await del.click();
    assert.equal((await deletion).status(),204);
    assert.equal(chats.all.size,1);
    await menu.getByText("Renamed",{exact:true}).waitFor({state:"hidden",timeout:1500});
    assert.equal(chats.all.size,1);
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    await send("Alpha session",3);
    const sessionA=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(sessionA);
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    failRun=true;
    await l(".agent-composer-input:visible").fill("Beta session");
    await l(".agent-send-btn:visible").click();
    const recoveryNotice=l(".chat-pending-recovery");
    await recoveryNotice.waitFor();
    const sessionB=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(sessionB&&sessionB!==sessionA);
    const pendingKey=`gs:chat:pending:v1:admin:w:${sessionB}`;
    assert(await page.evaluate(key=>sessionStorage.getItem(key)!==null,pendingKey));
    let recoverStarted, releaseRecovery;
    const started=new Promise(r=>{recoverStarted=r});
    const gate=new Promise(r=>{releaseRecovery=r});
    heldRecovery={started:()=>recoverStarted(),release:gate};
    const recoverResponse=page.waitForResponse(r=>r.request().method()==="POST"&&r.url().endsWith("/recover"));
    await recoveryNotice.locator("button").first().click();
    await started;
    await open();
    await page.locator(".chat-session-row").filter({hasText:"Alpha session"}).locator(".chat-session-main").click();
    await close();
    await page.getByText("Answer 3",{exact:true}).first().waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),sessionA);
    releaseRecovery();
    assert.equal((await recoverResponse).status(),200);
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),sessionA);
    assert.equal(await page.locator(".chat-toolbar .chat-title:visible").innerText(),"Alpha session");
    assert.equal(await page.getByText("Recovered response",{exact:true}).count(),0);
    assert(await page.evaluate(key=>sessionStorage.getItem(key)!==null,pendingKey));
    failRun=false;
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    await send("Automatic seed",4);
    failRun=true;
    await l(".agent-composer-input:visible").fill("Failed pending prompt");
    await l(".agent-send-btn:visible").click();
    await l(".chat-pending-recovery:visible").waitFor();
    assert.equal(runs.length,4);
    failRun=false;
    const runsBeforeFollowUp=runs.length;
    await l(".agent-composer-input:visible").fill("Follow-up prompt");
    await l(".agent-send-btn:visible").click();
    await page.getByText("Recovered response",{exact:true}).first().waitFor();
    await page.getByText("Answer 5",{exact:true}).first().waitFor();
    assert.equal(runs.length,runsBeforeFollowUp+1);
    assert.equal(runs.at(-1).prompt,"Follow-up prompt");
    assert.equal(runs.at(-1).expected_session_rev,3);
    assert.deepEqual(errors,[]);
    console.log("PASS",width,ko?"ko":"en");
  }catch(e){console.error(width,ko,e.message,errors,(await page.locator("body").innerText()).slice(-300));process.exitCode=1}
  finally{await page.close()}
}
try{for(const width of [1280,390]) for(const ko of [true,false]) await check(width,ko)}
finally{await browser.close()}
