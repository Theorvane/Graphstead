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
  page.setDefaultTimeout(5500);
  const errors = [], nav = navigationFixture(), runs = [];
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
    if(k.startsWith("/agent/sessions"))return chats.serve(route);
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
      runs.push(body);
      return route.fulfill({json:{
        ...chats.append(body,"Answer "+runs.length),answer:"Answer "+runs.length,mode:"llm_rag",action:"ask",replace_allowed:false,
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
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await l("#note-title").waitFor();
    if(width===390) await l("[data-sidebar-toggle=true]:visible").click();
    await page.locator(".nav-quick-item:visible").getByText(ko?"AI 에이전트":"AI agent",{exact:true}).click();
    await l(".agent-composer-model:visible").getByText(/One/).waitFor();
    const scope=l(".agent-scope-select:visible");
    assert.equal(await scope.inputValue(),"workspace");
    await scope.selectOption("chat");
    await l(".chat-context-off").getByText(ko?"워크스페이스 도구 꺼짐":"Workspace tools off",{exact:true}).waitFor();
    for(const [i,q] of ["ㅎㅇ","문서 뭐 있어","현재 워크스페이스 이름"].entries()){
      if(i===1) await l(".chat-switch-ws").click();
      await l(".agent-composer-input:visible").fill(q);
      await l(".agent-send-btn:visible").click();
      await page.getByText("Answer "+(i+1),{exact:true}).first().waitFor();
      assert.equal(runs[i].prompt,q);
      assert.equal(runs[i].scope,i?"workspace":"chat");
      assert.equal(runs[i].note_id,i?"a":null);
      assert.equal(runs[i].action,undefined);
    }
    assert.equal(await page.getByText(ko?"본문 교체":"Replace page",{exact:true}).count(),0);
    await l(".agent-steps-toggle").click();
    for(const cls of ["ok","err"]) await l(".agent-steps-list .agent-step-"+cls+" svg").waitFor();
    await l(".agent-cite-pill").click();
    await page.waitForFunction(()=>document.querySelector("#note-title")?.value==="Page b");
    assert.deepEqual(errors,[]);
    console.log("PASS",width,ko?"ko":"en");
  } catch(e) {
    console.error(width,ko,e.message,errors,runs, (await page.locator("body").innerText()).slice(-450));
    process.exitCode=1;
  } finally { await page.close(); }
}
try {
  for(const width of [1280,390]) for(const ko of [true,false]) await check(width,ko);
} finally {await browser.close();}
