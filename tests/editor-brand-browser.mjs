/** Source-only exact390 brand diagnosis; never real authentication/persistence proof. */
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {fork} from 'node:child_process';
import {once} from 'node:events';
const receipt=JSON.parse(readFileSync(process.env.GRAPHSTEAD_ACCEPTANCE_RECEIPT,'utf8'));
assert.ok(receipt.project.startsWith('graphstead-acceptance-isolated-controller-'));
const access=JSON.parse(readFileSync(receipt.root+'/secrets/owner-access.json','utf8'));
const proxy=fork(new URL('./editor-proxy.mjs',import.meta.url),[process.env.GRAPHSTEAD_ACCEPTANCE_RECEIPT],{stdio:['ignore','ignore','pipe','ipc']});
const [ready]=await once(proxy,'message');
let browser;
const report={sourceOnly:true,cases:[],resources:[]};
try{
 const {chromium}=await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE);
 browser=await chromium.launch({headless:true,executablePath:process.env.GRAPHSTEAD_CHROMIUM});
 const page=await browser.newPage({viewport:{width:390,height:844}});
 page.on('response',r=>{const path=new URL(r.url()).pathname;if(['/static/brand-mark-light.svg','/static/brand-mark-dark.svg','/static/favicon.svg'].includes(path))report.resources.push({path,status:r.status()});});
 await page.goto(ready.url);await page.locator('input[name=username]').waitFor();
 report.loginImages=await page.locator('.brand img').evaluateAll(ns=>ns.map(n=>({source:new URL(n.src).pathname,complete:n.complete,naturalWidth:n.naturalWidth,visible:n.getBoundingClientRect().width>0})));
 assert.equal(report.loginImages.length,2);assert.ok(report.loginImages.every(n=>n.complete&&n.naturalWidth>0));
 await page.locator('input[name=username]').fill(access.username);await page.locator('input[name=password]').fill(access.password);await page.locator('button[type=submit]').click();await page.locator('#app').waitFor();
 for(const locale of ['en','ko'])for(const theme of ['light','dark']){
  await page.evaluate(({locale,theme})=>{localStorage.setItem('graphstead-lang',locale);localStorage.setItem('wiki-theme',theme)},{locale,theme});await page.reload();await page.locator('#app').waitFor();
  await page.locator('.top [data-sidebar-toggle=true]').click();await page.locator('.drawer').waitFor();
  const state=await page.evaluate(()=>{const drawer=document.querySelector('.drawer'),trigger=drawer.querySelector('.ws-trigger');return {width:innerWidth,height:innerHeight,locale:document.documentElement.lang,theme:document.documentElement.dataset.theme,drawerVisible:drawer.getBoundingClientRect().width>0,brandImageCount:drawer.querySelectorAll('.brand img').length,workspaceTriggerCount:drawer.querySelectorAll('.ws-trigger').length,workspaceTriggerVisible:trigger.getBoundingClientRect().width>0,accessibleLabel:trigger.getAttribute('aria-label'),avatarPresent:!!trigger.querySelector('.ws-avatar'),workspaceNamePresent:!!trigger.querySelector('.ws-trigger-name')?.textContent.trim()}});
  assert.equal(state.width,390);assert.equal(state.height,844);assert.equal(state.locale,locale);assert.equal(state.theme,theme);assert.equal(state.workspaceTriggerCount,1);assert.equal(state.accessibleLabel,locale==='ko'?'워크스페이스 전환':'Switch workspace');assert.ok(state.drawerVisible&&state.workspaceTriggerVisible&&state.accessibleLabel&&state.avatarPresent&&state.workspaceNamePresent);
  report.cases.push(state);await page.keyboard.press('Escape');
 }
 report.completed=true;
}finally{
 if(browser)await browser.close();if(proxy.exitCode===null){proxy.kill();await once(proxy,'exit');}
 writeFileSync(process.env.GRAPHSTEAD_EDITOR_BRAND_REPORT,JSON.stringify(report,null,2));
}
