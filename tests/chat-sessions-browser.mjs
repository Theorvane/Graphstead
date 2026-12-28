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
  let failRun = false, heldRecovery = null, failedRunBody = null, heldDetail = null, heldDiscard = null, failDetailSid = null, failRecoverStatus = null, recoverCalls = 0;
  const discardBodies = [];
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
        recoverCalls++;
        if(failRecoverStatus) return route.fulfill({status:failRecoverStatus,json:{detail:"Agent settings changed"}});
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
      if(k.endsWith("/pending/discard")){
        discardBodies.push({path:k,body:req.postDataJSON()});
        if(heldDiscard){
          const held=heldDiscard;heldDiscard=null;
          held.started();
          await held.release;
        }
      }
      if(failDetailSid&&req.method()==="GET"&&k===`/agent/sessions/${failDetailSid}`){
        failDetailSid=null;
        return route.fulfill({status:503,json:{detail:"chat_unavailable"}});
      }
      if(heldDetail&&req.method()==="GET"&&k===`/agent/sessions/${heldDetail.sid}`){
        const held=heldDetail;heldDetail=null;
        held.started();
        await held.release;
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
    let detailStarted, releaseDetail;
    const detailHeld=new Promise(r=>{detailStarted=r});
    const detailGate=new Promise(r=>{releaseDetail=r});
    heldDetail={sid:sessionA,started:()=>detailStarted(),release:detailGate};
    await recoveryNotice.locator("button").first().click();
    await started;
    await open();
    await page.locator(".chat-session-row").filter({hasText:"Alpha session"}).locator(".chat-session-main").click();
    await close();
    await detailHeld;
    releaseRecovery();
    assert.equal((await recoverResponse).status(),200);
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),sessionB);
    assert(await page.evaluate(key=>sessionStorage.getItem(key)!==null,pendingKey));
    assert.equal(await page.getByText("Recovered response",{exact:true}).count(),0);
    releaseDetail();
    await page.getByText("Answer 3",{exact:true}).first().waitFor();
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
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    failRun=true;
    await l(".agent-composer-input:visible").fill("Pending to discard");
    await l(".agent-send-btn:visible").click();
    const discardNotice=l(".chat-pending-recovery");
    await discardNotice.waitFor();
    const sessionD=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(sessionD&&sessionD!==sessionA);
    const discardKey=`gs:chat:pending:v1:admin:w:${sessionD}`;
    assert(await page.evaluate(key=>sessionStorage.getItem(key)!==null,discardKey));
    let discardStarted, releaseDiscard;
    const discardHeld=new Promise(r=>{discardStarted=r});
    const discardGate=new Promise(r=>{releaseDiscard=r});
    heldDiscard={started:()=>discardStarted(),release:discardGate};
    const discardResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/pending/discard"));
    await discardNotice.locator("button").nth(1).click();
    await discardHeld;
    assert(await page.evaluate(key=>sessionStorage.getItem(key)!==null,discardKey));
    assert.equal(discardBodies.length,1);
    assert.equal(discardBodies[0].path,`/agent/sessions/${sessionD}/pending/discard`);
    const discardPendingBody=JSON.parse(await page.evaluate(key=>sessionStorage.getItem(key),discardKey));
    assert.equal(discardBodies[0].body.turn_id,discardPendingBody.id);
    assert.equal(discardBodies[0].body.expected_session_rev,discardPendingBody.rev);
    releaseDiscard();
    const discardResult=await discardResponse;
    assert.equal(discardResult.status(),200);
    assert.equal((await discardResult.json()).outcome,"no_commit");
    await page.waitForFunction(key=>sessionStorage.getItem(key)===null,discardKey);
    await discardNotice.waitFor({state:"hidden"});
    assert.equal(await page.getByText("Pending to discard",{exact:true}).count(),0);
    const expiredText=ko?"이 대화는 만료되었거나 삭제되었습니다.":"This conversation expired or was deleted.";
    assert.equal(await page.getByText(expiredText,{exact:true}).count(),0);
    failRun=false;
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    await send("Server pending source",6);
    const serverPendingSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(serverPendingSid&&serverPendingSid!==sessionD);
    const serverEntry=chats.all.get(serverPendingSid);
    assert(serverEntry);
    const pendingTurnId=await page.evaluate(()=>crypto.randomUUID());
    serverEntry.pending={turn_id:pendingTurnId,expected_session_rev:serverEntry.session.rev,status:"pending_projection"};
    await page.evaluate(()=>sessionStorage.clear());
    await page.reload();
    await openAI();
    const serverNotice=l(".chat-pending-recovery:visible");
    await serverNotice.waitFor();
    const serverPendingKey=`gs:chat:pending:v1:admin:w:${serverPendingSid}`;
    assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),serverPendingKey),null);
    assert.equal(await serverNotice.locator("button").count(),2);
    const beforeServerDiscard=discardBodies.length;
    const serverDiscardResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/pending/discard"));
    await serverNotice.locator("button").last().click();
    assert.equal((await serverDiscardResponse).status(),200);
    assert.equal(discardBodies.length,beforeServerDiscard+1);
    assert.equal(discardBodies.at(-1).body.turn_id,pendingTurnId);
    assert.equal(discardBodies.at(-1).body.expected_session_rev,serverEntry.session.rev);
    await serverNotice.waitFor({state:"hidden"});
    assert.equal(serverEntry.pending,null);
    assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),serverPendingKey),null);
    const legacyTurnId=await page.evaluate(()=>crypto.randomUUID());
    serverEntry.pending={turn_id:legacyTurnId,expected_session_rev:serverEntry.session.rev,status:"legacy"};
    await page.reload();
    await openAI();
    const legacyNotice=l(".chat-pending-recovery:visible");
    await legacyNotice.waitFor();
    assert.equal(await legacyNotice.locator("button").count(),1);
    const legacyDiscardResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/pending/discard"));
    await legacyNotice.locator("button").click();
    assert.equal((await legacyDiscardResponse).status(),200);
    await legacyNotice.waitFor({state:"hidden"});
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    failRun=true;
    await l(".agent-composer-input:visible").fill("Switch pending B");
    await l(".agent-send-btn:visible").click();
    const switchNotice=l(".chat-pending-recovery:visible");
    await switchNotice.waitFor();
    const switchSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(switchSid&&switchSid!==serverPendingSid);
    const switchKey=`gs:chat:pending:v1:admin:w:${switchSid}`;
    assert(await page.evaluate(key=>sessionStorage.getItem(key)!==null,switchKey));
    failDetailSid=serverPendingSid;
    await open();
    await page.locator(".chat-session-row").filter({hasText:"Server pending source"}).locator(".chat-session-main").click();
    await close();
    await switchNotice.waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),switchSid);
    assert(await page.evaluate(key=>sessionStorage.getItem(key)!==null,switchKey));
    const switchPendingBody=JSON.parse(await page.evaluate(key=>sessionStorage.getItem(key),switchKey));
    const switchDiscardResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/pending/discard"));
    await switchNotice.locator("button").last().click();
    assert.equal((await switchDiscardResponse).status(),200);
    assert.equal(discardBodies.at(-1).body.turn_id,switchPendingBody.id);
    assert.equal(discardBodies.at(-1).body.expected_session_rev,switchPendingBody.rev);
    await page.waitForFunction(key=>sessionStorage.getItem(key)===null,switchKey);
    await switchNotice.waitFor({state:"hidden"});
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),switchSid);
    assert.equal(await page.getByText(expiredText,{exact:true}).count(),0);
    failRun=false;
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    failRun=true;
    await l(".agent-composer-input:visible").fill("Divergent pending B");
    await l(".agent-send-btn:visible").click();
    const divergentNotice=l(".chat-pending-recovery:visible");
    await divergentNotice.waitFor();
    const divergentSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(divergentSid&&divergentSid!==switchSid);
    const divergentKey=`gs:chat:pending:v1:admin:w:${divergentSid}`;
    assert(await page.evaluate(k=>sessionStorage.getItem(k)!==null,divergentKey));
    failRun=false;
    const runsBeforeDivergent=runs.length;
    const recoversBeforeDivergent=recoverCalls;
    let divergentDetailStarted, releaseDivergentDetail;
    const divergentDetailHeld=new Promise(r=>{divergentDetailStarted=r});
    const divergentDetailGate=new Promise(r=>{releaseDivergentDetail=r});
    heldDetail={sid:serverPendingSid,started:()=>divergentDetailStarted(),release:divergentDetailGate};
    await open();
    await page.locator(".chat-session-row").filter({hasText:"Server pending source"}).locator(".chat-session-main").click();
    await close();
    await divergentDetailHeld;
    const divergentInput=l(".agent-composer-input:visible");
    await divergentInput.fill("Draft while switching");
    await divergentInput.press("Enter");
    await page.waitForTimeout(180);
    assert.equal(await divergentInput.inputValue(),"Draft while switching");
    await l(".agent-send-btn:visible").click();
    await page.waitForTimeout(180);
    assert.equal(await divergentInput.inputValue(),"Draft while switching");
    assert.equal(runs.length,runsBeforeDivergent);
    assert.equal(recoverCalls,recoversBeforeDivergent);
    assert(await page.evaluate(k=>sessionStorage.getItem(k)!==null,divergentKey));
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),divergentSid);
    releaseDivergentDetail();
    await page.getByText("Answer 6",{exact:true}).first().waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),serverPendingSid);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Draft while switching");
    assert.equal(await page.getByText("Recovered response",{exact:true}).count(),0);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    await send("Lost ack source",7);
    const lostSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(lostSid&&lostSid!==serverPendingSid);
    const lostEntry=chats.all.get(lostSid);
    assert(lostEntry&&lostEntry.session.rev===2&&lostEntry.messages.length===2);
    const lostTid=await page.evaluate(()=>crypto.randomUUID());
    for(const message of lostEntry.messages) message.turn_id=lostTid;
    lostEntry.pending={turn_id:lostTid,expected_session_rev:1,status:"pending_projection"};
    await page.evaluate(()=>sessionStorage.clear());
    await page.reload();
    await openAI();
    const lostNotice=l(".chat-pending-recovery:visible");
    await lostNotice.waitFor();
    const lostKey=`gs:chat:pending:v1:admin:w:${lostSid}`;
    assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),lostKey),null);
    failRecoverStatus=409;
    await l(".agent-composer-input:visible").fill("Lost ack draft");
    const lostRecoverResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
    await l(".agent-send-btn:visible").click();
    const lostRecover=await lostRecoverResponse;
    assert.equal(lostRecover.status(),409);
    assert.equal(lostRecover.request().postDataJSON().turn_id,lostTid);
    assert.equal(lostRecover.request().postDataJSON().expected_session_rev,1);
    await page.waitForTimeout(200);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Lost ack draft");
    assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),lostKey),null);
    assert.equal(runs.length,runsBeforeDivergent+1);
    assert(await lostNotice.isVisible());
    failRecoverStatus=null;
    const lostDiscardResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/pending/discard"));
    await lostNotice.locator("button").last().click();
    const lostDiscard=await lostDiscardResponse;
    assert.equal(lostDiscard.status(),200);
    assert.equal((await lostDiscard.json()).outcome,"already_applied");
    await lostNotice.waitFor({state:"hidden"});
    assert.equal(lostEntry.pending,null);
    assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),lostKey),null);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Lost ack draft");
    assert.equal(runs.length,runsBeforeDivergent+1);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    await send("Legacy source",8);
    const legacySid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(legacySid&&legacySid!==lostSid);
    const legacyEntry=chats.all.get(legacySid);
    assert(legacyEntry&&legacyEntry.session.rev===2);
    const serverLegacyTid=await page.evaluate(()=>crypto.randomUUID());
    legacyEntry.pending={turn_id:serverLegacyTid,expected_session_rev:legacyEntry.session.rev,status:"legacy"};
    await page.evaluate(()=>sessionStorage.clear());
    await page.reload();
    await openAI();
    const legacyBanner=l(".chat-pending-recovery:visible");
    await legacyBanner.waitFor();
    assert.equal(await legacyBanner.locator("button").count(),1);
    const runsBeforeLegacy=runs.length;
    const recoversBeforeLegacy=recoverCalls;
    await l(".agent-composer-input:visible").fill("Legacy draft");
    await l(".agent-send-btn:visible").click();
    await page.waitForTimeout(250);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Legacy draft");
    assert.equal(runs.length,runsBeforeLegacy);
    assert.equal(recoverCalls,recoversBeforeLegacy);
    const legacyKey=`gs:chat:pending:v1:admin:w:${legacySid}`;
    assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),legacyKey),null);
    assert(await legacyBanner.isVisible());
    assert.equal(legacyEntry.pending.turn_id,serverLegacyTid);
    assert.deepEqual(errors,[]);
    console.log("PASS",width,ko?"ko":"en");
  }catch(e){console.error(width,ko,e.message,errors,(await page.locator("body").innerText()).slice(-300));process.exitCode=1}
  finally{await page.close()}
}
try{for(const width of [1280,390]) for(const ko of [true,false]) await check(width,ko)}
finally{await browser.close()}
