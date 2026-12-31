// Synthetic focused renderer/RAG/ordering acceptance; only disposable loopback receipts.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {fork,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import https from 'node:https';
import {createHash,randomBytes} from 'node:crypto';
import * as MD from '../frontend/domain/markdown.ts';
const root=process.cwd(),receipt=JSON.parse(readFileSync(process.env.GRAPHSTEAD_ACCEPTANCE_RECEIPT,'utf8'));
const origin=new URL(receipt.origin);assert.equal(origin.hostname,'127.0.0.1');assert.match(receipt.project,/^graphstead-acceptance-/);
const access=JSON.parse(readFileSync(receipt.root+'/secrets/owner-access.json','utf8')),ca=readFileSync(receipt.root+'/secrets/tls/ca.crt');
const output=process.env.GRAPHSTEAD_FOCUSED_REPORT_DIR||'test-results/m3-focused';mkdirSync(output,{recursive:true});
const report={head:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),checks:[],cases:[],instrumentation:'Stale-query case delays a genuine server search response; no replacement status/body; not timing-neutral',authLogins:0,providerCalls:0,canonicalGetRetryCount:0};
const check=(name,value)=>{assert.ok(value,name);report.checks.push(name);};
async function bounded(promise,label){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),15000)})]);}finally{clearTimeout(timer);}}
let collectionIds=[];
let cookie='',csrf='',authenticated=false,browser,proxyProcess,noteId,lastContext,lastPage;
function isAuthorizedReadRetry(text){
 try{const parsed=JSON.parse(text);return parsed!==null&&typeof parsed==='object'&&!Array.isArray(parsed)&&Object.getPrototypeOf(parsed)===Object.prototype&&Object.hasOwn(parsed,'detail')&&parsed.detail==='Access changed; retry request';}catch{return false;}
}
async function api(method,path,body,expectedStatus,attempt=0){return new Promise((resolve,reject)=>{
 report.canonicalGetRetryCount??=0;
 const pathClass=path.startsWith('/notes/')?'note':path.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,':synthetic-id'),phase=report.retryPhase||'acceptance';
 let settled=false;
 const finish=(status,outcome,error,value)=>{if(settled)return;settled=true;if(method==='GET'){const event={method,pathClass,phase,status,outcome,retryCount:attempt};(report.readRetryResults??=[]).push(event);console.log(JSON.stringify({event:'canonical-get-complete',...event}));}if(error)reject(error);else resolve(value);};
 const data=body===undefined?undefined:JSON.stringify(body);
 const req=https.request(new URL('/api'+path,origin),{method,ca,headers:{Origin:origin.origin,Cookie:cookie,'X-CSRF':csrf,...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{})}},res=>{
  let text='';res.on('error',error=>finish(res.statusCode,'response-error',error));res.on('aborted',()=>finish(res.statusCode,'response-aborted',Error('Synthetic API response aborted')));res.on('close',()=>{if(!res.complete||!res.readableEnded)finish(res.statusCode,'response-interrupted',Error('Synthetic API response interrupted'));});
  res.on('data',x=>{if(!settled)text+=x;});res.on('end',()=>{if(settled)return;if(res.headers['set-cookie'])cookie=res.headers['set-cookie'][0].split(';')[0];
  if(method==='GET'&&res.statusCode===409&&attempt<3&&isAuthorizedReadRetry(text)){
   const event={method,pathClass,phase,status:409,retry:attempt+1};(report.readRetries??=[]).push(event);report.canonicalGetRetryCount++;
   settled=true;console.log(JSON.stringify({event:'canonical-get-retry',...event}));setTimeout(()=>api(method,path,body,expectedStatus,attempt+1).then(resolve,reject),100);return;
  }
  let value,invalidJson=false;try{value=JSON.parse(text)}catch{invalidJson=true;}
  if(expectedStatus!==undefined)return finish(res.statusCode,res.statusCode===expectedStatus&&!invalidJson?'expected-status':'unexpected-status',res.statusCode!==expectedStatus?Error("Planned negative status mismatch "+res.statusCode):invalidJson?Error('Non-JSON synthetic API response'):null,value);
  if(res.statusCode>=400){report.firstApiFailure??={method,pathClass,status:res.statusCode,detail:invalidJson?'non-JSON response':typeof value?.detail==='string'?value.detail.slice(0,120):'structured'};return finish(res.statusCode,'http-error',Error('Synthetic API failed '+res.statusCode));}
  finish(res.statusCode,invalidJson?'invalid-json':'success',invalidJson?Error('Non-JSON synthetic API response'):null,value);});
 });req.setTimeout(15000,()=>req.destroy(Error('Bounded API deadline')));req.on('error',error=>finish(null,'transport-error',error));req.end(data);
});}
async function until(read,test,label,limit=120){for(let i=0;i<limit;i++){const value=await read();if(test(value))return value;await new Promise(r=>setTimeout(r,100));}throw Error(label);}
async function search(page,marker,id,revision,locale){
 await page.keyboard.press('Control+k');const input=page.locator('.command-search .q input');await input.waitFor();
 await page.locator('.command-scope button').filter({hasText:locale==='ko'?'본문 검색':'Search content'}).click();
 await page.getByRole('button',{name:locale==='ko'?'단어':'Keyword',exact:true}).click();await input.fill(marker);await input.press('Enter');
 const result=page.locator(`.command-search [role=option][data-note-id="${id}"]`).filter({hasText:marker});await result.waitFor();
 check('one intended passage for exact note/revision',await result.count()===1&&await result.locator('.src').textContent().then(x=>x.includes('v'+revision)));
 await result.click();await page.locator('.cite').waitFor();check('preview matches intended synthetic passage',await page.locator('.cite blockquote').textContent().then(x=>x.includes(marker)));
 return input;
}
try{
 csrf=(await api('POST','/login',{username:access.username,password:access.password})).csrf;authenticated=true;report.authLogins++;
 check('exact-head actual service', (await api('GET','/status')).revision===report.head);
 check('derived artifacts remain default off',(await api('GET','/knowledge/artifacts',undefined,404)).detail==='Not found');
 for(const action of ['preview','confirm'])check('adoption '+action+' remains unavailable',(await api('POST','/knowledge/adoptions/'+action,{},404)).detail==='Adoption unavailable');
 const marker='M3FocusedNeedle'+randomBytes(6).toString('hex');
 for(const name of ['Synthetic order A','Synthetic order B'])collectionIds.push((await api('POST','/collections',{name,template:'blank'})).id);
 noteId=(await api('POST','/notes',{title:'Synthetic focused source',body:'\ufeff# Focused source\r\n\r\n'+marker+' Cafe\u0301 日本語 한국어.\r\n'})).id;
 proxyProcess=fork(root+'/tests/editor-proxy.mjs',[process.env.GRAPHSTEAD_ACCEPTANCE_RECEIPT],{stdio:['ignore','ignore','pipe','ipc']});const [ready]=await once(proxyProcess,'message');const proxy=ready.url;
 const {chromium}=await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE);browser=await chromium.launch({headless:true,executablePath:process.env.GRAPHSTEAD_CHROMIUM});
 for(const locale of ['en','ko'])for(const continuous of [false,true]){
  const width=continuous?390:1440,theme=locale==='ko'?'dark':'light';
  const context=await browser.newContext({viewport:{width,height:width===390?844:900},permissions:['clipboard-read','clipboard-write']});
  await context.addCookies([{name:'wiki-editor',value:cookie.slice(cookie.indexOf('=')+1),url:proxy,httpOnly:true,sameSite:'Strict'}]);
  await context.addInitScript(({locale,continuous,theme})=>{localStorage.setItem('graphstead-lang',locale);localStorage.setItem('graphstead-continuous',String(continuous));localStorage.setItem('wiki-theme',theme)},{locale,continuous,theme});
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',request=>{if(request.method()==='POST'&&new URL(request.url()).pathname.startsWith('/api/agent/'))report.providerCalls++;});
  await page.goto(proxy+'/?note='+noteId);await page.locator('#blocks').waitFor();
  check('selected locale/theme/renderer',await page.evaluate(({locale,theme,continuous})=>document.documentElement.lang===locale&&document.documentElement.dataset.theme===theme&&document.querySelector('#blocks').classList.contains('notion-canvas')===continuous,{locale,theme,continuous}));
  if(locale==='en'&&!continuous){
   let releaseA,receivedA,finishedA;const gateA=new Promise(r=>releaseA=r),readyA=new Promise(r=>receivedA=r),doneA=new Promise(r=>finishedA=r);
   const patternA='**/api/collections/'+collectionIds[0]+'?*';
   const slowA=async route=>{try{const response=await route.fetch();receivedA(response.status());await gateA;await route.fulfill({response});}finally{finishedA();}};
   await page.route(patternA,slowA);
   await page.locator('#side .nav-collection-row').filter({hasText:'Synthetic order A'}).click();check('collection A uses genuine successful response',await bounded(readyA,'collection A response')===200);
   await page.locator('#side .nav-collection-row').filter({hasText:'Synthetic order B'}).click();await page.waitForFunction(()=>document.querySelector('.col-name-input')?.value==='Synthetic order B');
   releaseA();await bounded(doneA,'database A delayed completion');await page.unroute(patternA,slowA);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   check('older collection navigation cannot overwrite newer collection',await page.locator('.col-name-input').inputValue()==='Synthetic order B');
   await page.goto(proxy+'/?note='+noteId);await page.locator('#blocks').waitFor();
  }
  const before=await api('GET','/notes/'+noteId),projected=before.body.replace(/\r\n?/g,'\n')+'\n\nSaved '+locale+' '+continuous;
  const modes={en:['Editor','Source','Split','Preview'],ko:['편집기','원문','분할','미리보기']}[locale];
  await page.getByRole('radio',{name:modes[1],exact:true}).click();await page.locator('.source-live textarea').fill(projected);await page.keyboard.press('Control+s');
  const expected=MD.applyLf(before.body,projected);const saved=await until(()=>api('GET','/notes/'+noteId),n=>n.body===expected&&n.rev===before.rev+1,'Canonical source edit did not persist');
  check('source save preserves BOM CRLF Unicode exact under either renderer',saved.body===expected&&saved.body.startsWith('\ufeff')&&saved.body.includes('Cafe\u0301'));
  await page.getByRole('radio',{name:modes[2],exact:true}).click();await page.locator('.m3-preview').waitFor();check('Split source remains exact',await page.locator('.source-live textarea').inputValue()===projected);
  await page.getByRole('radio',{name:modes[3],exact:true}).click();await page.locator('.m3-preview').waitFor();await page.waitForFunction(text=>document.querySelector('.m3-preview')?.textContent.includes(text),'Saved '+locale+' '+continuous);check('Preview is read-only and actual',await page.locator('.source-live textarea').count()===0&&await page.locator('.m3-preview').textContent().then(x=>x.includes(marker)));
  await page.getByRole('radio',{name:modes[0],exact:true}).click();await page.locator('#blocks').waitFor();
  check('renderer returns without source loss',await page.locator('#blocks').evaluate((n,v)=>n.classList.contains('notion-canvas')===v,continuous)&&(await api('GET','/notes/'+noteId)).body===expected);
  await until(()=>api('GET','/notes/'+noteId),n=>n.indexed===n.rev,'Focused fixture index did not converge',1200);
  let input=await search(page,marker,noteId,saved.rev,locale);
  await page.locator('.command-rag-copy').click();await page.waitForFunction(()=>document.querySelector('#toast')?.textContent.includes('context copied')||document.querySelector('#toast')?.textContent.includes('컨텍스트를 복사'));
  const clip=await page.evaluate(()=>navigator.clipboard.readText());check('live RAG copy contains intended current passage',clip.includes(marker)&&clip.includes('v'+saved.rev));
  await page.evaluate(()=>navigator.clipboard.writeText('synthetic-sentinel'));
  let release,received,finished;const gate=new Promise(r=>release=r),server=new Promise(r=>received=r),done=new Promise(r=>finished=r);
  const pattern='**/api/search?*';const handler=async route=>{try{const response=await route.fetch();received(response.status());await gate;await route.fulfill({response});}catch(error){report.expectedAbortedResponse=String(error.message).includes('abort')||String(error.message).includes('closed');}finally{finished();}};
  await page.route(pattern,handler);await page.locator('.command-rag-copy').click();check('stale test uses genuine successful server response',await bounded(server,'Search response deadline')===200);
  await input.fill(marker+' changed');release();await bounded(done,'Canceled copy completion deadline');await page.unroute(pattern,handler);
  check('query change cancels RAG copy without stale clipboard data',await page.evaluate(()=>navigator.clipboard.readText())==='synthetic-sentinel');
  await input.press('Escape');check('no script errors',errors.length===0);report.cases.push({locale,continuous,width,theme,revision:saved.rev,sourceBytesExact:true});
  if(locale==='ko'&&continuous){lastContext=context;lastPage=page;}else await context.close();
 }
 const current=await api('GET','/notes/'+noteId);await search(lastPage,'M3FocusedNeedle'+(current.body.match(/M3FocusedNeedle([a-f0-9]+)/)?.[1]||''),noteId,current.rev,'ko');
 await lastPage.evaluate(()=>navigator.clipboard.writeText('synthetic-revoked-sentinel'));
 let denied=false;lastPage.on('response',r=>{if(new URL(r.url()).pathname==='/api/notes/'+noteId&&r.status()===401)denied=true;});
 await api('POST','/logout');authenticated=false;await lastPage.locator('.command-rag-copy').click();await lastPage.locator('.login-pane').waitFor();
 check('actual session revocation denies RAG revalidation',denied);
 check('revocation purges cached note and snippets',await lastPage.locator('#app').count()===0&&!await lastPage.locator('body').textContent().then(x=>x.includes('M3FocusedNeedle')));
 check('revoked RAG copy cannot overwrite clipboard',await lastPage.evaluate(()=>navigator.clipboard.readText())==='synthetic-revoked-sentinel');
 check('no agent execution requests',report.providerCalls===0);report.noteCleanup='owned receipt destruction after session revocation';report.passed=true;
}catch(error){report.passed=false;report.failure=error.message;throw error;}
finally{
 report.retryPhase='cleanup';
 if(authenticated){if(noteId)try{const n=await api('GET','/notes/'+noteId);await api('DELETE','/notes/'+noteId,{rev:n.rev});}catch{}try{await api('POST','/logout')}catch{}}
 if(browser)await browser.close();if(proxyProcess&&proxyProcess.exitCode===null){proxyProcess.kill();await once(proxyProcess,'exit');}
 report.probeSha256=createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');writeFileSync(output+'/report.json',JSON.stringify(report,null,2));
 console.log(JSON.stringify({head:report.head,passed:report.passed,checks:report.checks.length,cases:report.cases.length,failure:report.failure,canonicalGetRetryCount:report.canonicalGetRetryCount,acceptanceRetries:(report.readRetries||[]).filter(e=>e.phase==='acceptance').length,cleanupRetries:(report.readRetries||[]).filter(e=>e.phase==='cleanup').length}));
}
