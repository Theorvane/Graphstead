import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
export function chatFixture(){
  const all=new Map();
  async function serve(route){
    const req=route.request(),method=req.method(),id=new URL(req.url()).pathname.split("/")[4];
    const body=req.postDataJSON()||{},date=new Date().toISOString();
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
    return route.fulfill({json:entry});
  }
  function append(body,answer){
    const {session,messages}=all.get(body.session_id);
    assert.equal(body.expected_session_rev,session.rev);
    assert.ok(!("history" in body));
    if(!messages.length)session.title=body.prompt;
    const turn_id=randomUUID();
    for(const role of ["user","assistant"]) messages.push({id:randomUUID(),role,turn_id,scope:body.scope,
      content:role==="user"?body.prompt:answer,created_at:new Date().toISOString()});
    session.rev++;session.msg_count+=2;
    return {session,turn_id};
  }
  return {all,serve,append};
}
