/** Selected PR48 EN/KO contract on an authenticated synthetic loopback page.
 * Pass Orca page ID and owned note ID. Historical 210 count is not current coverage.
 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
const [page,noteId]=process.argv.slice(2);assert.ok(page&&noteId);
const cli=process.env.ORCA_CLI_COMMAND||'orca';
const report={head:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),checks:[],cases:[],screenReaderAudio:'not manually tested',historical210:'obsolete fixed EN-shell/KO-editor contract'};
function run(...args){const r=JSON.parse(execFileSync(cli,['browser',...args,'--page',page,'--json'],{encoding:'utf8',timeout:45000}));assert.ok(r.ok,r.error?.message||'Browser command failed');return r.result;}
const read=e=>JSON.parse(run('eval','--expression',`JSON.stringify(${e})`).result);
const click=s=>run('click','--selector',s),key=k=>run('keypress','--key',k),wait=s=>run('wait','--selector',s);
const check=(name,value)=>{assert.ok(value,name);report.checks.push(name);};
const lang=(selector,expected,name)=>check(name,read(`document.querySelector(${JSON.stringify(selector)})?.closest('[lang]')?.getAttribute('lang')`)===expected);
const note=()=>JSON.parse(run('eval','--expression',`(async()=>{const r=await fetch('/api/notes/${noteId}');if(!r.ok)throw Error('Synthetic note denied');return JSON.stringify(await r.json())})()`).result);
function previewParagraphProbe(expected){
  const root=document.querySelector('.m3-preview'),paragraphs=Array.from(root.querySelectorAll('p'));
  const matches=paragraphs.filter(n=>n.textContent===expected);
  return {matches:matches.length,visible:matches.filter(n=>n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden').length,hasHeadingText:root.textContent.includes('다국어'),legacyFirstMatches:paragraphs[0]?.textContent===expected};
}
const labels={en:{modes:['Editor','Source','Split','Preview'],source:'Markdown source',page:'Page menu',quick:'Quick switch'},ko:{modes:['편집기','원문','분할','미리보기'],source:'Markdown 원문',page:'문서 메뉴',quick:'빠른 이동'}};
try{
  run('snapshot','--interactive');check('target is loopback',read('location.hostname==="127.0.0.1"'));
  const base=read('location.origin'),before=note();assert.equal(before.title,'연구 日本語');assert.ok(before.body.includes('다국어'));
  for(const locale of ['en','ko'])for(const continuous of [false,true])for(const width of [1440,390])for(const theme of ['light','dark']){
    const prefix=`${locale}/${continuous?'continuous':'row'}/${width}/${theme}: `,L=labels[locale];
    run('viewport','--width',String(width),'--height',width===390?'844':'900','--scale','1',...(width===390?['--mobile']:[]));
    run('eval','--expression',`localStorage.setItem('graphstead-lang',${JSON.stringify(locale)});localStorage.setItem('graphstead-continuous',${JSON.stringify(String(continuous))});localStorage.setItem('wiki-theme',${JSON.stringify(theme)})`);
    run('goto','--url',base+'/?note='+noteId);wait('#blocks');wait('#note-title');
    if(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE==='wrong-locale')run('eval','--expression',`document.documentElement.lang=${JSON.stringify(locale==='en'?'ko':'en')}`);
    lang('html',locale,prefix+'selected document locale');
    check(prefix+'requested theme is active',read('document.documentElement.dataset.theme')===theme);
    check(prefix+'selected renderer retained',read(`document.querySelector('#blocks').classList.contains('notion-canvas')===${continuous}`));
    if(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE==='content-mistag')run('eval','--expression',`document.querySelector('#note-title').lang=${JSON.stringify(locale)}`);
    lang('#note-title','',prefix+'user title is neutral');lang('.crumb-title','',prefix+'user breadcrumb is neutral');
    lang('.top',locale,prefix+'topbar locale');lang('.m3-editor-modes',locale,prefix+'mode label locale');
    check(prefix+'mode labels translated',read(`Array.from(document.querySelectorAll('.m3-editor-modes button')).map(n=>n.textContent.trim()).join('|')`)===L.modes.join('|'));
    click('[aria-label='+JSON.stringify(L.page)+']');wait('.page-actions-dialog');lang('.page-actions-dialog',locale,prefix+'portal selected locale');
    check(prefix+'portal outside composition root',read('!document.querySelector(".page-actions-dialog").closest("#app")'));
    check(prefix+'menu labels selected locale',read(`(()=>{const nodes=Array.from(document.querySelectorAll('.page-actions-dialog [role="option"] .page-actions-item-text'));return nodes.length>0&&nodes.every(n=>n.closest('[lang]')?.getAttribute('lang')===${JSON.stringify(locale)})})()`));
    key('Escape');check(prefix+'menu Escape restores trigger',read(`document.activeElement?.getAttribute('aria-label')===${JSON.stringify(L.page)}`));
    for(const index of [1,2,3,0]){
      click(`.m3-editor-modes button:nth-child(${index+1})`);
      if(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE==='mode-transition'&&index===1)click('.m3-editor-modes button:first-child');
      check(prefix+L.modes[index]+' selected explicitly',read(`document.querySelector('.m3-editor-modes [aria-checked=true]')?.textContent.trim()`)===L.modes[index]);
      if(index===1||index===2){wait('.source-live textarea');lang('.source-live textarea','',prefix+'source user value neutral');
        check(prefix+'source BOM Unicode CRLF projection exact',read('document.querySelector(".source-live textarea").value')===before.body.replace(/\r\n?/g,'\n'));
        check(prefix+'source label translated',read('document.querySelector("label[for=m3-source]")?.textContent.trim()')===L.source);
        lang('label[for=m3-source]',locale,prefix+'source accessible label locale');}
      if(index===2||index===3){wait('.m3-preview p');lang('.m3-preview','',prefix+'rendered user Markdown neutral');
        const expected='Café 日本語 English.';
        if(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE==='preview-duplicate')run('eval','--expression',`(()=>{const matches=Array.from(document.querySelectorAll('.m3-preview p')).filter(n=>n.textContent===${JSON.stringify(expected)});if(matches.length===1)matches[0].after(matches[0].cloneNode(true))})()`);
        const probe=read(`(${previewParagraphProbe.toString()})(${JSON.stringify(expected)})`);
        check(prefix+'preview renders the actual mixed-language fixture',process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE==='legacy-first-paragraph'?probe.legacyFirstMatches:probe.matches===1&&probe.visible===1&&probe.hasHeadingText);
      }
      if(index===3)check(prefix+'Preview not editable',read('!document.querySelector(".source-live textarea")'));
      if(index===0){wait('#blocks');check(prefix+'renderer retained after modes',read(`document.querySelector('#blocks').classList.contains('notion-canvas')===${continuous}`));}
      const after=note();check(prefix+L.modes[index]+' canonical bytes title revision exact',after.body===before.body&&after.title===before.title&&after.rev===before.rev);
    }
    click('[data-context-toggle=true]');const ctx=width===390?'.sheet .ctx':'#context .ctx';wait(ctx);lang(ctx+' .ctx-tabs',locale,prefix+'inspector tab locale');
    if(width===390)key('Escape');else click('[data-context-toggle=true]');
    key('Control+k');wait('.command-search');const titleId=read('document.querySelector(".search").getAttribute("aria-labelledby")');
    lang('[id='+JSON.stringify(titleId)+']',locale,prefix+'dialog title locale');
    check(prefix+'quick switch translated',read('document.querySelector(".command-scope button:first-child")?.textContent.trim()')===L.quick);
    lang('.search .q input',locale,prefix+'empty search placeholder locale');run('fill','--selector','.search .q input','--value','日本語 검색');lang('.search .q input','',prefix+'entered query neutral');key('Escape');
    check(prefix+'Escape closes dialog not editor',read('!document.querySelector(".search")&&!!document.querySelector("#blocks")'));
    report.cases.push({locale,continuous,width,theme,pass:true});
  }
  const after=note();check('all UI actions preserve canonical bytes title revision',after.body===before.body&&after.title===before.title&&after.rev===before.rev);report.pass=true;
}catch(error){report.pass=false;report.failure=error.message;throw error;}
finally{const output=process.env.GRAPHSTEAD_LANGUAGE_REPORT_DIR||'test-results/workspace-language';mkdirSync(output,{recursive:true});writeFileSync(output+'/browser.json',JSON.stringify(report,null,2));console.log(JSON.stringify({head:report.head,checks:report.checks.length,cases:report.cases.length,pass:report.pass,failure:report.failure}));}
