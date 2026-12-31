import assert from "node:assert/strict";
export function navigationFixture(options = {}) {
  const prefs = {rev:0, updated_at:null, pinned_note_ids:[], recent_note_ids:[],
    recent_enabled:true, section_order:["favorites","recent","shared","collections","pages"],
    section_hidden:[], section_collapsed:[], landing_note_id:null,...options};
  const writes=[];
  let reads=0;
  async function serve(route) {
    const req=route.request();
    if(req.method()==="GET") reads++;
    else {
      assert.equal(req.method(),"PUT");
      const {expected_rev,visit_note_id,clear_recent,...changes}=req.postDataJSON();
      writes.push(req.postDataJSON());
      if(expected_rev!==prefs.rev)return route.fulfill({status:409,json:{detail:"navigation_stale"}});
      Object.assign(prefs,changes);
      if(clear_recent)prefs.recent_note_ids=[];
      if(visit_note_id&&prefs.recent_enabled)prefs.recent_note_ids=[visit_note_id,...prefs.recent_note_ids.filter(id=>id!==visit_note_id)].slice(0,50);
      prefs.rev++;
    }
    return route.fulfill({json:{...prefs,recent_note_ids:prefs.recent_enabled?prefs.recent_note_ids:[]}});
  }
  return {prefs,writes,serve,reads:()=>reads};
}
