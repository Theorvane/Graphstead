import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
export function chatFixture(){
  const all=new Map();
  const proposals=new Map();
  const decisionBodies=[];
  const previewGets=[];
  function logicalStatus(p){
    if(p.status==="pending"&&p.expires_at&&Date.parse(p.expires_at)<=Date.now())return "expired";
    return p.status;
  }
  function publicRef(p,status=logicalStatus(p)){
    return {proposal_id:p.proposal_id,turn_id:p.turn_id,status,expires_at:p.expires_at};
  }
  function addProposal(sid,turnId,opts={}){
    const proposal_id=opts.proposal_id??randomUUID();
    const p={
      proposal_id,session_id:sid,turn_id:turnId,status:"pending",
      expires_at:new Date(Date.now()+15*60*1000).toISOString(),
      review_token:`review-${randomUUID()}`,
      preview:null,...opts,proposal_id,session_id:sid,turn_id:turnId,
    };
    proposals.set(proposal_id,p);
    return p;
  }
  function proposalForTurn(sid,turnId){
    for(const p of proposals.values())
      if(p.session_id===sid&&p.turn_id===turnId)return p;
    return null;
  }
  function visibleMessages(sid,entry){
    return entry.messages.map(m=>{
      if(m.role!=="assistant"||m.unavailable||!m.turn_id)return m;
      if(entry.hiddenTurns?.has(m.turn_id))return m;
      const p=proposalForTurn(sid,m.turn_id);
      return p&&!p.hidden?{...m,proposal:publicRef(p)}:m;
    });
  }
  async function serve(route){
    const req=route.request(),method=req.method(),segments=new URL(req.url()).pathname.split("/"),id=segments[4];
    const body=req.postDataJSON()||{},date=new Date().toISOString();
    if(segments[5]==="proposals"&&segments[6]){
      const pid=segments[6],entry=id?all.get(id):null,p=proposals.get(pid);
      if(!entry||!p||p.session_id!==id||p.hidden)
        return route.fulfill({status:404,json:{detail:"Proposal not found"}});
      if(method==="GET"){
        previewGets.push({sid:id,proposal_id:pid});
        if(p.delayPreview){const d=p.delayPreview;p.delayPreview=null;await d;}
        if(p.getErrors?.length){
          const e=p.getErrors.shift();
          return route.fulfill({status:e.status??503,json:{detail:e.detail??"action_unavailable"}});
        }
        if(p.previewError)
          return route.fulfill({status:p.previewError.status??503,json:{detail:p.previewError.detail??"proposal_stale"}});
        const status=logicalStatus(p);
        if(status!=="pending")return route.fulfill({json:publicRef(p,status)});
        if(!p.preview||!p.review_token)return route.fulfill({status:503,json:{detail:"action_unavailable"}});
        return route.fulfill({json:{...publicRef(p),preview:p.preview,review_token:p.review_token}});
      }
      if(method==="POST"){
        decisionBodies.push({sid:id,proposal_id:pid,body});
        if(p.delayDecision){const d=p.delayDecision;p.delayDecision=null;await d;}
        if(p.decisionError)
          return route.fulfill({status:p.decisionError.status??503,json:{detail:p.decisionError.detail??"action_unavailable"}});
        const status=logicalStatus(p);
        if(status!=="pending"){
          if(status==="approved"||status==="rejected"){
            const decided=body.decision==="approve"?"approved":body.decision==="reject"?"rejected":null;
            if(decided===status)return route.fulfill({json:publicRef(p,status)});
            return route.fulfill({status:409,json:{detail:"proposal_already_decided"}});
          }
          return route.fulfill({status:410,json:{detail:"proposal_expired"}});
        }
        if(body.turn_id!==p.turn_id)return route.fulfill({status:400,json:{detail:"invalid_action_request"}});
        if(body.decision==="approve"){
          if(Object.keys(body).sort().join(",")!=="decision,review_token,turn_id")
            return route.fulfill({status:400,json:{detail:"invalid_action_request"}});
          if(body.review_token!==p.review_token)return route.fulfill({status:403,json:{detail:"invalid_review_token"}});
          if(p.staleDecision)return route.fulfill({status:409,json:{detail:"proposal_stale"}});
          if(p.decisionDenied)return route.fulfill({status:403,json:{detail:"Forbidden"}});
          p.status="approved";p.decided_at=new Date().toISOString();
          if(typeof p.onApprove==="function")p.onApprove(p);
          if(p.delayDecisionAfterApply){const d=p.delayDecisionAfterApply;p.delayDecisionAfterApply=null;await d;}
          if(p.dropNextDecisionAfterApply){
            p.dropNextDecisionAfterApply=false;
            return route.fulfill({status:503,json:{detail:"action_unavailable"}});
          }
          return route.fulfill({json:publicRef(p,"approved")});
        }
        if(body.decision==="reject"){
          if(Object.keys(body).sort().join(",")!=="decision,turn_id")
            return route.fulfill({status:400,json:{detail:"invalid_action_request"}});
          if(p.decisionDenied)return route.fulfill({status:403,json:{detail:"Forbidden"}});
          p.status="rejected";p.decided_at=new Date().toISOString();
          if(p.delayDecisionAfterApply){const d=p.delayDecisionAfterApply;p.delayDecisionAfterApply=null;await d;}
          if(p.dropNextDecisionAfterApply){
            p.dropNextDecisionAfterApply=false;
            return route.fulfill({status:503,json:{detail:"action_unavailable"}});
          }
          return route.fulfill({json:publicRef(p,"rejected")});
        }
        return route.fulfill({status:400,json:{detail:"invalid_action_request"}});
      }
      return route.fulfill({status:405,json:{}});
    }
    if(method==="POST"&&segments[5]==="recover"){
      const entry=id?all.get(id):null;
      if(!entry)return route.fulfill({status:404,json:{}});
      const found=entry.messages.some(m=>m.turn_id===body.turn_id);
      if(!found||typeof body.expected_session_rev!=="number"||body.expected_session_rev>=entry.session.rev)
        return route.fulfill({status:404,json:{}});
      if(entry.pending&&entry.pending.turn_id===body.turn_id)entry.pending=null;
      return route.fulfill({json:{session:entry.session}});
    }
    if(method==="POST"&&segments[5]==="pending"&&segments[6]==="discard"){
      const entry=id?all.get(id):null;
      if(!entry)return route.fulfill({status:404,json:{}});
      const rev=body.expected_session_rev;
      if(entry.messages.some(m=>m.turn_id===body.turn_id)){
        if(entry.pending&&entry.pending.turn_id===body.turn_id){
          if(entry.pending.expected_session_rev!==rev)
            return route.fulfill({status:409,json:{detail:"session_stale"}});
          entry.pending=null;
          return route.fulfill({json:{outcome:"already_applied",session:entry.session}});
        }
        return route.fulfill({json:{outcome:"projected",session:entry.session}});
      }
      if(entry.pending&&entry.pending.turn_id===body.turn_id){
        if(entry.pending.expected_session_rev!==rev)
          return route.fulfill({status:409,json:{detail:"session_stale"}});
        entry.pending=null;
        return route.fulfill({json:{outcome:"discarded",session:entry.session}});
      }
      if((entry.pending&&(entry.pending.status==="pending_projection"||entry.pending.expected_session_rev===rev))||entry.session.rev!==rev)
        return route.fulfill({status:409,json:{detail:"session_stale"}});
      return route.fulfill({json:{outcome:"no_commit",session:entry.session}});
    }
    if(method==="POST"){
      const session={id:randomUUID(),scope:body.scope,title:"New chat",created_at:date,updated_at:date,rev:1,msg_count:0};
      all.set(session.id,{session,messages:[]});
      return route.fulfill({status:201,json:session});
    }
    if(!id)return route.fulfill({json:{sessions:[...all.values()].reverse().map(x=>x.session)}});
    const entry=all.get(id);
    if(!entry)return route.fulfill({status:404,json:{}});
    if(method==="DELETE"){all.delete(id);return route.fulfill({status:204});}
    if(method==="PATCH"){
      assert.equal(body.expected_rev,entry.session.rev);
      entry.session.title=body.title;entry.session.rev++;
      return route.fulfill({json:entry.session});
    }
    return route.fulfill({json:{session:entry.session,messages:visibleMessages(id,entry),pending_turn:entry.pending??null}});
  }
  function append(body,answer,assistantResponse=null){
    const {session,messages}=all.get(body.session_id);
    const turn_id=typeof body.turn_id==="string"&&body.turn_id.length?body.turn_id.toLowerCase():randomUUID();
    const prior=messages.find(m=>m.turn_id===turn_id&&m.role==="assistant");
    assert.ok(!("history" in body));
    if(prior)return {session,turn_id,answer:prior.content};
    assert.equal(body.expected_session_rev,session.rev);
    if(!messages.length)session.title=body.prompt;
    for(const role of ["user","assistant"]) {
      const message={id:randomUUID(),role,turn_id,scope:body.scope,
        content:role==="user"?body.prompt:answer,created_at:new Date().toISOString()};
      if(role==="assistant"&&assistantResponse&&typeof assistantResponse==="object")
        message.response=assistantResponse;
      messages.push(message);
    }
    session.rev++;session.msg_count+=2;
    return {session,turn_id,answer};
  }
  return {all,proposals,decisionBodies,previewGets,serve,append,addProposal,publicRef,logicalStatus};
}

