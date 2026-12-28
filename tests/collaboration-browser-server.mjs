/** Isolated component fixture, NOT the Graphstead server/auth/persistence stack. */
import { createServer } from "node:http";
import { build } from "../frontend/node_modules/esbuild/lib/main.js";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(resolve(root, "frontend/package.json"));
const Y = require("yjs");
const doc = new Y.Doc({ gc: false });
const raw = "\ufeff---\r\nfixture: Cafe\u0301\r\n---\r\n\r\n# Shared source\r\n\r\nAlpha 👩‍💻\r\n\r\n[[Synthetic|별]]\r\n<Component />\r\n";
doc.getText("body").insert(0, raw);
doc.getText("title").insert(0, "Synthetic source");
const seed = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
const epoch = "00000000-0000-4000-8000-000000000001";
const bundle = await build({
  stdin: {
    resolveDir: root,
    loader: "jsx",
    contents: `
      import React, {useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import * as Y from 'yjs';
      import {CollaborationSession} from './frontend/adapters/web/collaboration-session.ts';
      import {IndexedDbOutbox} from './frontend/adapters/web/collaboration-outbox.ts';
      import {watchCollaborationInvalidation} from './frontend/adapters/web/collaboration-tabs.ts';
      import {encodeBytes,decodeBytes} from './frontend/adapters/web/collaboration-codec.ts';
      import {CollaborationSourceEditor} from './frontend/presentation/collaboration-binding.tsx';
      import {CollaborationSyncStatus} from './frontend/presentation/collaboration-sync-status.tsx';
      const epoch = ${JSON.stringify(epoch)}, seed = ${JSON.stringify(seed)};
      let notify = () => {}, head = 0;
      const frames = [], receipts = new Map();
      const session = new CollaborationSession({epoch,operationId:()=>crypto.randomUUID(),send:frame=>frames.push(JSON.parse(frame)),changed:status=>notify(status)});
      function catchup(data=seed) {
        session.receive(JSON.stringify({type:'snapshot',epoch,head,part:0,parts:1,data}));
        session.receive(JSON.stringify({type:'ready',epoch,head,revision:head+1,writable:true}));
      }
      session.connected('synthetic-fixture'); catchup();
      function App() {
        const [status,setStatus] = useState(session.status); notify = setStatus;
        return <main><p className="fixture-note">Isolated synthetic component fixture · no server authentication</p>
          <h1>Collaborative source</h1><CollaborationSyncStatus status={status}/>
          <CollaborationSourceEditor session={session} status={status}/>
          <p>Offline persistence is disabled in application composition.</p></main>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
      window.fixture = {
        raw:()=>session.replica.body.toString(),
        initial:${JSON.stringify(raw)},
        update:()=>encodeBytes(Y.encodeStateAsUpdate(session.replica.doc)),
        merge(data) {head++;catchup(data);},
        async settle(){ await new Promise(resolve=>setTimeout(resolve,0));
          for(const frame of frames.splice(0)) if(frame.type==='update') {
            if(!receipts.has(frame.operation)){head++;receipts.set(frame.operation,{seq:head,revision:head+1});}
            session.receive(JSON.stringify({type:'ack',epoch,operation:frame.operation,...receipts.get(frame.operation)}));
          }
          catchup(encodeBytes(Y.encodeStateAsUpdate(session.replica.doc)));
        },
        disconnect:()=>session.disconnected(),
        reconnect(){session.connected('synthetic-fixture');catchup(encodeBytes(Y.encodeStateAsUpdate(session.replica.doc)));},
        invalidate:()=>session.invalidate(),
        status:()=>session.status,
        remoteInsert(text) {
          const remote=new Y.Doc();Y.applyUpdate(remote,Y.encodeStateAsUpdate(session.replica.doc));
          remote.getText('body').insert(0,text);head++;catchup(encodeBytes(Y.encodeStateAsUpdate(remote)));remote.destroy();
        },
        async offlineChecks() {
          const checks=[]; const check=(name,condition)=>{if(!condition)throw new Error(name);checks.push(name);};
          const id=()=>crypto.randomUUID(), account=id(), workspace=id(), note=id();
          const scope={account,workspace,note,epoch}; let allowed=true, consent=true;
          // Fixture-only authorization port; never a claim of real server identity.
          const auth={check:async()=>allowed,consented:()=>consent};
          const a=new IndexedDbOutbox(scope,id(),auth),b=new IndexedDbOutbox(scope,id(),auth);
          const otherScope={...scope,account:id()};const other=new IndexedDbOutbox(otherScope,id(),auth);
          const record={scope,snapshot:seed,pending:[{operation:id(),data:seed}],head:0};
          await a.write(record);check('real IndexedDB exact scoped roundtrip',JSON.stringify(await a.read())===JSON.stringify(record));
          check('independent-tab replica queue isolation',await b.read()===null);
          await b.write({...record,pending:[]});check('one replica cannot replace another queue',(await a.read()).pending.length===1);
          const mutable={...record,pending:[...record.pending]};const writing=a.write(mutable);mutable.pending=[];await writing;
          check('outbox snapshots caller data before asynchronous authorization',(await a.read()).pending.length===1);
          await other.write({...record,scope:otherScope});
          const otherEpoch=new IndexedDbOutbox({...scope,epoch:id()},id(),auth);
          check('epoch isolation',await otherEpoch.read()===null);
          let denied=false;try{await a.write({...record,pending:Array.from({length:129},()=>({operation:id(),data:seed}))});}catch{denied=true;}
          check('bounded operation count fails closed',denied);
          const oversized={...record,snapshot:'A'.repeat(2*1024*1024)};denied=false;try{await a.write(oversized);}catch{denied=true;}
          check('bounded bytes fail closed',denied);
          consent=false;denied=false;try{await a.read();}catch{denied=true;}
          check('consent loss denies read and purges account',denied);consent=true;
          check('all same-account replica queues purged',await b.read()===null);
          check('different account remains isolated',(await other.read()).scope.account===otherScope.account);
          allowed=false;denied=false;try{await other.read();}catch{denied=true;}
          check('unverified/revoked identity cannot read',denied);allowed=true;
          const after=new IndexedDbOutbox(otherScope,id(),auth);check('revocation erased account records',await after.read()===null);
          const failure=new IndexedDbOutbox(scope,id(),auth,{open(){throw new Error('injected private-mode failure');}});
          denied=false;try{await failure.write(record);}catch{denied=true;}check('injected IndexedDB open failure is explicit',denied);
          const budgetScope={...scope,account:id()};const budget=[];let capped=false;
          for(let index=0;index<8;index++) {
            const store=new IndexedDbOutbox(budgetScope,id(),auth);budget.push(store);
            try{await store.write({...record,scope:budgetScope,snapshot:encodeBytes(new Uint8Array(900*1024)),pending:[]});}
            catch{capped=true;break;}
          }
          check('aggregate database byte budget fails closed',capped);await budget[0].purge();
          await b.purge();await after.purge();await otherEpoch.purge();
          return checks;
        },
        async offlineAuthorizationRaceChecks() {
          const results=[];
          const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
          const cases=[];
          for(const operation of ['read','write']) {
            for(const gate of [1,2]) for(const invalidation of ['purge','consent']) cases.push({operation,gate,invalidation});
            cases.push({operation,gate:2,invalidation:'consent-after-check'});
          }
          for(const {operation,gate,invalidation} of cases) {
            const id=()=>crypto.randomUUID();
            const scope={account:id(),workspace:id(),note:id(),epoch},replica=id();
            let consent=true,armed=false,calls=0;
            const entered=deferred(),release=deferred();
            const auth={consented:()=>consent,check:()=>{
              if(armed && ++calls===gate){entered.resolve();return release.promise;}
              return Promise.resolve(true);
            }};
            const store=new IndexedDbOutbox(scope,replica,auth);
            const record={scope,snapshot:seed,pending:[],head:0};
            await store.write(record);armed=true;
            const outcome=store[operation](...(operation==='write'?[record]:[])).then(
              value=>({fulfilled:true,plaintext:value?.snapshot===record.snapshot}),
              ()=>({fulfilled:false,plaintext:false}),
            );
            await entered.promise;
            if(invalidation==='purge') await store.purge();
            else if(invalidation==='consent') consent=false;
            release.resolve(true);
            // This runs after allowed() resumes but before read/write resumes
            // from its await of allowed(): the final caller boundary matters too.
            if(invalidation==='consent-after-check') queueMicrotask(()=>{consent=false;});
            const result=await outcome;armed=false;
            const probe=new IndexedDbOutbox(scope,replica,{consented:()=>true,check:async()=>true});
            const emptyBeforeRetry=await probe.read()===null;
            consent=true;
            let retryDenied=false;try{await store.write(record);}catch{retryDenied=true;}
            const emptyAfterRetry=await probe.read()===null;
            await probe.purge();
            const name=operation+' authorization '+gate+' / '+invalidation;
            results.push({name,checks:[
              {name:name+' rejects stale authorization',pass:!result.fulfilled},
              {name:name+' releases no plaintext',pass:!result.plaintext},
              {name:name+' cannot resurrect storage after invalidation',pass:emptyBeforeRetry && retryDenied && emptyAfterRetry},
            ]});
          }
          return results;
        },
        watchInvalidation() {window.invalidations=0;window.invalidationWatch=watchCollaborationInvalidation(()=>window.invalidations++);},
        revokeTabs() {window.invalidationWatch.revoke();},
        closeWatch() {window.invalidationWatch.close();},
      };
    `,
  },
  nodePaths: [resolve(root, "frontend/node_modules")],
  bundle: true, platform: "browser", format: "esm", write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
const vendorTokens = readFileSync(resolve(root, "app/static/vendor/theorvane/tokens/tokens.css"), "utf8");
const vendorTheme = readFileSync(resolve(root, "app/static/vendor/theorvane/themes/theorvane.css"), "utf8").replace(/^@import\s+[^;]+;\s*/gm, "");
const appTokens = readFileSync(resolve(root, "app/static/tokens.css"), "utf8").replace(/^@import\s+[^;]+;\s*/gm, "");
const css = vendorTokens + "\n" + vendorTheme + "\n" + appTokens + `
  *{box-sizing:border-box}body{margin:0;background:var(--tv-bg);color:var(--tv-fg);font:16px/1.6 var(--tv-font-sans)}
  main{width:min(900px,100%);margin:auto;padding:24px}h1{font-size:24px;margin:12px 0}
  textarea{display:block;width:100%;min-height:400px;margin:20px 0;padding:16px;resize:vertical;background:var(--tv-surface);color:var(--tv-fg);border:2px solid var(--tv-accent);border-radius:var(--tv-radius-md);font:14px/1.7 var(--tv-font-mono)}
  textarea:focus-visible{outline:2px solid var(--tv-ring);outline-offset:3px}
  [role=status]{display:inline-block;color:var(--tv-fg);background:var(--tv-surface);padding:6px 12px;border:1px solid var(--tv-accent);border-radius:var(--tv-radius-pill)}
  .fixture-note{color:var(--tv-fg-muted)}.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  [role=alert]{color:var(--tv-danger)}
`;
const html = `<!doctype html><html lang="en" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>C2 isolated source fixture</title><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`;
const server = createServer((request, response) => {
  const resource = request.url === "/" ? ["text/html", html] : request.url === "/fixture.js" ? ["application/javascript", bundle.outputFiles[0].text] : request.url === "/fixture.css" ? ["text/css", css] : null;
  response.writeHead(resource ? 200 : 404, { "Content-Type": resource?.[0] ?? "text/plain", "Cache-Control": "no-store" });
  response.end(resource?.[1] ?? "Not found");
});
server.listen(0, "127.0.0.1", () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (process.send) process.send({ origin }); else console.log(origin);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
