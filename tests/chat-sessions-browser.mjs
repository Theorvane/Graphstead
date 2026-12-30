import {chatFixture, heldAgentStream, appendHeldResult} from "./chat-fixture.mjs";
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
  const errors = [], nav = navigationFixture(), runs = [], attempts = [];
  let failRun = false, heldRecovery = null, failedRunBody = null, heldDetail = null, heldDiscard = null, failDetailSid = null, failDetailStatus = 503, failRecoverStatus = null, recoverCalls = 0;
  let postCommitFails = 0, delete404Sid = null, heldDelete = null, heldCreate = null;
  const discardBodies = [];
  const notes = ["a","b"].map(id => ({id, title:"Page "+id, body:"Fixture", rev:1, workspace_id:"w"}));
  const data = {
    "/session": {csrf:"fixture", workspace_id:"w",role:"owner",user:{id:"admin",display_name:"User",is_admin:true}},
    "/workspaces":[{id:"w",role:"owner",name:"Alpha"}],
    "/notes":notes, "/notes/a":notes[0], "/notes/b":notes[1],
    "/graph":{nodes:[],edges:[]}, "/status":{jobs:[],indexed:0,total:0},
    "/organization/settings":{enabled:false}, "/setup/status":{enabled:false},
    "/agent/settings":{enabled:true,provider_id:"p1",config_id:"cfg",base_url:"https://fixture.invalid",model:"one",reasoning_effort:null,has_api_key:true,providers:[{provider_id:"p1",provider_rev:"r1",kind:"custom",name:"Fixture",base_url:"https://fixture.invalid",has_api_key:true}]},
    "/agent/models":{config_id:"cfg",groups:[{provider_id:"p1",provider_rev:"r1",name:"Fixture",items:[{id:"one",label:"One",efforts:[],default_effort:null}],error:null}]},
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
      if(heldDetail&&req.method()==="GET"&&k===`/agent/sessions/${heldDetail.sid}`){
        const held=heldDetail;heldDetail=null;
        const snapshot=held.snapshot&&chats.all.get(held.sid);
        held.started();
        await held.release;
        if(snapshot)return route.fulfill({json:{session:snapshot.session,messages:snapshot.messages,pending_turn:snapshot.pending??null}});
      }
      if(failDetailSid&&req.method()==="GET"&&k===`/agent/sessions/${failDetailSid}`){
        failDetailSid=null;
        const status=failDetailStatus;
        failDetailStatus=503;
        return route.fulfill({status,json:{detail:status===404?"Not found":"chat_unavailable"}});
      }
      if(req.method()==="DELETE"){
        const sid=new URL(req.url()).pathname.split("/")[4];
        if(heldDelete&&heldDelete.sid===sid){
          const held=heldDelete;heldDelete=null;
          held.started();
          await held.release;
        }
        if(delete404Sid===sid){
          delete404Sid=null;
          chats.all.delete(sid);
          return route.fulfill({status:404,json:{detail:"Not found"}});
        }
      }
      if(req.method()==="POST"&&k==="/agent/sessions"&&heldCreate){
        const held=heldCreate;heldCreate=null;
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
      attempts.push(body);
      if(postCommitFails>0){
        postCommitFails--;
        chats.append(body,"Committed response "+attempts.length);
        chats.all.get(body.session_id).pending={
          turn_id:body.turn_id,expected_session_rev:body.expected_session_rev,status:"pending_projection"
        };
        return route.fulfill({status:503,json:{detail:"chat_unavailable"}});
      }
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
        steps:chat?[]:[{tool:"list_notes",label:"List",detail:"trace-"+runs.length,status:"done"},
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
    await l(".agent-composer-model:visible").getByText(/One/).waitFor();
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

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    postCommitFails=1;
    await l(".agent-composer-input:visible").fill("Committed retry");
    await l(".agent-send-btn:visible").click();
    await l(".chat-pending-recovery:visible").waitFor();
    const retrySid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(retrySid&&retrySid!==legacySid);
    const retryEntry=chats.all.get(retrySid);
    assert(retryEntry&&retryEntry.session.rev===2&&retryEntry.messages.length===2);
    const retryTurnId=attempts.at(-1).turn_id;
    assert.deepEqual(retryEntry.pending,{turn_id:retryTurnId,expected_session_rev:1,status:"pending_projection"});
    const retryKey=`gs:chat:pending:v1:admin:w:${retrySid}`;
    const retryLocal=JSON.parse(await page.evaluate(k=>sessionStorage.getItem(k),retryKey));
    assert(retryLocal&&retryLocal.id===retryTurnId&&retryLocal.rev===1);
    const firstCommittedAnswer="Committed response "+attempts.length;
    await page.reload();
    await openAI();
    await l(".chat-pending-recovery:visible").waitFor();
    await page.locator(".agent-stream").getByText(firstCommittedAnswer,{exact:true}).waitFor();
    const attemptsBeforeIdentical=attempts.length, runsBeforeIdentical=runs.length;
    await l(".agent-composer-input:visible").fill("Committed retry");
    await l(".agent-send-btn:visible").click();
    await page.waitForFunction(k=>sessionStorage.getItem(k)===null,retryKey);
    await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
    await page.waitForTimeout(180);
    assert.equal(attempts.length,attemptsBeforeIdentical);
    assert.equal(runs.length,runsBeforeIdentical);
    assert.equal(attempts.filter(b=>b.session_id===retrySid).length,1);
    assert.equal(runs.filter(b=>b.session_id===retrySid).length,0);
    assert.equal(retryEntry.session.rev,2);
    assert.equal(retryEntry.messages.length,2);
    assert.equal(retryEntry.pending,null);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"");
    assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:"Committed retry"}).count(),1);
    assert.equal(await page.locator(".agent-stream").getByText(firstCommittedAnswer,{exact:true}).count(),1);

    postCommitFails=1;
    await l(".agent-composer-input:visible").fill("Committed retry follow-up");
    await l(".agent-send-btn:visible").click();
    await l(".chat-pending-recovery:visible").waitFor();
    const secondCommittedAnswer="Committed response "+attempts.length;
    assert.equal(retryEntry.session.rev,3);
    assert.equal(retryEntry.messages.length,4);
    assert.equal(retryEntry.pending.turn_id,attempts.at(-1).turn_id);
    assert.equal(retryEntry.pending.expected_session_rev,2);
    const secondLocal=JSON.parse(await page.evaluate(k=>sessionStorage.getItem(k),retryKey));
    assert(secondLocal&&secondLocal.id===retryEntry.pending.turn_id&&secondLocal.rev===2);
    await page.reload();
    await openAI();
    await l(".chat-pending-recovery:visible").waitFor();
    await page.locator(".agent-stream").getByText(secondCommittedAnswer,{exact:true}).waitFor();
    const attemptsBeforeChanged=attempts.length, runsBeforeChanged=runs.length;
    const changedNextRun=runs.length+1;
    await l(".agent-composer-input:visible").fill("Different follow-up");
    await l(".agent-send-btn:visible").click();
    await page.getByText("Answer "+changedNextRun,{exact:true}).first().waitFor();
    await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
    assert.equal(attempts.length,attemptsBeforeChanged+1);
    assert.equal(attempts.filter(b=>b.session_id===retrySid).length,3);
    assert.equal(runs.length,runsBeforeChanged+1);
    assert.equal(runs.at(-1).prompt,"Different follow-up");
    assert.equal(runs.at(-1).expected_session_rev,3);
    assert.equal(runs.at(-1).turn_id!==retryTurnId,true);
    assert.equal(retryEntry.session.rev,4);
    assert.equal(retryEntry.messages.length,6);
    assert.equal(retryEntry.pending,null);
    assert.equal(await page.evaluate(k=>sessionStorage.getItem(k),retryKey),null);
    assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:"Committed retry follow-up"}).count(),1);
    assert.equal(await page.locator(".agent-stream").getByText(secondCommittedAnswer,{exact:true}).count(),1);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    const deleteClickRun=runs.length+1;
    await send("Delete click source",deleteClickRun);
    const deleteClickSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(deleteClickSid&&deleteClickSid!==retrySid);
    await open();
    page.once("dialog",d=>d.accept());
    const deleteClickResponse=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(deleteClickSid));
    await l(".chat-session-row.is-active .del").click();
    assert.equal((await deleteClickResponse).status(),204);
    await page.waitForFunction(()=>localStorage.getItem("gs:chat:active:admin:w")===null);
    assert.equal(chats.all.has(deleteClickSid),false);
    await close();
    await l(".agent-composer-input:visible").fill("After delete click");
    const afterDeleteClickRun=runs.length+1;
    await l(".agent-send-btn:visible").click();
    await page.getByText("Answer "+afterDeleteClickRun,{exact:true}).first().waitFor();
    assert.equal(runs.at(-1).prompt,"After delete click");
    const afterDeleteClickSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(afterDeleteClickSid&&afterDeleteClickSid!==deleteClickSid);
    assert.equal(runs.at(-1).session_id,afterDeleteClickSid);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    const deleteEnterRun=runs.length+1;
    await send("Delete enter source",deleteEnterRun);
    const deleteEnterSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(deleteEnterSid&&deleteEnterSid!==afterDeleteClickSid);
    await open();
    page.once("dialog",d=>d.accept());
    const deleteEnterResponse=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(deleteEnterSid));
    await l(".chat-session-row.is-active .del").click();
    assert.equal((await deleteEnterResponse).status(),204);
    await page.waitForFunction(()=>localStorage.getItem("gs:chat:active:admin:w")===null);
    assert.equal(chats.all.has(deleteEnterSid),false);
    await close();
    const deleteEnterInput=l(".agent-composer-input:visible");
    await deleteEnterInput.fill("After delete enter");
    const afterDeleteEnterRun=runs.length+1;
    await deleteEnterInput.press("Enter");
    await page.getByText("Answer "+afterDeleteEnterRun,{exact:true}).first().waitFor();
    assert.equal(runs.at(-1).prompt,"After delete enter");
    const afterDeleteEnterSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(afterDeleteEnterSid&&afterDeleteEnterSid!==deleteEnterSid);
    assert.equal(runs.at(-1).session_id,afterDeleteEnterSid);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    const delete404Run=runs.length+1;
    await send("Delete 404 source",delete404Run);
    const delete404TargetSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(delete404TargetSid&&delete404TargetSid!==afterDeleteEnterSid);
    await open();
    delete404Sid=delete404TargetSid;
    page.once("dialog",d=>d.accept());
    const delete404Response=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(delete404TargetSid));
    await l(".chat-session-row.is-active .del").click();
    assert.equal((await delete404Response).status(),404);
    await page.waitForFunction(()=>localStorage.getItem("gs:chat:active:admin:w")===null);
    assert.equal(delete404Sid,null);
    assert.equal(chats.all.has(delete404TargetSid),false);
    assert.equal(await page.locator(".chat-session-row").filter({hasText:"Delete 404 source"}).count(),0);
    await close();
    await l(".agent-composer-input:visible").fill("After delete 404");
    const afterDelete404Run=runs.length+1;
    await l(".agent-send-btn:visible").click();
    await page.getByText("Answer "+afterDelete404Run,{exact:true}).first().waitFor();
    assert.equal(runs.at(-1).prompt,"After delete 404");
    const afterDelete404Sid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(afterDelete404Sid&&afterDelete404Sid!==delete404TargetSid);
    assert.equal(runs.at(-1).session_id,afterDelete404Sid);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    const navTargetRun=runs.length+1;
    await send("Nav delete target",navTargetRun);
    const navTargetSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(navTargetSid&&navTargetSid!==afterDelete404Sid);
    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    const navSourceRun=runs.length+1;
    await send("Nav delete source",navSourceRun);
    const navSourceSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(navSourceSid&&navSourceSid!==navTargetSid);
    await open();
    page.once("dialog",d=>d.accept());
    let navDeleteStarted, releaseNavDelete;
    const navDeleteStartedP=new Promise(r=>{navDeleteStarted=r});
    const navDeleteGate=new Promise(r=>{releaseNavDelete=r});
    heldDelete={sid:navSourceSid,started:()=>navDeleteStarted(),release:navDeleteGate};
    const navDeleteResponse=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(navSourceSid));
    await l(".chat-session-row.is-active .del").click();
    await navDeleteStartedP;
    let navDetailStarted, releaseNavDetail;
    const navDetailStartedP=new Promise(r=>{navDetailStarted=r});
    const navDetailGate=new Promise(r=>{releaseNavDetail=r});
    heldDetail={sid:navTargetSid,started:()=>navDetailStarted(),release:navDetailGate};
    await page.locator(".chat-session-row").filter({hasText:"Nav delete target"}).locator(".chat-session-main").click();
    await navDetailStartedP;
    releaseNavDelete();
    assert.equal((await navDeleteResponse).status(),204);
    await page.waitForTimeout(150);
    assert.equal(chats.all.has(navSourceSid),false);
    releaseNavDetail();
    await page.getByText("Answer "+navTargetRun,{exact:true}).first().waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),navTargetSid);
    assert.equal(await l(".chat-toolbar .chat-title:visible").innerText(),"Nav delete target");
    assert.equal(await page.locator(".chat-session-row.is-active").getByText("Nav delete target",{exact:true}).count(),1);
    await close();
    const navFollowRun=runs.length+1;
    await l(".agent-composer-input:visible").fill("Nav target follow-up");
    await l(".agent-send-btn:visible").click();
    await page.getByText("Answer "+navFollowRun,{exact:true}).first().waitFor();
    assert.equal(runs.at(-1).session_id,navTargetSid);
    assert.equal(runs.at(-1).prompt,"Nav target follow-up");
    assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),navTargetSid);

    for(const [deleteStatus,getStatus] of [[204,503],[204,404],[404,503],[404,404]]){
      const tag=`${deleteStatus}-${getStatus}`;
      const targetLabel=`Fail target ${tag}`, sourceLabel=`Fail source ${tag}`;
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      const targetRun=runs.length+1;
      await send(targetLabel,targetRun);
      const targetSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(targetSid&&targetSid!==navTargetSid);
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      const sourceRun=runs.length+1;
      await send(sourceLabel,sourceRun);
      const sourceSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(sourceSid&&sourceSid!==targetSid);
      await open();
      if(deleteStatus===404) delete404Sid=sourceSid;
      page.once("dialog",d=>d.accept());
      let delStarted, releaseDel;
      const delStartedP=new Promise(r=>{delStarted=r});
      const delGate=new Promise(r=>{releaseDel=r});
      heldDelete={sid:sourceSid,started:()=>delStarted(),release:delGate};
      const delRespP=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(sourceSid));
      await l(".chat-session-row.is-active .del").click();
      await delStartedP;
      failDetailSid=targetSid;
      failDetailStatus=getStatus;
      let detStarted, releaseDet;
      const detStartedP=new Promise(r=>{detStarted=r});
      const detGate=new Promise(r=>{releaseDet=r});
      heldDetail={sid:targetSid,started:()=>detStarted(),release:detGate};
      const detRespP=page.waitForResponse(r=>r.request().method()==="GET"&&new URL(r.url()).pathname.endsWith(`/agent/sessions/${targetSid}`));
      await page.locator(".chat-session-row").filter({hasText:targetLabel}).locator(".chat-session-main").click();
      await detStartedP;
      releaseDel();
      assert.equal((await delRespP).status(),deleteStatus);
      assert.equal(delete404Sid,null);
      assert.equal(chats.all.has(sourceSid),false);
      await close();
      const draftLabel=`Fail new ${tag}`;
      await l(".agent-composer-input:visible").fill(draftLabel);
      releaseDet();
      assert.equal((await detRespP).status(),getStatus);
      assert.equal(failDetailSid,null);
      await page.waitForFunction(()=>document.querySelectorAll(".agent-stream .agent-msg-user").length===0);
      assert.equal(failDetailStatus,503);
      assert.equal(await l(".agent-composer-input:visible").inputValue(),draftLabel);
      const newRun=runs.length+1;
      await l(".agent-send-btn:visible").click();
      await page.getByText("Answer "+newRun,{exact:true}).first().waitFor();
      const newSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(newSid&&newSid!==sourceSid&&newSid!==targetSid);
      assert.equal(runs.at(-1).session_id,newSid);
      assert.equal(runs.at(-1).prompt,draftLabel);
      assert.equal(runs.at(-1).expected_session_rev,1);
      assert.equal(await l(".chat-toolbar .chat-title:visible").innerText(),draftLabel);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),1);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").innerText(),draftLabel);
      assert.equal(await page.locator(".agent-stream .agent-msg-assistant").count(),1);
      assert.equal(await page.locator(".agent-stream").getByText("Answer "+newRun,{exact:true}).count(),1);
      assert.equal(await page.locator(".agent-stream").getByText(sourceLabel,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream").getByText("Answer "+sourceRun,{exact:true}).count(),0);
    }

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    postCommitFails=1;
    await l(".agent-composer-input:visible").fill("Lost response prompt");
    await l(".agent-send-btn:visible").click();
    await l(".chat-pending-recovery:visible").waitFor();
    const lostReloadSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(lostReloadSid&&lostReloadSid!==navTargetSid);
    const lostReloadEntry=chats.all.get(lostReloadSid);
    assert(lostReloadEntry&&lostReloadEntry.session.rev===2&&lostReloadEntry.messages.length===2);
    const lostReloadAnswer="Committed response "+attempts.length;
    const lostReloadTurnId=attempts.at(-1).turn_id;
    lostReloadEntry.pending=null;
    const lostReloadKey=`gs:chat:pending:v1:admin:w:${lostReloadSid}`;
    await page.reload();
    await openAI();
    await l(".chat-pending-recovery:visible").waitFor();
    await page.locator(".agent-stream").getByText(lostReloadAnswer,{exact:true}).waitFor();
    const lostAttemptsBefore=attempts.length, lostRunsBefore=runs.length, lostRecoverBefore=recoverCalls;
    const lostAgainRecoverP=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
    await l(".agent-composer-input:visible").fill("Lost response prompt");
    await l(".agent-send-btn:visible").click();
    const lostAgainRecover=await lostAgainRecoverP;
    assert.equal(lostAgainRecover.status(),200);
    assert.equal(lostAgainRecover.request().postDataJSON().turn_id,lostReloadTurnId);
    assert.equal(lostAgainRecover.request().postDataJSON().expected_session_rev,1);
    await page.waitForFunction(k=>sessionStorage.getItem(k)===null,lostReloadKey);
    await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
    await page.waitForTimeout(180);
    assert.equal(recoverCalls,lostRecoverBefore+1);
    assert.equal(attempts.length,lostAttemptsBefore);
    assert.equal(runs.length,lostRunsBefore);
    assert.equal(attempts.filter(b=>b.session_id===lostReloadSid).length,1);
    assert.equal(runs.filter(b=>b.session_id===lostReloadSid).length,0);
    assert.equal(lostReloadEntry.messages.length,2);
    assert.equal(lostReloadEntry.session.rev,2);
    assert.equal(lostReloadEntry.pending,null);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"");
    assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:"Lost response prompt"}).count(),1);
    assert.equal(await page.locator(".agent-stream").getByText(lostReloadAnswer,{exact:true}).count(),1);
    const lostFollowRun=runs.length+1;
    await l(".agent-composer-input:visible").fill("Lost response follow-up");
    await l(".agent-send-btn:visible").click();
    await page.getByText("Answer "+lostFollowRun,{exact:true}).first().waitFor();
    await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
    assert.equal(runs.length,lostRunsBefore+1);
    assert.equal(runs.at(-1).session_id,lostReloadSid);
    assert.equal(runs.at(-1).prompt,"Lost response follow-up");
    assert.equal(runs.at(-1).expected_session_rev,2);
    assert.equal(lostReloadEntry.session.rev,3);
    assert.equal(lostReloadEntry.messages.length,4);
    assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:"Lost response follow-up"}).count(),1);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    postCommitFails=1;
    await l(".agent-composer-input:visible").fill("Recovery hold source");
    await l(".agent-send-btn:visible").click();
    await l(".chat-pending-recovery:visible").waitFor();
    const recoveryDraftSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(recoveryDraftSid&&recoveryDraftSid!==lostReloadSid);
    const recoveryDraftEntry=chats.all.get(recoveryDraftSid);
    assert(recoveryDraftEntry&&recoveryDraftEntry.session.rev===2&&recoveryDraftEntry.messages.length===2);
    const recoveryDraftKey=`gs:chat:pending:v1:admin:w:${recoveryDraftSid}`;
    await page.reload();
    await openAI();
    await l(".chat-pending-recovery:visible").waitFor();
    let draftRecoveryStarted, releaseDraftRecovery;
    const draftRecoveryStartedP=new Promise(r=>{draftRecoveryStarted=r});
    const draftRecoveryGate=new Promise(r=>{releaseDraftRecovery=r});
    heldRecovery={started:()=>draftRecoveryStarted(),release:draftRecoveryGate};
    const draftRecoveryResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
    await l(".agent-composer-input:visible").fill("Recovery hold source");
    await l(".agent-send-btn:visible").click();
    await draftRecoveryStartedP;
    await l(".agent-composer-input:visible").fill("Draft typed during recovery");
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Draft typed during recovery");
    releaseDraftRecovery();
    assert.equal((await draftRecoveryResponse).status(),200);
    await page.waitForFunction(k=>sessionStorage.getItem(k)===null,recoveryDraftKey);
    await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
    await page.waitForTimeout(150);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Draft typed during recovery");
    assert.equal(recoveryDraftEntry.session.rev,2);
    assert.equal(recoveryDraftEntry.messages.length,2);
    assert.equal(attempts.filter(b=>b.session_id===recoveryDraftSid).length,1);
    assert.equal(runs.filter(b=>b.session_id===recoveryDraftSid).length,0);
    assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),1);

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    let createHeldStarted, releaseCreateHeld;
    const createHeldStartedP=new Promise(r=>{createHeldStarted=r});
    const createHeldGate=new Promise(r=>{releaseCreateHeld=r});
    heldCreate={started:()=>createHeldStarted(),release:createHeldGate};
    const createHeldResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname==="/api/agent/sessions");
    await l(".agent-composer-input:visible").fill("Delayed send source");
    const delayedAttemptsBefore=attempts.length;
    await l(".agent-send-btn:visible").click();
    await createHeldStartedP;
    await l(".agent-composer-input:visible").fill("Draft typed during send");
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Draft typed during send");
    releaseCreateHeld();
    assert.equal((await createHeldResponse).status(),201);
    const delayedRun=runs.length+1;
    await page.getByText("Answer "+delayedRun,{exact:true}).first().waitFor();
    const delayedSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(delayedSid&&delayedSid!==recoveryDraftSid);
    assert.equal(runs.at(-1).session_id,delayedSid);
    assert.equal(runs.at(-1).prompt,"Delayed send source");
    assert.equal(runs.at(-1).expected_session_rev,1);
    assert.equal(attempts.length,delayedAttemptsBefore+1);
    assert.equal(attempts.filter(b=>b.session_id===delayedSid).length,1);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"Draft typed during send");
    assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),1);
    assert.equal(await page.locator(".agent-stream .agent-msg-user").innerText(),"Delayed send source");
    assert.equal(await page.locator(".agent-stream").getByText("Answer "+delayedRun,{exact:true}).count(),1);

    for(const deleteStatus of [204,404]){
      const tag=`late-${deleteStatus}`;
      const sourceLabel=`Late detail source ${tag}`;
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      const sourceRun=runs.length+1;
      await send(sourceLabel,sourceRun);
      const sourceSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(sourceSid&&sourceSid!==delayedSid);
      await open();
      if(deleteStatus===404) delete404Sid=sourceSid;
      page.once("dialog",d=>d.accept());
      let delStarted, releaseDel;
      const delStartedP=new Promise(r=>{delStarted=r});
      const delGate=new Promise(r=>{releaseDel=r});
      heldDelete={sid:sourceSid,started:()=>delStarted(),release:delGate};
      const delRespP=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(sourceSid));
      await l(".chat-session-row.is-active .del").click();
      await delStartedP;
      let lateStarted, releaseLate;
      const lateStartedP=new Promise(r=>{lateStarted=r});
      const lateGate=new Promise(r=>{releaseLate=r});
      heldDetail={sid:sourceSid,snapshot:true,started:()=>lateStarted(),release:lateGate};
      await page.locator(".chat-session-row").filter({hasText:sourceLabel}).locator(".chat-session-main").click();
      await lateStartedP;
      releaseDel();
      assert.equal((await delRespP).status(),deleteStatus);
      assert.equal(delete404Sid,null);
      assert.equal(chats.all.has(sourceSid),false);
      await page.waitForFunction(()=>localStorage.getItem("gs:chat:active:admin:w")===null);
      releaseLate();
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),null);
      await close();
      assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),0);
      assert.equal(await page.locator(".agent-stream").getByText(sourceLabel,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream").getByText("Answer "+sourceRun,{exact:true}).count(),0);
      const lateDraft=`Late detail new ${tag}`;
      const lateRun=runs.length+1;
      await l(".agent-composer-input:visible").fill(lateDraft);
      await l(".agent-composer-input:visible").press("Enter");
      await page.getByText("Answer "+lateRun,{exact:true}).first().waitFor();
      const newSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(newSid&&newSid!==sourceSid);
      assert.equal(runs.at(-1).session_id,newSid);
      assert.equal(runs.at(-1).prompt,lateDraft);
      assert.equal(runs.at(-1).expected_session_rev,1);
      assert.equal(await l(".chat-toolbar .chat-title:visible").innerText(),lateDraft);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),1);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").innerText(),lateDraft);
      assert.equal(await page.locator(".agent-stream").getByText(sourceLabel,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream").getByText("Answer "+sourceRun,{exact:true}).count(),0);
    }

    for(const mismatch of ["turn_id","expected_session_rev"]){
      const prompt=`Mismatch local ${mismatch}`;
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      postCommitFails=1;
      await l(".agent-composer-input:visible").fill(prompt);
      await l(".agent-send-btn:visible").click();
      await l(".chat-pending-recovery:visible").waitFor();
      const mismatchSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(mismatchSid);
      const mismatchEntry=chats.all.get(mismatchSid);
      assert(mismatchEntry&&mismatchEntry.session.rev===2&&mismatchEntry.messages.length===2);
      const committedAnswer="Committed response "+attempts.length;
      mismatchEntry.pending=null;
      const mismatchKey=`gs:chat:pending:v1:admin:w:${mismatchSid}`;
      const originalMarker=JSON.parse(await page.evaluate(k=>sessionStorage.getItem(k),mismatchKey));
      assert(originalMarker&&originalMarker.rev===1);
      const badTurnId=await page.evaluate(()=>crypto.randomUUID());
      const badMarker=mismatch==="turn_id"?{...originalMarker,id:badTurnId}:{...originalMarker,rev:2};
      await page.evaluate(({key,marker})=>sessionStorage.setItem(key,JSON.stringify(marker)),{key:mismatchKey,marker:badMarker});
      await page.reload();
      await openAI();
      await l(".chat-pending-recovery:visible").waitFor();
      await page.locator(".agent-stream").getByText(committedAnswer,{exact:true}).waitFor();
      const attemptsBeforeMismatch=attempts.length, runsBeforeMismatch=runs.length;
      const mismatchRecoverP=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
      await l(".agent-composer-input:visible").fill(prompt);
      await l(".agent-send-btn:visible").click();
      const mismatchRecover=await mismatchRecoverP;
      assert.equal(mismatchRecover.status(),404);
      const mismatchBody=mismatchRecover.request().postDataJSON();
      assert.equal(mismatchBody.turn_id,badMarker.id);
      assert.equal(mismatchBody.expected_session_rev,badMarker.rev);
      await page.waitForTimeout(220);
      await l(".chat-pending-recovery:visible").waitFor();
      assert.equal(await l(".chat-pending-recovery:visible").locator("button").count(),2);
      assert.equal(await l(".agent-composer-input:visible").inputValue(),prompt);
      assert.equal(attempts.length,attemptsBeforeMismatch);
      assert.equal(runs.length,runsBeforeMismatch);
      assert.equal(attempts.filter(b=>b.session_id===mismatchSid).length,1);
      assert.equal(runs.filter(b=>b.session_id===mismatchSid).length,0);
      assert.equal(mismatchEntry.session.rev,2);
      assert.equal(mismatchEntry.messages.length,2);
      assert.equal(mismatchEntry.pending,null);
      const keptMarker=JSON.parse(await page.evaluate(k=>sessionStorage.getItem(k),mismatchKey));
      assert.deepEqual(keptMarker,badMarker);
      assert.equal(await page.locator(".agent-stream").getByText(committedAnswer,{exact:true}).count(),1);
    }

    for(const markerMode of ["local","both"]){
      const prompt=`Recovery refresh ${markerMode}`;
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      postCommitFails=1;
      await l(".agent-composer-input:visible").fill(prompt);
      await l(".agent-send-btn:visible").click();
      await l(".chat-pending-recovery:visible").waitFor();
      const refreshSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(refreshSid);
      const refreshEntry=chats.all.get(refreshSid);
      assert(refreshEntry&&refreshEntry.session.rev===2&&refreshEntry.messages.length===2);
      const refreshAnswer="Committed response "+attempts.length;
      const refreshKey=`gs:chat:pending:v1:admin:w:${refreshSid}`;
      if(markerMode==="local") refreshEntry.pending=null;
      await page.reload();
      await openAI();
      await l(".chat-pending-recovery:visible").waitFor();
      await page.locator(".agent-stream").getByText(refreshAnswer,{exact:true}).waitFor();
      failDetailSid=refreshSid;
      failDetailStatus=503;
      const attemptsBeforeRefresh=attempts.length, runsBeforeRefresh=runs.length;
      const firstRefreshRecoverP=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
      const failRefreshP=page.waitForResponse(r=>r.request().method()==="GET"&&new URL(r.url()).pathname.endsWith(`/agent/sessions/${refreshSid}`));
      await l(".agent-composer-input:visible").fill(prompt);
      await l(".agent-send-btn:visible").click();
      const firstRefreshRecover=await firstRefreshRecoverP;
      assert.equal(firstRefreshRecover.status(),200);
      const failRefresh=await failRefreshP;
      assert.equal(failRefresh.status(),503);
      await page.waitForTimeout(220);
      assert.equal(attempts.length,attemptsBeforeRefresh);
      assert.equal(runs.length,runsBeforeRefresh);
      assert.equal(refreshEntry.session.rev,2);
      assert.equal(refreshEntry.messages.length,2);
      assert(await page.evaluate(k=>sessionStorage.getItem(k)!==null,refreshKey));
      assert.equal(await l(".agent-composer-input:visible").inputValue(),prompt);
      assert.equal(await page.locator(".agent-stream").getByText(refreshAnswer,{exact:true}).count(),1);
      assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:prompt}).count(),1);
      await l(".chat-pending-recovery:visible").waitFor();
      assert.equal(await l(".chat-pending-recovery:visible").locator("button").count(),2);
      const secondRefreshRecoverP=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
      await l(".agent-composer-input:visible").press("Enter");
      const secondRefreshRecover=await secondRefreshRecoverP;
      assert.equal(secondRefreshRecover.status(),200);
      await page.waitForFunction(k=>sessionStorage.getItem(k)===null,refreshKey);
      await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
      await page.waitForTimeout(180);
      assert.equal(attempts.length,attemptsBeforeRefresh);
      assert.equal(runs.length,runsBeforeRefresh);
      assert.equal(attempts.filter(b=>b.session_id===refreshSid).length,1);
      assert.equal(runs.filter(b=>b.session_id===refreshSid).length,0);
      assert.equal(refreshEntry.session.rev,2);
      assert.equal(refreshEntry.messages.length,2);
      assert.equal(await l(".agent-composer-input:visible").inputValue(),"");
      assert.equal(await page.locator(".agent-stream").getByText(refreshAnswer,{exact:true}).count(),1);
      assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:prompt}).count(),1);
    }

    for(const markerMode of ["local","both"]){
      const prompt=`Manual recovery ${markerMode}`;
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      postCommitFails=1;
      await l(".agent-composer-input:visible").fill(prompt);
      await l(".agent-send-btn:visible").click();
      await l(".chat-pending-recovery:visible").waitFor();
      const manualSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(manualSid);
      const manualEntry=chats.all.get(manualSid);
      assert(manualEntry&&manualEntry.session.rev===2&&manualEntry.messages.length===2);
      const manualAnswer="Committed response "+attempts.length;
      const manualKey=`gs:chat:pending:v1:admin:w:${manualSid}`;
      if(markerMode==="local") manualEntry.pending=null;
      await page.reload();
      await openAI();
      await l(".chat-pending-recovery:visible").waitFor();
      await page.locator(".agent-stream").getByText(manualAnswer,{exact:true}).waitFor();
      failDetailSid=manualSid;
      failDetailStatus=503;
      const attemptsBeforeManual=attempts.length, runsBeforeManual=runs.length;
      const manualRecoverP=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
      const manualDetailP=page.waitForResponse(r=>r.request().method()==="GET"&&new URL(r.url()).pathname.endsWith(`/agent/sessions/${manualSid}`));
      await l(".agent-composer-input:visible").fill(prompt);
      await l(".chat-pending-recovery:visible").locator("button").first().click();
      assert.equal((await manualRecoverP).status(),200);
      assert.equal((await manualDetailP).status(),503);
      await page.waitForTimeout(220);
      assert.equal(attempts.length,attemptsBeforeManual);
      assert.equal(runs.length,runsBeforeManual);
      assert.equal(manualEntry.session.rev,2);
      assert.equal(manualEntry.messages.length,2);
      assert(await page.evaluate(k=>sessionStorage.getItem(k)!==null,manualKey));
      assert.equal(await l(".agent-composer-input:visible").inputValue(),prompt);
      assert.equal(await page.locator(".agent-stream").getByText(manualAnswer,{exact:true}).count(),1);
      assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:prompt}).count(),1);
      await l(".chat-pending-recovery:visible").waitFor();
      assert.equal(await l(".chat-pending-recovery:visible").locator("button").count(),2);
      const manualRetryRecoverP=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
      await l(".agent-composer-input:visible").press("Enter");
      assert.equal((await manualRetryRecoverP).status(),200);
      await page.waitForFunction(k=>sessionStorage.getItem(k)===null,manualKey);
      await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
      await page.waitForTimeout(180);
      assert.equal(attempts.length,attemptsBeforeManual);
      assert.equal(runs.length,runsBeforeManual);
      assert.equal(attempts.filter(b=>b.session_id===manualSid).length,1);
      assert.equal(runs.filter(b=>b.session_id===manualSid).length,0);
      assert.equal(manualEntry.session.rev,2);
      assert.equal(manualEntry.messages.length,2);
      assert.equal(await l(".agent-composer-input:visible").inputValue(),"");
      assert.equal(await page.locator(".agent-stream").getByText(manualAnswer,{exact:true}).count(),1);
      assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:prompt}).count(),1);
    }

    for(const deleteBStatus of [204,404]){
      const tag=`pending-${deleteBStatus}`;
      const targetLabel=`Cancel target ${tag}`, sourceLabel=`Cancel source ${tag}`;
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      const targetRun=runs.length+1;
      await send(targetLabel,targetRun);
      const targetSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(targetSid);
      await open();
      await l(".chat-sessions-head-actions button").click();
      await close();
      const sourceRun=runs.length+1;
      await send(sourceLabel,sourceRun);
      const sourceSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(sourceSid&&sourceSid!==targetSid);
      await l(".agent-stream .agent-steps-toggle").click();
      await l(".agent-stream .agent-steps-list").waitFor();
      const draftLabel=`Draft survives ${tag}`;
      await l(".agent-composer-input:visible").fill(draftLabel);
      await open();
      page.once("dialog",d=>d.accept());
      let sourceDeleteStarted, releaseSourceDelete;
      const sourceDeleteStartedP=new Promise(r=>{sourceDeleteStarted=r});
      const sourceDeleteGate=new Promise(r=>{releaseSourceDelete=r});
      heldDelete={sid:sourceSid,started:()=>sourceDeleteStarted(),release:sourceDeleteGate};
      const sourceDeleteP=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(sourceSid));
      await l(".chat-session-row.is-active .del").click();
      await sourceDeleteStartedP;
      let targetDetailStarted, releaseTargetDetail;
      const targetDetailStartedP=new Promise(r=>{targetDetailStarted=r});
      const targetDetailGate=new Promise(r=>{releaseTargetDetail=r});
      heldDetail={sid:targetSid,snapshot:true,started:()=>targetDetailStarted(),release:targetDetailGate};
      await page.locator(".chat-session-row").filter({hasText:targetLabel}).locator(".chat-session-main").click();
      await targetDetailStartedP;
      releaseSourceDelete();
      assert.equal((await sourceDeleteP).status(),204);
      await page.waitForFunction(()=>localStorage.getItem("gs:chat:active:admin:w")===null);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").filter({hasText:sourceLabel}).count(),1);
      assert.equal(await page.locator(".agent-stream .agent-steps-list").count(),1);
      await page.waitForFunction(label=>{
        const row=[...document.querySelectorAll(".chat-sessions-pop .chat-session-row")].find(r=>r.textContent.includes(label));
        const btn=row&&row.querySelector(".del");
        return Boolean(btn&&!btn.disabled);
      },targetLabel);
      if(deleteBStatus===404) delete404Sid=targetSid;
      page.once("dialog",d=>d.accept());
      const targetDeleteP=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(targetSid));
      await page.locator(".chat-session-row").filter({hasText:targetLabel}).locator(".del").click();
      assert.equal((await targetDeleteP).status(),deleteBStatus);
      assert.equal(delete404Sid,null);
      await page.waitForFunction(()=>document.querySelectorAll(".agent-stream .agent-msg-user").length===0);
      assert.equal(await page.locator(".agent-stream .agent-steps-list:not([hidden])").count(),0);
      assert.equal(await page.locator(".agent-stream").getByText(sourceLabel,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream").getByText("Answer "+sourceRun,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream").evaluate((el,marker)=>!String(el.textContent||"").includes(marker),"trace-"+sourceRun),true,"source trace marker absent including hidden nodes");
      assert.equal(await l(".agent-composer-input:visible").inputValue(),draftLabel);
      releaseTargetDetail();
      await page.waitForTimeout(250);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),0);
      assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),null);
      assert.equal(await l(".agent-composer-input:visible").inputValue(),draftLabel);
      await close();
      const newRun=runs.length+1;
      await l(".agent-composer-input:visible").press("Enter");
      await page.getByText("Answer "+newRun,{exact:true}).first().waitFor();
      const newSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
      assert(newSid&&newSid!==sourceSid&&newSid!==targetSid);
      assert.equal(runs.at(-1).session_id,newSid);
      assert.equal(runs.at(-1).prompt,draftLabel);
      assert.equal(runs.at(-1).expected_session_rev,1);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),1);
      assert.equal(await page.locator(".agent-stream .agent-msg-user").innerText(),draftLabel);
      assert.equal(await page.locator(".agent-stream").getByText(sourceLabel,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream").getByText(targetLabel,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream").getByText("Answer "+sourceRun,{exact:true}).count(),0);
      assert.equal(await page.locator(".agent-stream .agent-steps-list:not([hidden])").count(),0);
      assert.equal(await page.locator(".agent-stream").evaluate((el,markers)=>!markers.some(m=>String(el.textContent||"").includes(m)),["trace-"+sourceRun,"trace-"+targetRun]),true,"prior trace markers absent including hidden nodes");
    }

    await open();
    await l(".chat-sessions-head-actions button").click();
    await close();
    const p3Run1=runs.length+1;
    await send("alpha",p3Run1);
    const p3Sid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
    assert(p3Sid);
    const p3Entry=chats.all.get(p3Sid);
    assert(p3Entry&&p3Entry.session.rev===2&&p3Entry.messages.length===2);
    const p3Turn1=p3Entry.messages[0].turn_id;
    assert(p3Turn1);
    const p3AttemptsBeforeFail=attempts.length;
    failRun=true;
    await l(".agent-composer-input:visible").fill("beta");
    await l(".agent-send-btn:visible").click();
    await l(".chat-pending-recovery:visible").waitFor();
    assert.equal(attempts.length,p3AttemptsBeforeFail+1);
    const p3Turn2=attempts.at(-1).turn_id;
    assert(p3Turn2&&p3Turn2!==p3Turn1);
    assert.equal(attempts.at(-1).expected_session_rev,2);
    const p3Key=`gs:chat:pending:v1:admin:w:${p3Sid}`;
    const p3Marker=JSON.parse(await page.evaluate(k=>sessionStorage.getItem(k),p3Key));
    assert.equal(p3Marker.id,p3Turn2);
    assert.equal(p3Marker.rev,2);
    failedRunBody=null;
    failRun=false;
    await page.reload();
    await openAI();
    await l(".chat-pending-recovery:visible").waitFor();
    await page.locator(".agent-stream").getByText("alpha",{exact:true}).waitFor();
    const p3RunsBefore=runs.length;
    const p3RecoverP=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname.endsWith("/recover"));
    const p3Run2=runs.length+1;
    await l(".agent-composer-input:visible").fill("alpha");
    await l(".agent-send-btn:visible").click();
    const p3Recover=await p3RecoverP;
    assert.equal(p3Recover.status(),404);
    assert.equal(p3Recover.request().postDataJSON().turn_id,p3Turn2);
    assert.equal(p3Recover.request().postDataJSON().expected_session_rev,2);
    await page.getByText("Answer "+p3Run2,{exact:true}).first().waitFor();
    await l(".chat-pending-recovery:visible").waitFor({state:"hidden"});
    assert.equal(runs.length,p3RunsBefore+1);
    assert.equal(runs.at(-1).session_id,p3Sid);
    assert.equal(runs.at(-1).prompt,"alpha");
    assert.equal(runs.at(-1).expected_session_rev,2);
    assert.equal(p3Entry.session.rev,3);
    assert.equal(p3Entry.messages.length,4);
    const p3Turn3=runs.at(-1).turn_id;
    assert(p3Turn3&&p3Turn3!==p3Turn1&&p3Turn3!==p3Turn2);
    assert.equal(await page.evaluate(k=>sessionStorage.getItem(k),p3Key),null);
    assert.equal(await l(".agent-composer-input:visible").inputValue(),"");
    assert.equal(await page.locator(".agent-stream .agent-user-bubble").filter({hasText:"alpha"}).count(),2);
    assert.equal(await page.locator(".agent-stream").getByText("Answer "+p3Run2,{exact:true}).count(),1);

    for(const sourceMode of ["retained","adeleted"]){
      for(const deleteBStatus of [204,404]){
        const tag=`${sourceMode}-${deleteBStatus}`;
        const targetLabel=`Live target ${tag}`, sourceLabel=`Live source ${tag}`;
        await open();
        await l(".chat-sessions-head-actions button").click();
        await close();
        const targetRun=runs.length+1;
        await send(targetLabel,targetRun);
        const targetSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
        assert(targetSid);
        await open();
        await l(".chat-sessions-head-actions button").click();
        await close();
        const sourceRun=runs.length+1;
        await send(sourceLabel,sourceRun);
        const sourceSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
        assert(sourceSid&&sourceSid!==targetSid);
        await l(".agent-stream .agent-steps-toggle").click();
        await l(".agent-stream .agent-steps-list").waitFor();
        const draftLabel=`Live draft ${tag}`;
        await l(".agent-composer-input:visible").fill(draftLabel);
        await open();
        let releaseTargetDetail;
        if(sourceMode==="adeleted"){
          page.once("dialog",d=>d.accept());
          let sourceDeleteStarted, releaseSourceDelete;
          const sourceDeleteStartedP=new Promise(r=>{sourceDeleteStarted=r});
          const sourceDeleteGate=new Promise(r=>{releaseSourceDelete=r});
          heldDelete={sid:sourceSid,started:()=>sourceDeleteStarted(),release:sourceDeleteGate};
          const sourceDeleteP=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(sourceSid));
          await l(".chat-session-row.is-active .del").click();
          await sourceDeleteStartedP;
          let targetDetailStarted;
          const targetDetailStartedP=new Promise(r=>{targetDetailStarted=r});
          const targetDetailGate=new Promise(r=>{releaseTargetDetail=r});
          heldDetail={sid:targetSid,snapshot:true,started:()=>targetDetailStarted(),release:targetDetailGate};
          await page.locator(".chat-session-row").filter({hasText:targetLabel}).locator(".chat-session-main").click();
          await targetDetailStartedP;
          releaseSourceDelete();
          assert.equal((await sourceDeleteP).status(),204);
          await page.waitForFunction(()=>localStorage.getItem("gs:chat:active:admin:w")===null);
          assert.equal(chats.all.has(sourceSid),false);
          assert.equal(await page.locator(".agent-stream .agent-msg-user").filter({hasText:sourceLabel}).count(),1);
          await page.waitForFunction(label=>{
            const row=[...document.querySelectorAll(".chat-sessions-pop .chat-session-row")].find(r=>r.textContent.includes(label));
            const btn=row&&row.querySelector(".del");
            return Boolean(btn&&!btn.disabled);
          },targetLabel);
        }else{
          let targetDetailStarted;
          const targetDetailStartedP=new Promise(r=>{targetDetailStarted=r});
          const targetDetailGate=new Promise(r=>{releaseTargetDetail=r});
          heldDetail={sid:targetSid,snapshot:true,started:()=>targetDetailStarted(),release:targetDetailGate};
          await page.locator(".chat-session-row").filter({hasText:targetLabel}).locator(".chat-session-main").click();
          await targetDetailStartedP;
        }
        const targetDel=page.locator(".chat-session-row").filter({hasText:targetLabel}).locator(".del");
        page.once("dialog",d=>d.accept());
        let targetDeleteStarted, releaseTargetDelete;
        const targetDeleteStartedP=new Promise(r=>{targetDeleteStarted=r});
        const targetDeleteGate=new Promise(r=>{releaseTargetDelete=r});
        heldDelete={sid:targetSid,started:()=>targetDeleteStarted(),release:targetDeleteGate};
        const targetDeleteP=page.waitForResponse(r=>r.request().method()==="DELETE"&&r.url().endsWith(targetSid));
        if(deleteBStatus===404) delete404Sid=targetSid;
        await targetDel.click();
        await targetDeleteStartedP;
        await close();
        releaseTargetDetail();
        await page.waitForFunction(sid=>localStorage.getItem("gs:chat:active:admin:w")===sid,targetSid);
        await page.locator(".agent-stream").getByText("Answer "+targetRun,{exact:true}).waitFor();
        assert.equal(await l(".agent-composer-input:visible").inputValue(),draftLabel);
        releaseTargetDelete();
        assert.equal((await targetDeleteP).status(),deleteBStatus);
        assert.equal(delete404Sid,null);
        await page.waitForFunction(()=>document.querySelectorAll(".agent-stream .agent-msg-user").length===0);
        assert.equal(await page.locator(".agent-stream .agent-steps-list:not([hidden])").count(),0);
        assert.equal(await page.locator(".agent-stream").getByText(targetLabel,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream").getByText("Answer "+targetRun,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream").getByText(sourceLabel,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream").getByText("Answer "+sourceRun,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream").evaluate((el,markers)=>!markers.some(m=>String(el.textContent||"").includes(m)),["trace-"+sourceRun,"trace-"+targetRun]),true,"deleted trace markers absent including hidden nodes");
        assert.equal(await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w")),null);
        assert.equal(await l(".agent-composer-input:visible").inputValue(),draftLabel);
        const newRun=runs.length+1;
        await l(".agent-composer-input:visible").press("Enter");
        await page.getByText("Answer "+newRun,{exact:true}).first().waitFor();
        const newSid=await page.evaluate(()=>localStorage.getItem("gs:chat:active:admin:w"));
        assert(newSid&&newSid!==sourceSid&&newSid!==targetSid);
        assert.equal(runs.at(-1).session_id,newSid);
        assert.equal(runs.at(-1).prompt,draftLabel);
        assert.equal(runs.at(-1).expected_session_rev,1);
        assert.equal(await l(".chat-toolbar .chat-title:visible").innerText(),draftLabel);
        assert.equal(await page.locator(".agent-stream .agent-msg-user").count(),1);
        assert.equal(await page.locator(".agent-stream .agent-msg-user").innerText(),draftLabel);
        assert.equal(await page.locator(".agent-stream").getByText("Answer "+newRun,{exact:true}).count(),1);
        assert.equal(await page.locator(".agent-stream").getByText(targetLabel,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream").getByText("Answer "+targetRun,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream").getByText(sourceLabel,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream").getByText("Answer "+sourceRun,{exact:true}).count(),0);
        assert.equal(await page.locator(".agent-stream .agent-steps-list:not([hidden])").count(),0);
        assert.equal(await page.locator(".agent-stream").evaluate((el,markers)=>!markers.some(m=>String(el.textContent||"").includes(m)),["trace-"+sourceRun,"trace-"+targetRun]),true,"prior trace markers absent including hidden nodes after new run");
      }
    }
    assert.deepEqual(errors,[]);
    console.log("PASS",width,ko?"ko":"en");
  }catch(e){console.error(width,ko,e.message,errors,(await page.locator("body").innerText()).slice(-300));process.exitCode=1}
  finally{await page.close()}
}
try{
  for(const width of [1280,390]) for(const ko of [true,false]) await check(width,ko);
} catch(e){console.error("FAIL matrix",e);process.exitCode=1}
try{
  for(const width of [1440,390]) for(const ko of [true,false]) for(const theme of ["light","dark"]) await heldSessionsCheck(width,ko,theme);
} finally { await browser.close(); }


