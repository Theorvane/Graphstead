import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
export function chatFixture(){
  const all=new Map();
  async function serve(route){
    const req=route.request(),method=req.method(),segments=new URL(req.url()).pathname.split("/"),id=segments[4];
    const body=req.postDataJSON()||{},date=new Date().toISOString();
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
    return route.fulfill({json:{session:entry.session,messages:entry.messages,pending_turn:entry.pending??null}});
  }
  function append(body,answer){
    const {session,messages}=all.get(body.session_id);
    const turn_id=typeof body.turn_id==="string"&&body.turn_id.length?body.turn_id.toLowerCase():randomUUID();
    const prior=messages.find(m=>m.turn_id===turn_id&&m.role==="assistant");
    assert.ok(!("history" in body));
    if(prior)return {session,turn_id,answer:prior.content};
    assert.equal(body.expected_session_rev,session.rev);
    if(!messages.length)session.title=body.prompt;
    for(const role of ["user","assistant"]) messages.push({id:randomUUID(),role,turn_id,scope:body.scope,
      content:role==="user"?body.prompt:answer,created_at:new Date().toISOString()});
    session.rev++;session.msg_count+=2;
    return {session,turn_id,answer};
  }
  return {all,serve,append};
}