export function appendHeldResult(chats, body, result) {
  const appended = chats.append(body, result.answer, {
    mode: result.mode,
    source_truncated: Boolean(result.source_truncated),
    action: result.action,
    citations: Array.isArray(result.citations) ? result.citations : [],
    steps: Array.isArray(result.steps) ? result.steps : [],
  });
  return { ...result, ...appended };
}

export async function heldAgentStream(page) {
  const calls = [];
  const callWaiters = [];
  await page.exposeBinding("__heldAgentCapture", (_source, payload) => {
    calls.push(payload);
    for (const waiter of [...callWaiters]) {
      if (calls.length >= waiter.count) {
        callWaiters.splice(callWaiters.indexOf(waiter), 1);
        waiter.resolve(calls);
      }
    }
  });
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const streams = (window.__heldAgentStreams = []);
    window.__heldAgentEvents = [];
    window.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      const method = String(
        (init && init.method) || (input instanceof Request ? input.method : "GET"),
      ).toUpperCase();
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      if (init && init.headers) {
        new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      }
      const path = new URL(url, location.href).pathname;
      const accept = (headers.get("accept") || "").trim();
      if (method !== "POST" || path !== "/api/agent/run" || accept !== "application/x-ndjson") {
        return originalFetch(input, init);
      }
      const index = streams.length;
      const headerObject = {};
      headers.forEach((value, key) => {
        headerObject[key] = value;
      });
      const body = typeof init.body === "string" ? init.body : "";
      const signal = init.signal;
      let controller;
      let closed = false;
      let errored = false;
      let cancelCount = 0;
      let abortEvents = 0;
      let cancelReasons = [];
      const fail = (error) => {
        if (closed || errored) return false;
        errored = true;
        try {
          controller.error(error);
        } catch {}
        return true;
      };
      const stream = new ReadableStream({
        start(c) {
          controller = c;
        },
        cancel(reason) {
          cancelCount += 1;
          cancelReasons.push(String(reason ?? ""));
          window.__heldAgentEvents.push({ type: "cancel", index, reason: String(reason ?? "") });
        },
      });
      const entry = {
        pushText(text) {
          if (closed || errored) return false;
          controller.enqueue(encoder.encode(String(text)));
          return true;
        },
        pushBytes(bytes) {
          if (closed || errored) return false;
          controller.enqueue(new Uint8Array(bytes));
          return true;
        },
        close() {
          if (closed || errored) return false;
          closed = true;
          controller.close();
          return true;
        },
        error(message) {
          if (closed || errored) return false;
          errored = true;
          controller.error(new Error(String(message || "stream error")));
          return true;
        },
        abortStream() {
          return fail(new DOMException("The operation was aborted.", "AbortError"));
        },
        get state() {
          return {
            cancelCount,
            cancelReasons,
            abortEvents,
            closed,
            errored,
            signalAborted: Boolean(signal && signal.aborted),
          };
        },
      };
      streams.push(entry);
      if (signal) {
        const onAbort = () => {
          abortEvents += 1;
          window.__heldAgentEvents.push({ type: "abort", index });
          const reason = signal.reason;
          if (reason && typeof reason === "object" && reason.name === "AbortError") fail(reason);
          else fail(new DOMException("The operation was aborted.", "AbortError"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      const call = Object.freeze({
        index,
        url,
        method,
        accept,
        headers: Object.freeze(headerObject),
        body,
        signalAborted: Boolean(signal && signal.aborted),
      });
      try {
        const pending = window.__heldAgentCapture(call);
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch {}
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson; charset=utf-8" },
      });
    };
  });
  const latest = (index) => (typeof index === "number" ? index : calls.length - 1);
  return {
    calls,
    waitForCall(count = 1, timeoutMs = 6000) {
      if (calls.length >= count) return Promise.resolve(calls);
      return new Promise((resolve, reject) => {
        const waiter = { count, resolve };
        callWaiters.push(waiter);
        setTimeout(() => {
          const at = callWaiters.indexOf(waiter);
          if (at >= 0) callWaiters.splice(at, 1);
          reject(new Error(`timed out waiting for ${count} held agent call(s)`));
        }, timeoutMs);
      });
    },
    async pushText(text, index) {
      return page.evaluate(
        ({ at, value }) => window.__heldAgentStreams?.[at]?.pushText(value) ?? false,
        { at: latest(index), value: text },
      );
    },
    async pushBytes(bytes, index) {
      return page.evaluate(
        ({ at, value }) => window.__heldAgentStreams?.[at]?.pushBytes(value) ?? false,
        { at: latest(index), value: Array.from(bytes) },
      );
    },
    async close(index) {
      return page.evaluate(
        (at) => window.__heldAgentStreams?.[at]?.close() ?? false,
        latest(index),
      );
    },
    async error(message, index) {
      return page.evaluate(
        ({ at, value }) => window.__heldAgentStreams?.[at]?.error(value) ?? false,
        { at: latest(index), value: message },
      );
    },
    async abortStream(index) {
      return page.evaluate(
        (at) => window.__heldAgentStreams?.[at]?.abortStream() ?? false,
        latest(index),
      );
    },
    async state(index) {
      return page.evaluate(
        (at) => window.__heldAgentStreams?.[at]?.state ?? null,
        latest(index),
      );
    },
    async cancelCount(index) {
      return page.evaluate(
        (at) => window.__heldAgentStreams?.[at]?.state?.cancelCount ?? 0,
        latest(index),
      );
    },
  };
}