async function heldSessionsCheck(width, ko, theme) {
  const copy = {
    working: ko ? "처리 중…" : "Working…",
    choosing: ko ? "분석 및 도구 선택 중…" : "Analyzing and choosing tools…",
    searching: ko ? "검색 중…" : "Searching…",
    previousChat: ko ? "이전 대화" : "Previous chat",
    requestFailed: ko ? "요청을 처리하지 못했습니다." : "Could not complete the request.",
    interrupted: ko
      ? "응답 대기를 중지했습니다. 서버에서 작업이 계속될 수 있습니다."
      : "Stopped waiting. The server may still be processing the request.",
    sourceChanged: ko
      ? "선택한 문서의 접근 권한이 변경되었습니다. 새로고침 후 다시 시도하세요."
      : "Access to the selected source changed. Reload and try again.",
    recoveryConfigChanged: ko
      ? "설정이 변경되어 이전 응답을 복구할 수 없습니다. 이전 요청을 버리거나 새 대화를 시작하세요."
      : "Settings changed. Discard the pending turn or start a new chat.",
  };
  const setupPage = async (scenario) => {
    const page = await browser.newPage({
      locale: ko ? "ko-KR" : "en-US",
      viewport: { width, height: width === 390 ? 844 : 900 },
    });
    await page.addInitScript((value) => localStorage.setItem("wiki-theme", value), theme);
    page.setDefaultTimeout(9000);
    const errors = [];
    const consoleErrors = [];
    const nav = navigationFixture();
    const chats = chatFixture();
    const state = {
      loggedOut: false,
      membershipLost: false,
      recoverConflict: false,
      heldDetail: null,
    };
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    const notes = ["a", "b"].map((id) => ({
      id,
      title: "Page " + id,
      body: "Fixture",
      rev: 1,
      workspace_id: "w",
    }));
    const data = {
      "/session": {
        csrf: "fixture",
        workspace_id: "w",
        role: "owner",
        user: { id: "admin", display_name: "User", is_admin: true },
      },
      "/workspaces": [{ id: "w", role: "owner", name: "Alpha" }],
      "/notes": notes,
      "/notes/a": notes[0],
      "/notes/b": notes[1],
      "/graph": { nodes: [], edges: [] },
      "/status": { jobs: [], indexed: 0, total: 0 },
      "/organization/settings": { enabled: false },
      "/setup/status": { enabled: false },
      "/agent/settings": {
        enabled: true,
        provider_id: "p1",
        config_id: "cfg",
        base_url: "https://fixture.invalid",
        model: "one",
        reasoning_effort: null,
        has_api_key: true,
        providers: [
          {
            provider_id: "p1",
            provider_rev: "r1",
            kind: "custom",
            name: "Fixture",
            base_url: "https://fixture.invalid",
            has_api_key: true,
          },
        ],
      },
      "/agent/models": {
        config_id: "cfg",
        groups: [
          {
            provider_id: "p1",
            provider_rev: "r1",
            name: "Fixture",
            items: [{ id: "one", label: "One", efforts: [], default_effort: null }],
            error: null,
          },
        ],
      },
    };
    const held = await heldAgentStream(page);
    await page.route("**/*", async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const k = path.slice(4);
      if (k.startsWith("/agent/sessions")) {
        if (state.loggedOut) return route.fulfill({ status: 401, json: { detail: "Login required" } });
        if (state.membershipLost) {
          if (req.method() === "GET" && k === "/agent/sessions") {
            return route.fulfill({ json: { sessions: [] } });
          }
          if (req.method() === "GET" && /^\/agent\/sessions\/[^/]+$/.test(k)) {
            return route.fulfill({ status: 403, json: { detail: "Workspace membership required" } });
          }
        }
        if (
          state.recoverConflict &&
          req.method() === "POST" &&
          k.endsWith("/recover")
        ) {
          state.recoverConflict = false;
          return route.fulfill({ status: 409, json: { detail: "Agent settings changed" } });
        }
        if (state.heldDetail && req.method() === "GET" && k === `/agent/sessions/${state.heldDetail.sid}`) {
          const heldDetail = state.heldDetail;
          state.heldDetail = null;
          heldDetail.started();
          await heldDetail.release;
        }
        return chats.serve(route);
      }
      if (k === "/session" && state.loggedOut) {
        return route.fulfill({ status: 401, json: { detail: "Login required" } });
      }
      if (path === "/") return route.fulfill({ path: "app/static/index.html" });
      if (path.startsWith("/static/")) {
        const f = join(process.argv[2], basename(path));
        return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
      }
      if (k === "/workspace/me/navigation") return nav.serve(route);
      if (k.endsWith("/annotations"))
        return route.fulfill({
          json: { manual: { tags: [], categories: [], related: [] }, related: [], derived: null },
        });
      if (k === "/preview-blocks") return route.fulfill({ json: { html: ["<p>Fixture</p>"] } });
      if (k.endsWith("/permissions"))
        return route.fulfill({
          json: { read: true, write: true, admin: true, parent_id: null, restricted: false, grants: [] },
        });
      return route.fulfill({ json: data[k] ?? [] });
    });
    return { page, chats, held, state, errors, consoleErrors };
  };
  const rec = (value) => JSON.stringify(value) + "\n";
  const pendingKey = (sid) => `gs:chat:pending:v1:admin:w:${sid}`;
  const openAI = async (page) => {
    const l = (selector) => page.locator(selector).first();
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await l("#note-title").waitFor();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await l(".agent-composer-model:visible").getByText(/One/).waitFor();
  };
  const ensureLayout = async (page, layout) => {
    const l = (selector) => page.locator(selector).first();
    const panel = page.locator(`.agent-panel.agent-${layout}:visible`).first();
    if ((await panel.count()) === 0) {
      await l(".agent-panel:visible .chat-resize").click();
      await panel.waitFor();
    }
    return panel;
  };
  const holdDetail = (state) => {
    let startedResolve;
    let releaseResolve;
    const started = new Promise((resolve) => {
      startedResolve = resolve;
    });
    const released = new Promise((resolve) => {
      releaseResolve = resolve;
    });
    state.heldDetail = { sid: null, started: () => startedResolve(), release: released };
    return {
      setSid(sid) {
        state.heldDetail.sid = sid;
      },
      started,
      release: () => releaseResolve(),
    };
  };
  try {
    for (const scenario of ["source", "membership", "unauthorized", "disconnect"]) {
      const { page, chats, held, state, errors, consoleErrors } = await setupPage(scenario);
      const l = (selector) => page.locator(selector).first();
      try {
        await openAI(page);
        await ensureLayout(page, "full");
        if (scenario === "source") {
          // First committed turn gives the session a sensitive title and answer.
          await l(".agent-composer-input:visible").fill("Source secret prompt");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(1);
          const firstBody = JSON.parse(held.calls[0].body);
          const firstResult = appendHeldResult(chats, firstBody, {
            mode: "llm_rag",
            source_truncated: false,
            replace_allowed: false,
            action: "ask",
            answer: "Source secret answer",
            insertable_markdown: "Source secret answer",
            suggested_title: "",
            citations: [],
            suggested_links: [],
            tasks: [],
            steps: [
              {
                tool: "read_note",
                label: "raw",
                kind: "read",
                status: "done",
                detail: "v1",
                target: "Source secret target (v1)",
                duration_ms: 1,
              },
            ],
          });
          await held.pushText(rec({ type: "done", result: firstResult }));
          await page.getByText("Source secret answer", { exact: true }).waitFor();
          assert.equal(await l(".chat-toolbar .chat-title:visible").innerText(), "Source secret prompt");
          // Second turn streams a synthetic target, then a definitive source-access 409.
          await l(".agent-composer-input:visible").fill("Second preview prompt");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(2);
          const secondBody = JSON.parse(held.calls[1].body);
          const sid = secondBody.session_id;
          await held.pushText(rec({ type: "status", stage: "choosing" }));
          await held.pushText(
            rec({
              type: "step_start",
              id: 1,
              step: { tool: "read_note", label: "Read note", kind: "read", status: "running", detail: "" },
            }),
          );
          await held.pushText(
            rec({
              type: "step_end",
              id: 1,
              step: {
                tool: "read_note",
                label: "Read note",
                kind: "read",
                status: "done",
                detail: "v1",
                duration_ms: 5,
                target: "Synthetic secret target (v1)",
              },
            }),
          );
          await page
            .locator(".agent-panel:visible .agent-step-target")
            .filter({ hasText: "Synthetic secret target" })
            .last()
            .waitFor();
          const beforeLayout = await l(".agent-panel:visible").evaluate((el) =>
            el.classList.contains("agent-full") ? "full" : "side",
          );
          await l(".agent-panel:visible .chat-resize").click();
          await page
            .locator(`.agent-panel.agent-${beforeLayout === "full" ? "side" : "full"}:visible .agent-step-target`)
            .filter({ hasText: "Synthetic secret target" })
            .waitFor();
          assert.equal(held.calls.length, 2);
          await ensureLayout(page, "full");
          const entry = chats.all.get(sid);
          entry.session.title = "Allowed title";
          entry.messages = [];
          entry.session.msg_count = 0;
          const detail = holdDetail(state);
          detail.setSid(sid);
          await held.pushText(rec({ type: "error", status: 409, detail: "Source access changed" }));
          await detail.started;
          await page.waitForFunction(
            (texts) => !texts.some((text) => document.body.innerText.includes(text)),
            ["Synthetic secret target", "Source secret answer", "Source secret prompt"],
          );
          assert.equal(await page.locator(".agent-live-turn").count(), 0);
          assert.equal(
            await page.locator(".agent-stream").evaluate((el) => {
              const text = String(el.textContent || "");
              return !text.includes("Synthetic secret target") && !text.includes("Source secret answer");
            }),
            true,
            "hidden transcript/target cleared",
          );
          assert.equal(await l(".chat-toolbar .chat-title:visible").innerText(), copy.previousChat);
          assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), pendingKey(sid)), null);
          await l(".chat-error").filter({ hasText: copy.sourceChanged }).waitFor();
          detail.release();
          await l(".chat-toolbar .chat-title:visible").filter({ hasText: "Allowed title" }).waitFor();
          await page.waitForFunction(
            () => !document.body.innerText.includes("Synthetic secret target") &&
              !document.body.innerText.includes("Source secret answer"),
          );
          assert.equal(await page.locator(".agent-msg-user").count(), 0);
          assert.equal(await page.locator(".chat-error").count(), 0);
          // Corrected retry after a definitive 409 uses a fresh turn id and creates one pair.
          await l(".agent-composer-input:visible").fill("Corrected retry");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(3);
          const thirdBody = JSON.parse(held.calls[2].body);
          assert.notEqual(thirdBody.turn_id, secondBody.turn_id);
          const thirdResult = appendHeldResult(chats, thirdBody, {
            mode: "llm_rag",
            source_truncated: false,
            replace_allowed: false,
            action: "ask",
            answer: "Corrected answer",
            insertable_markdown: "Corrected answer",
            suggested_title: "",
            citations: [],
            suggested_links: [],
            tasks: [],
            steps: [],
          });
          await held.pushText(rec({ type: "status", stage: "generating" }));
          await held.pushText(rec({ type: "done", result: thirdResult }));
          await page.getByText("Corrected answer", { exact: true }).waitFor();
          assert.equal(held.calls.length, 3);
          assert.equal(await page.locator(".agent-msg-user").count(), 1);
          assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 1);
          assert.equal(entry.messages.length, 2);
          assert.equal(
            await page.evaluate((key) => sessionStorage.getItem(key), pendingKey(sid)),
            null,
          );
          await page.reload();
          await openAI(page);
          await page.getByText("Corrected answer", { exact: true }).waitFor();
          assert.equal(
            await page.locator(".agent-stream").evaluate((el) => {
              const text = String(el.textContent || "");
              return !text.includes("Source secret answer") && !text.includes("Synthetic secret target");
            }),
            true,
            "no stale secret after reload",
          );
          assert.deepEqual(errors, []);
          console.log("PASS held sessions source", width, ko ? "ko" : "en", theme);
        } else if (scenario === "membership") {
          await l(".agent-composer-input:visible").fill("Member secret prompt");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(1);
          const firstBody = JSON.parse(held.calls[0].body);
          const firstResult = appendHeldResult(chats, firstBody, {
            mode: "llm_rag",
            source_truncated: false,
            replace_allowed: false,
            action: "ask",
            answer: "Member secret answer",
            insertable_markdown: "Member secret answer",
            suggested_title: "",
            citations: [],
            suggested_links: [],
            tasks: [],
            steps: [],
          });
          await held.pushText(rec({ type: "done", result: firstResult }));
          await page.getByText("Member secret answer", { exact: true }).waitFor();
          await l(".agent-composer-input:visible").fill("Member preview prompt");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(2);
          const secondBody = JSON.parse(held.calls[1].body);
          const sid = secondBody.session_id;
          await held.pushText(rec({ type: "status", stage: "searching" }));
          await held.pushText(
            rec({
              type: "step_start",
              id: 1,
              step: { tool: "search_notes", label: "Search notes", kind: "search", status: "running", detail: "" },
            }),
          );
          await held.pushText(
            rec({
              type: "step_end",
              id: 1,
              step: {
                tool: "search_notes",
                label: "Search notes",
                kind: "search",
                status: "done",
                detail: "1",
                duration_ms: 4,
                target: "Member preview secret",
              },
            }),
          );
          await l(".agent-step-target").filter({ hasText: "Member preview secret" }).waitFor();
          state.membershipLost = true;
          await held.pushText(rec({ type: "error", status: 403, detail: "Workspace membership required" }));
          await page.waitForFunction(
            () => document.querySelectorAll(".agent-live-turn").length === 0 &&
              !document.body.innerText.includes("Member preview secret") &&
              !document.body.innerText.includes("Member secret answer") &&
              !document.body.innerText.includes("Member secret prompt"),
          );
          assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), pendingKey(sid)), null);
          assert.equal(await page.evaluate(() => localStorage.getItem("gs:chat:active:admin:w")), null);
          assert.equal(await page.locator(".agent-msg-user").count(), 0);
          assert.equal(await page.locator(".chat-error").count(), 1);
          const titleText = await l(".chat-toolbar .chat-title:visible").innerText();
          assert.ok(!titleText.includes("Member secret"));
          // Opening the session list must not surface inaccessible title rows.
          await l('[aria-label="' + (ko ? "대화 세션" : "Chat sessions") + '"]:visible').click();
          await page.locator(".chat-sessions-pop:visible").waitFor();
          await page.waitForTimeout(100);
          assert.equal(
            await page.locator(".chat-sessions-pop").evaluate((el) => {
              const text = String(el.textContent || "");
              return !text.includes("Member secret prompt") && !text.includes("Member secret answer");
            }),
            true,
          );
          await page.keyboard.press("Escape");
          await page.reload();
          await openAI(page);
          await page.waitForFunction(
            () => !document.body.innerText.includes("Member secret prompt") &&
              !document.body.innerText.includes("Member secret answer") &&
              !document.body.innerText.includes("Member preview secret"),
          );
          assert.equal(await page.evaluate(() => localStorage.getItem("gs:chat:active:admin:w")), null);
          assert.deepEqual(errors, []);
          console.log("PASS held sessions membership", width, ko ? "ko" : "en", theme);
        } else if (scenario === "unauthorized") {
          await l(".agent-composer-input:visible").fill("Auth secret prompt");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(1);
          const firstBody = JSON.parse(held.calls[0].body);
          const firstResult = appendHeldResult(chats, firstBody, {
            mode: "llm_rag",
            source_truncated: false,
            replace_allowed: false,
            action: "ask",
            answer: "Auth secret answer",
            insertable_markdown: "Auth secret answer",
            suggested_title: "",
            citations: [],
            suggested_links: [],
            tasks: [],
            steps: [],
          });
          await held.pushText(rec({ type: "done", result: firstResult }));
          await page.getByText("Auth secret answer", { exact: true }).waitFor();
          await l(".agent-composer-input:visible").fill("Auth preview prompt");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(2);
          const secondBody = JSON.parse(held.calls[1].body);
          await held.pushText(rec({ type: "status", stage: "choosing" }));
          await held.pushText(
            rec({
              type: "step_start",
              id: 1,
              step: { tool: "read_note", label: "Read note", kind: "read", status: "running", detail: "" },
            }),
          );
          await held.pushText(
            rec({
              type: "step_end",
              id: 1,
              step: {
                tool: "read_note",
                label: "Read note",
                kind: "read",
                status: "done",
                detail: "v1",
                duration_ms: 3,
                target: "Auth preview secret (v1)",
              },
            }),
          );
          await l(".agent-step-target").filter({ hasText: "Auth preview secret" }).waitFor();
          state.loggedOut = true;
          await held.pushText(rec({ type: "error", status: 401, detail: "Login required" }));
          await page.waitForFunction(
            () => !document.body.innerText.includes("Auth preview secret") &&
              !document.body.innerText.includes("Auth secret answer") &&
              !document.body.innerText.includes("Auth secret prompt"),
          );
          assert.equal(
            await page.evaluate(
              () =>
                Object.keys(sessionStorage).filter((key) => key.startsWith("gs:chat:pending:")).length,
            ),
            0,
          );
          assert.equal(
            await page.evaluate(() =>
              JSON.stringify(localStorage).includes("Auth secret"),
            ),
            false,
          );
          assert.equal(await page.locator(".agent-live-turn").count(), 0);
          await page.reload();
          await page.waitForFunction(
            () => !document.body.innerText.includes("Auth preview secret") &&
              !document.body.innerText.includes("Auth secret answer") &&
              !document.body.innerText.includes("Auth secret prompt"),
          );
          assert.equal(
            await page.evaluate(
              () =>
                Object.keys(sessionStorage).filter((key) => key.startsWith("gs:chat:pending:")).length,
            ),
            0,
          );
          void secondBody;
          assert.deepEqual(errors, []);
          console.log("PASS held sessions unauthorized", width, ko ? "ko" : "en", theme);
        } else {
          // Disconnect before commit.
          await l(".agent-composer-input:visible").fill("Disconnect before");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(1);
          const body1 = JSON.parse(held.calls[0].body);
          const sid = body1.session_id;
          const key = pendingKey(sid);
          await held.pushText(rec({ type: "status", stage: "choosing" }));
          await held.pushText(
            rec({
              type: "step_start",
              id: 1,
              step: { tool: "read_note", label: "Read note", kind: "read", status: "running", detail: "" },
            }),
          );
          await held.pushText(
            rec({
              type: "step_end",
              id: 1,
              step: {
                tool: "read_note",
                label: "Read note",
                kind: "read",
                status: "done",
                detail: "v1",
                duration_ms: 2,
                target: "Disconnect target (v1)",
              },
            }),
          );
          await l(".agent-step-target").filter({ hasText: "Disconnect target" }).waitFor();
          await held.close();
          await l(".chat-error").filter({ hasText: copy.requestFailed }).waitFor();
          await l(".chat-pending-recovery:visible").waitFor();
          assert.equal(await page.locator(".agent-live-turn").count(), 0);
          assert.equal(
            await page.locator(".agent-stream").evaluate((el) => String(el.textContent || "").includes("Disconnect target")),
            false,
          );
          assert.equal(await page.evaluate((k) => sessionStorage.getItem(k) !== null, key), true);
          await page.waitForTimeout(250);
          assert.equal(held.calls.length, 1, "no duplicate POST after disconnect");
          // Explicit retry reuses the fingerprint/turn id and creates one pair.
          await l(".agent-composer-input:visible").fill("Disconnect before");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(2);
          const body2 = JSON.parse(held.calls[1].body);
          assert.equal(body2.turn_id, body1.turn_id);
          assert.equal(body2.expected_session_rev, body1.expected_session_rev);
          const recovered = appendHeldResult(chats, body2, {
            mode: "llm_rag",
            source_truncated: false,
            replace_allowed: false,
            action: "ask",
            answer: "Recovered before answer",
            insertable_markdown: "Recovered before answer",
            suggested_title: "",
            citations: [],
            suggested_links: [],
            tasks: [],
            steps: [],
          });
          await held.pushText(rec({ type: "status", stage: "generating" }));
          await held.pushText(rec({ type: "done", result: recovered }));
          await page.getByText("Recovered before answer", { exact: true }).waitFor();
          assert.equal(await page.evaluate((k) => sessionStorage.getItem(k), key), null);
          assert.equal(held.calls.length, 2);
          const entry = chats.all.get(sid);
          assert.equal(entry.messages.length, 2);
          assert.equal(await page.locator(".agent-msg-user").count(), 1);
          assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 1);

          // Malformed terminal retains the marker and clears the preview.
          await l(".agent-composer-input:visible").fill("Malformed turn");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(3);
          const body3 = JSON.parse(held.calls[2].body);
          await held.pushText(rec({ type: "status", stage: "searching" }));
          await l('.agent-steps-box[data-live="true"]').waitFor();
          await held.pushText('{"type":"done","result":');
          await held.close();
          await l(".chat-error").filter({ hasText: copy.requestFailed }).waitFor();
          await l(".chat-pending-recovery:visible").waitFor();
          assert.equal(await page.locator(".agent-live-turn").count(), 0);
          assert.equal(await page.evaluate((k) => sessionStorage.getItem(k) !== null, key), true);
          assert.equal(held.calls.length, 3);
          const discardMalformed = page.waitForResponse(
            (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/pending/discard"),
          );
          await l(".chat-pending-recovery:visible").locator("button").last().click();
          assert.equal((await discardMalformed).status(), 200);
          await page.waitForFunction((k) => sessionStorage.getItem(k) === null, key);
          await l(".chat-pending-recovery:visible").waitFor({ state: "hidden" });

          // Explicit Stop aborts, clears live rows, and retains the uncertain marker.
          await l(".agent-composer-input:visible").fill("Stop turn");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(4);
          const body4 = JSON.parse(held.calls[3].body);
          await held.pushText(rec({ type: "status", stage: "searching" }));
          await held.pushText(
            rec({
              type: "step_start",
              id: 1,
              step: { tool: "read_note", label: "Read note", kind: "read", status: "running", detail: "" },
            }),
          );
          await held.pushText(
            rec({
              type: "step_end",
              id: 1,
              step: {
                tool: "read_note",
                label: "Read note",
                kind: "read",
                status: "done",
                detail: "v1",
                duration_ms: 3,
                target: "Stop target (v1)",
              },
            }),
          );
          await l(".agent-step-target").filter({ hasText: "Stop target" }).waitFor();
          await l(".agent-send-btn:visible").click();
          await l(".chat-error").filter({ hasText: copy.interrupted }).waitFor();
          await l(".chat-pending-recovery:visible").waitFor();
          assert.equal(await page.locator(".agent-live-turn").count(), 0);
          assert.equal(
            await page.locator(".agent-stream").evaluate((el) => String(el.textContent || "").includes("Stop target")),
            false,
          );
          assert.equal(await page.evaluate((k) => sessionStorage.getItem(k) !== null, key), true);
          assert.equal(held.calls.length, 4, "no duplicate POST after Stop");
          await page.waitForTimeout(200);
          assert.equal(held.calls.length, 4);
          assert.equal(await held.pushText(rec({ type: "heartbeat" })), false, "late bytes ignored after stop");
          const discardStop = page.waitForResponse(
            (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/pending/discard"),
          );
          await l(".chat-pending-recovery:visible").locator("button").last().click();
          assert.equal((await discardStop).status(), 200);
          await page.waitForFunction((k) => sessionStorage.getItem(k) === null, key);
          await l(".chat-pending-recovery:visible").waitFor({ state: "hidden" });

          // Disconnect after fixture commit keeps the marker; reload + recover route 409 stays distinct.
          await l(".agent-composer-input:visible").fill("Disconnect after");
          await l(".agent-send-btn:visible").click();
          await held.waitForCall(5);
          const body5 = JSON.parse(held.calls[4].body);
          const committedEntry = chats.all.get(sid);
          await held.pushText(rec({ type: "status", stage: "generating" }));
          await l('.agent-steps-box[data-live="true"]').waitFor();
          const committed = appendHeldResult(chats, body5, {
            mode: "llm_rag",
            source_truncated: false,
            replace_allowed: false,
            action: "ask",
            answer: "Committed after answer",
            insertable_markdown: "Committed after answer",
            suggested_title: "",
            citations: [],
            suggested_links: [],
            tasks: [],
            steps: [
              {
                tool: "read_note",
                label: "raw",
                kind: "read",
                status: "done",
                detail: "v1",
                target: "Committed target (v1)",
                duration_ms: 1,
              },
            ],
          });
          committedEntry.pending = {
            turn_id: body5.turn_id,
            expected_session_rev: body5.expected_session_rev,
            status: "pending_projection",
          };
          void committed;
          await held.close();
          await l(".chat-error").filter({ hasText: copy.requestFailed }).waitFor();
          await l(".chat-pending-recovery:visible").waitFor();
          assert.equal(await page.evaluate((k) => sessionStorage.getItem(k) !== null, key), true);
          assert.equal(await page.locator(".agent-live-turn").count(), 0);
          await page.waitForTimeout(200);
          assert.equal(held.calls.length, 5, "no duplicate POST after committed disconnect");
          await page.reload();
          await openAI(page);
          await l(".chat-pending-recovery:visible").waitFor();
          await page.locator(".agent-stream").getByText("Committed after answer", { exact: true }).waitFor();
          assert.equal(await page.evaluate((k) => sessionStorage.getItem(k) !== null, key), true);
          assert.equal(held.calls.length, 5);
          state.recoverConflict = true;
          const conflictRecover = page.waitForResponse(
            (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/recover"),
          );
          await l(".chat-pending-recovery:visible").locator("button").first().click();
          assert.equal((await conflictRecover).status(), 409);
          await l(".chat-pending-recovery:visible").filter({ hasText: copy.recoveryConfigChanged }).waitFor();
          assert.equal(await page.evaluate((k) => sessionStorage.getItem(k) !== null, key), true);
          assert.equal(held.calls.length, 5, "recovery 409 does not resubmit the turn");
          const resolvedRecover = page.waitForResponse(
            (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/recover"),
          );
          await l(".chat-pending-recovery:visible").locator("button").first().click();
          assert.equal((await resolvedRecover).status(), 200);
          await page.waitForFunction((k) => sessionStorage.getItem(k) === null, key);
          await l(".chat-pending-recovery:visible").waitFor({ state: "hidden" });
          await page.waitForTimeout(120);
          assert.equal(held.calls.length, 5);
          assert.equal(
            await page.locator(".agent-stream").getByText("Committed after answer", { exact: true }).count(),
            1,
          );
          assert.equal(
            await page.locator(".agent-stream .agent-user-bubble").filter({ hasText: "Disconnect after" }).count(),
            1,
          );
          assert.deepEqual(errors, []);
          console.log("PASS held sessions disconnect", width, ko ? "ko" : "en", theme);
        }
        const unexpectedConsole = consoleErrors.filter(
          (text) => !/Failed to load resource: the server responded with a status of (401|403|409|429|503)/.test(text),
        );
        assert.deepEqual(unexpectedConsole, [], "console errors");
      } catch (e) {
        console.error(
          "FAIL held sessions",
          scenario,
          width,
          ko ? "ko" : "en",
          theme,
          e.stack.slice(0, 1800),
          errors,
          consoleErrors,
          (await page.locator("body").innerText()).slice(-900),
        );
        process.exitCode = 1;
      } finally {
        await page.close();
      }
    }
  } finally {
    void copy;
  }
}
