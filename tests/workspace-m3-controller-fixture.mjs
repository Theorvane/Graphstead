/** Execute the ENTIRE production M3 controller against deterministic injected APIs.
 * Not PostgreSQL, authorization, ranking, inference or persistence acceptance.
 * Uses the real web bundle, CSS/CSP, TLS bridge, Orca and native Chromium helpers.
 * Set the same GRAPHSTEAD_BROWSER_CLI/PLAYWRIGHT_MODULE/CHROMIUM as the live runner.
 */
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import * as MD from "../frontend/domain/markdown.ts";

assert.ok(process.env.GRAPHSTEAD_BROWSER_CLI, "Set GRAPHSTEAD_BROWSER_CLI");
const root=mkdtempSync(join(tmpdir(),"graphstead-m3-controller--"));
const secrets=join(root,"secrets"),tls=join(secrets,"tls");mkdirSync(tls,{recursive:true,mode:0o700});
const fixtureSha256=createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex");
const revision=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
const password=randomBytes(24).toString("base64url"),nonce=randomBytes(24).toString("base64url");
const users=new Map([["owner",{username:"owner",password,role:"owner"}]]),sessions=new Map(),notes=new Map(),collections=new Map();
const navPrefs={rev:0,updated_at:null,pinned_note_ids:[],recent_note_ids:[],recent_enabled:true,section_order:["favorites","recent","shared","collections","pages"],section_hidden:[],section_collapsed:[],landing_note_id:null};
const trace=[],logins=[];let origin;
const output="test-results/m3-search/controller-isolated";mkdirSync(output,{recursive:true});
writeFileSync(join(tls,"ca.conf"),"[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Isolated M3 controller fixture\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n",{mode:0o600});
const cert=spawnSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-config",join(tls,"ca.conf"),"-keyout",join(tls,"server.key"),"-out",join(tls,"ca.crt")],{stdio:"ignore"});
if(cert.status!==0){rmSync(root,{recursive:true,force:true});throw Error("Private local certificate generation failed");}
const staticFile=name=>{
  if(!/^[a-zA-Z0-9._-]+$/.test(name)&&!["vendor/theorvane/src/styles.css","vendor/theorvane/tokens/tokens.css","vendor/theorvane/themes/theorvane.css"].includes(name))return null;
  const built=join("frontend/dist",name),source=join("app/static",name);
  return existsSync(built)?built:existsSync(source)?source:null;
};
const visible=(note,user)=>!note.deleted&&(user.role==="owner"||!note.restricted);
const list=user=>[...notes.values()].filter(n=>visible(n,user));
const edges=user=>{
  const allowed=list(user),ids=new Set(allowed.map(n=>n.id));
  return allowed.flatMap(n=>[...n.body.matchAll(/\[\[id:([0-9a-f-]+)/g)].filter(m=>ids.has(m[1])).map(m=>({source:n.id,target:m[1],kind:"wikilink"})));
};
const html=(body,user)=>{
  if(process.env.GRAPHSTEAD_EDITOR_NEGATIVE==="preview-placeholder"&&body==="Continuous typing 한국어")return "<p>…</p>";
  // Pure approved backend rendering, including BOM paragraph behavior; no stores/providers.
  const targets=Object.fromEntries((user?list(user):[]).flatMap(n=>[["id:"+n.id,n.id],[n.title,n.id]]));
  const result=spawnSync('.venv/bin/python',['-c','import json,sys;from app.domain.preview import render_preview;x=json.load(sys.stdin);print(json.dumps(render_preview({"body":x["body"]},lambda target:x["targets"].get(target))))'],{input:JSON.stringify({body,targets}),encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,'Pure preview renderer fixture');return JSON.parse(result.stdout).html;
};
const server=createServer({key:readFileSync(join(tls,"server.key")),cert:readFileSync(join(tls,"ca.crt"))},async(req,res)=>{
  const url=new URL(req.url,"https://127.0.0.1"),path=url.pathname;
  res.setHeader("Cache-Control","no-store");
  res.setHeader("Content-Security-Policy",`default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
  const reply=(status,data)=>{
    trace.push({method:req.method,path:path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,":synthetic-id"),status});
    res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(data));
  };
  try{
    if(path==="/"){res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(readFileSync("app/static/index.html","utf8").replaceAll("__STYLE_NONCE__",nonce));return;}
    if(path.startsWith("/static/")){
      const file=staticFile(path.slice(8));if(!file){res.writeHead(404).end();return;}
      const type=file.endsWith(".css")?"text/css":file.endsWith(".js")?"text/javascript":file.endsWith(".svg")?"image/svg+xml":file.endsWith(".woff2")?"font/woff2":"application/octet-stream";
      res.writeHead(200,{"Content-Type":type});res.end(readFileSync(file));return;
    }
    let text="";for await(const chunk of req){text+=chunk;if(text.length>1024*1024)throw Error("Bounded fixture body");}
    const body=text?JSON.parse(text):{};
    if(path==="/api/setup/status"){reply(200,{enabled:false});return;}
    if(path==="/api/login"){
      const user=users.get(body.username),ok=user&&body.password===user.password;
      logins.push({actor:user?.role==="owner"?"owner":"member",status:ok?200:401});
      if(!ok){reply(401,{detail:"Invalid login"});return;}
      const token=randomBytes(32).toString("base64url"),csrf=randomBytes(24).toString("base64url");sessions.set(token,{user,csrf});
      res.setHeader("Set-Cookie",`__Host-wiki=${token}; Secure; HttpOnly; SameSite=Strict; Path=/`);reply(200,{csrf});return;
    }
    const token=(req.headers.cookie||"").split(";").map(s=>s.trim()).find(s=>s.startsWith("__Host-wiki="))?.slice(12),session=sessions.get(token);
    if(!session){reply(401,{detail:"Authentication required"});return;}
    const user=session.user;
    if(req.method!=="GET"&&req.headers["x-csrf"]!==session.csrf){reply(403,{detail:"CSRF required"});return;}
    // Deterministic asynchronous reads exercise the real client lifecycle.
    if(req.method==="GET")await new Promise(resolve=>setTimeout(resolve,path.startsWith("/api/search")?40:15));
    if(path==="/api/session"){reply(200,{csrf:session.csrf,user:{id:user.username,username:user.username,display_name:"Synthetic fixture",is_admin:user.role==="owner"},workspace_id:"fixture-workspace",role:user.role});return;}
    if(path==="/api/logout"){sessions.delete(token);res.setHeader("Set-Cookie","__Host-wiki=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");reply(200,{ok:true});return;}
    if(path==="/api/workspaces"&&process.env.GRAPHSTEAD_EDITOR_NEGATIVE==="missing-workspace"){reply(200,[]);return;}
    if(path==="/api/workspaces"){reply(200,[{id:"fixture-workspace",name:"Synthetic workspace",role:user.role}]);return;}
    if(["/api/shared-notes","/api/plugins/installed"].includes(path)){reply(200,[]);return;}
    if(path==="/api/knowledge/artifacts"){reply(404,{detail:"Not found"});return;}
    if(path.startsWith("/api/knowledge/adoptions/")){reply(404,{detail:"Adoption unavailable"});return;}
    if(path==="/api/workspace/me/navigation"){
      if(req.method==="PUT"){const {expected_rev,visit_note_id,clear_recent,...changes}=body;if(expected_rev!==navPrefs.rev){reply(409,{detail:"navigation_stale"});return;}Object.assign(navPrefs,changes);if(clear_recent)navPrefs.recent_note_ids=[];if(visit_note_id&&navPrefs.recent_enabled)navPrefs.recent_note_ids=[visit_note_id,...navPrefs.recent_note_ids.filter(id=>id!==visit_note_id)].slice(0,50);navPrefs.rev++;}
      reply(200,navPrefs);return;
    }
    if(path==="/api/properties"){reply(200,[]);return;}
    if(/^\/api\/notes\/[^/]+\/properties$/.test(path)){
      const nid=path.split("/")[3];
      if(req.method==="GET"){reply(200,{note_id:nid,properties_rev:0,properties:{},definitions:[],collections:[]});return;}
      if(!Number.isInteger(body.expected_rev)||body.expected_rev<0){reply(400,{detail:"Invalid expected_rev"});return;}
      if(body.expected_rev!==0){reply(409,{detail:"properties_changed"});return;}
      reply(200,{note_id:nid,properties_rev:1,properties:body.properties||{},changed:false});return;
    }
    if(path==="/api/collections"){
      const formatCollection=(collection,language="ko")=>{const kinds=["table","board","gallery","list"];const names=language==="en"?{table:"Table",board:"Board",gallery:"Gallery",list:"List"}:{table:"표",board:"보드",gallery:"갤러리",list:"목록"};const views=kinds.map(kind=>({id:"view-"+kind,name:names[kind],kind,visible_properties:[],widths:{},filters:[],filter_match:"and",sorts:[],group_by:null,date_property_id:null}));return {id:collection.id,workspace_id:"fixture-workspace",name:collection.name,icon:collection.icon,description:collection.description,properties:collection.properties,views,default_view_id:collection.default_view_id??"view-table",default_view_kind:"table",rev:collection.rev,content_rev:collection.content_rev,created:collection.created,updated:collection.updated,item_count:0,document_count:0};};
      if(req.method==="GET"){const lang=url.searchParams.get("lang")==="en"?"en":"ko";reply(200,{collections:[...collections.values()].map(c=>formatCollection(c,lang)),has_more:false,next_offset:null});return;}
      const id=randomUUID(),collection={id,workspace_id:"fixture-workspace",name:body.name,icon:"i:table",description:"",properties:[],views:[],default_view_id:null,rev:1,content_rev:1,created:"2026-12-27T00:00:00Z",updated:"2026-12-27T00:00:00Z"};collections.set(id,collection);reply(200,formatCollection(collection,body.lang==="en"?"en":"ko"));return;
    }
    const colMatch=path.match(/^\/api\/collections\/([^/]+)(?:\/(query))?$/);
    if(colMatch){const collection=collections.get(colMatch[1]);if(!collection){reply(404,{detail:"Collection not found"});return;}const lang=(body.lang||url.searchParams.get("lang"))==="en"?"en":"ko";const formatCollection=()=>({id:collection.id,workspace_id:"fixture-workspace",name:collection.name,icon:collection.icon,description:collection.description,properties:collection.properties,views:["table","board","gallery","list"].map((kind,i)=>({id:"view-"+kind,name:["표","보드","갤러리","목록"][i],kind,visible_properties:[],widths:{},filters:[],filter_match:"and",sorts:[],group_by:null,date_property_id:null})),default_view_id:"view-table",default_view_kind:"table",rev:collection.rev,content_rev:collection.content_rev,created:collection.created,updated:collection.updated,item_count:0,document_count:0});if(colMatch[2]==="query"){reply(200,{collection:formatCollection(),items:[],page:1,page_size:50,item_count:0,document_count:0,matched_count:0,has_more:false,group_totals:[],rev:collection.rev,content_rev:collection.content_rev});return;}reply(200,{collection:formatCollection()});return;}
    if(path==="/api/agent/settings"){reply(200,{enabled:false,provider_id:null,config_id:null,base_url:"",model:"",has_api_key:false,reasoning_effort:null,providers:[]});return;}
    if(path==="/api/agent/models"){reply(200,{config_id:null,groups:[]});return;}
    if(path==="/api/status"){reply(200,{total:list(user).length,indexed:list(user).length,jobs:[],embedding:"injected fixture; no inference",revision});return;}
    if(path==="/api/organization/settings"||path==="/api/jev/settings"){
      if(user.role!=="owner"){reply(403,{detail:"Owner required"});return;}
      reply(200,{enabled:false,rev:1,configured:false,sources:[]});return;
    }
    if(path==="/api/notes"){
      if(req.method==="GET"){reply(200,list(user).sort((a,b)=>a.title.localeCompare(b.title)));return;}
      const id=randomUUID();notes.set(id,{id,title:body.title,body:body.body,rev:1,indexed:1,updated:"2026-12-27T00:00:00Z",notebook:"Synthetic",parent_id:null,restricted:false});reply(200,{id});return;
    }
    if(path==="/api/workspace/users"){
      if(user.role!=="owner"){reply(403,{detail:"Owner required"});return;}
      const id=randomUUID(),username="member-"+id;users.set(username,{username,password:body.password,role:body.role});reply(200,{id,username,display_name:body.username,role:body.role});return;
    }
    if(path==="/api/workspace/members"){reply(user.role==="owner"?200:403,user.role==="owner"?[]:{detail:"Owner required"});return;}
    if(path==="/api/graph"){reply(200,{nodes:list(user).map(({id,title})=>({id,title})),edges:edges(user)});return;}
    if(path.startsWith("/api/backlinks/")){
      const id=path.slice(15);reply(200,edges(user).filter(e=>e.target===id).map(e=>({id:e.source,title:notes.get(e.source).title,revision:1,kind:"wikilink",context:"Synthetic incoming reference"})));return;
    }
    if(path==="/api/search"){
      const query=url.searchParams.get("q")||"",mode=url.searchParams.get("mode");res.setHeader("X-Semantic-Available",mode==="keyword"?"false":"true");
      reply(200,list(user).filter(n=>mode==="semantic"||n.body.toLowerCase().includes(query.toLowerCase())).map(n=>({id:n.id,title:n.title,score:1,snippet:n.body,passage:n.body,revision:n.rev,anchor:"field-journal",heading:"Field journal",start_line:1,end_line:n.body.split("\n").length,citation_id:n.id+"-1",content_hash:"injected",model_version:"injected",retrieval:[mode==="semantic"?"vector":"lexical"],url:"/?note="+n.id})));return;
    }
    if(path==="/api/preview"){reply(200,{html:html(body.body,user)});return;}
    if(path==="/api/preview-blocks"){reply(200,{html:body.blocks.map(text=>html(text,user))});return;}
    const match=path.match(/^\/api\/notes\/([^/]+)(?:\/(annotations|permissions))?$/);
    if(match){
      const note=notes.get(match[1]);if(!note||!visible(note,user)){reply(404,{detail:"Note not found"});return;}
      if(match[2]==="annotations"){reply(200,{manual:{rev:1,tags:[],categories:[],related:[],suppressions:{}},derived:null,related:[]});return;}
      if(match[2]==="permissions"){
        if(req.method==="PUT"){if(user.role!=="owner"){reply(403,{detail:"Owner required"});return;}note.restricted=body.restricted;reply(200,{ok:true});return;}
        reply(200,{id:note.id,read:true,write:true,admin:user.role==="owner",restricted:note.restricted,parent_id:null,grants:[]});return;
      }
      if(req.method==="DELETE"){note.deleted=true;reply(200,{ok:true});return;}
      if(req.method==="PUT"){if(body.rev!==note.rev){reply(409,{detail:"Note changed; reload"});return;}note.body=body.body;note.title=body.title;note.rev++;note.indexed=note.rev;}
      reply(200,note);return;
    }
    reply(404,{detail:"Unexpected injected route"});
  }catch{reply(500,{detail:"Isolated fixture failure"});}
});

// Keep mock transport stable for the entire bounded controller: no idle socket race.
// Real proxy/TLS connection lifetime remains a separate service acceptance check.
server.keepAliveTimeout=0;

try{
  const build=spawnSync("npm",["--prefix","frontend","run","build"],{encoding:"utf8"});writeFileSync(output+"/build.log",build.stdout+build.stderr);assert.equal(build.status,0);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));origin=`https://127.0.0.1:${server.address().port}`;
  writeFileSync(join(root,"receipt.json"),JSON.stringify({origin,root,project:"graphstead-acceptance-isolated-controller-"+randomUUID()}),{mode:0o600});
  writeFileSync(join(secrets,"owner-access.json"),JSON.stringify({url:origin,username:"owner",password}),{mode:0o600});
  if(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE)assert.ok(["missing-username","wrong-locale","content-mistag","mode-transition","preview-duplicate","legacy-first-paragraph"].includes(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE),"Known source-only negative control");
  if(process.env.GRAPHSTEAD_EDITOR_NEGATIVE)assert.ok(["missing-workspace","preview-placeholder"].includes(process.env.GRAPHSTEAD_EDITOR_NEGATIVE));
  const focusedOnly=process.env.GRAPHSTEAD_M3_FOCUSED_ONLY==="1";
  const languageNegative=process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE,negative=process.env.GRAPHSTEAD_M3_LEGACY_MODE_NEGATIVE==="1"||Boolean(languageNegative),runDir=output+(focusedOnly?"/focused-positive":process.env.GRAPHSTEAD_M3_EDITOR_ONLY==="1"?"/editor-"+(process.env.GRAPHSTEAD_EDITOR_NEGATIVE||"positive"):languageNegative?"/language-negative-"+languageNegative:negative?"/negative":"/positive");mkdirSync(runDir,{recursive:true});
  const editorOnly=process.env.GRAPHSTEAD_M3_EDITOR_ONLY==="1";
  if(editorOnly){const probe=spawn(process.execPath,["tests/editor-brand-browser.mjs"],{env:{...process.env,GRAPHSTEAD_ACCEPTANCE_RECEIPT:join(root,"receipt.json"),GRAPHSTEAD_EDITOR_BRAND_REPORT:runDir+"/brand-probe.json"},stdio:["ignore","pipe","pipe"]});let probeLog="";probe.stdout.on("data",b=>probeLog+=b);probe.stderr.on("data",b=>probeLog+=b);const timer=setTimeout(()=>probe.kill(),120000);const status=await new Promise(resolve=>probe.on("exit",resolve));clearTimeout(timer);writeFileSync(runDir+"/brand-probe.log",probeLog);assert.equal(status,0);}
  const child=spawn(process.execPath,[focusedOnly?"tests/workspace-focused-browser.mjs":editorOnly?"tests/editor-browser.mjs":"tests/workspace-m3-browser.mjs"],{env:{...process.env,GRAPHSTEAD_ACCEPTANCE_RECEIPT:join(root,"receipt.json"),GRAPHSTEAD_M3_REPORT_DIR:runDir,GRAPHSTEAD_EDITOR_REPORT:runDir+"/report.json",GRAPHSTEAD_FOCUSED_REPORT_DIR:runDir,...(editorOnly?{GRAPHSTEAD_RECONCILIATION:"1"}:{})},stdio:["ignore","pipe","pipe"]});
  let log="";child.stdout.on("data",b=>{log+=b});child.stderr.on("data",b=>{log+=b});const code=await new Promise(resolve=>child.on("exit",resolve));writeFileSync(runDir+"/controller.log",log);
  const result=JSON.parse(readFileSync(runDir+"/report.json","utf8"));
  result.execution="ENTIRE production controller with injected deterministic APIs; NOT real service/persistence/authorization/ranking proof";
  result.controllerSha256=createHash("sha256").update(readFileSync(focusedOnly?"tests/workspace-focused-browser.mjs":editorOnly?"tests/editor-browser.mjs":"tests/workspace-m3-browser.mjs")).digest("hex");
  result.fixtureSha256=fixtureSha256;
  result.mockLoginAttempts=logins;result.mockRequestCount=trace.length;result.mockTrace=trace;result.processExit=code;
  for(const capture of result.captures||[]){if(!capture.capture.native){const source=capture.capture.path;assert.equal(basename(dirname(source)),"orca-browser-screenshots");assert.match(basename(source),/^[0-9a-f-]+-screenshot\.png$/);const target=join(runDir,basename(source));writeFileSync(target,readFileSync(source));rmSync(source);capture.capture.path=target;}}
  writeFileSync(runDir+"/report.json",JSON.stringify(result,null,2));
  if(focusedOnly){assert.equal(code,0,log.slice(-2500));assert.equal(result.passed,true);assert.equal(result.cases.length,4);assert.equal(logins.length,1);assert.equal(result.providerCalls,0);}
  else if(editorOnly){if(process.env.GRAPHSTEAD_EDITOR_NEGATIVE){assert.notEqual(code,0);assert.equal(result.passed,false);const expected=process.env.GRAPHSTEAD_EDITOR_NEGATIVE==="missing-workspace"?"Authenticated workspace identity must be unambiguous":"Bounded UI readiness deadline";assert.ok(result.failures.some(n=>n.includes(expected)));}else{assert.equal(code,0,log.slice(-2500));assert.equal(result.passed,true);assert.equal(logins.length,4);}assert.ok(logins.every(x=>x.status===200));assert.equal([...notes.values()].filter(n=>!n.deleted).length,0);}
  else if(negative){assert.notEqual(code,0);const expected={"missing-username":"genuine supplied owner username","wrong-locale":"selected document locale","content-mistag":"user title is neutral","mode-transition":"Source selected explicitly","preview-duplicate":"preview renders the actual mixed-language fixture","legacy-first-paragraph":"preview renders the actual mixed-language fixture"}[languageNegative];if(languageNegative){assert.ok(expected);assert.ok((result.language?.failure||result.failures.join(" " )).includes(expected));}else assert.ok(result.failures.some(s=>s.includes("negative control: legacy Blocks assumption")));}
  else{assert.equal(code,0,log.slice(-2500));assert.equal(result.passed,true);if(process.env.GRAPHSTEAD_M3_LANGUAGE_ONLY==="1"){assert.equal(result.language.pass,true);assert.equal(result.language.cases.length,16);assert.equal(logins.length,2);}else{assert.equal(result.tocKeyboard.length,4);assert.equal(result.keyboardFocus.length,8);assert.equal(logins.length,3);}assert.ok(logins.every(x=>x.status===200));assert.equal([...notes.values()].filter(n=>!n.deleted).length,0,"Controller cleans all created fixtures");}
  console.log(JSON.stringify({negative:negative||Boolean(process.env.GRAPHSTEAD_EDITOR_NEGATIVE),checks:result.checks.length,tocCases:result.tocKeyboard?.length,focusCases:result.keyboardFocus?.length,logins:logins.length,exit:code,expected:true}));
}finally{
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));sessions.clear();users.clear();notes.clear();rmSync(root,{recursive:true,force:true});
  writeFileSync(output+"/cleanup.json",JSON.stringify({privateTlsCredentialRootRemoved:!existsSync(root),mockServerClosed:!server.listening,mockSessionMemoryCleared:sessions.size===0},null,2));
}
