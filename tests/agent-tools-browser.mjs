import {chatFixture, heldAgentStream, appendHeldResult} from "./chat-fixture.mjs";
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
  for(const width of [1280,390]) for(const ko of [true,false]) { await check(width,ko); await proposalCheck(width,ko); }
  for(const width of [1440,390]) for(const ko of [true,false]) await templateProposalCheck(width,ko);
  for(const width of [1440,390]) for(const ko of [true,false]) for(const theme of ["light","dark"])
    await activityCheck(width,ko,theme);
  for(const width of [1440,390]) for(const ko of [true,false]) for(const theme of ["light","dark"])
    await heldStreamCheck(width,ko,theme);
} finally {await browser.close();}

async function proposalCheck(width, ko) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript((theme) => localStorage.setItem("wiki-theme", theme), ko ? "light" : "dark");
  page.setDefaultTimeout(9000);
  const errors = [], nav = navigationFixture(), runs = [];
  const consoleErrors = [];
  let role = "owner";
  let noteFetches = 0;
  let pendingSpec = null;
  let lastProposal = null;
  let lastAnswer = "";
  let releasePreview = null;
  const heldReleases = [];
  const notes = ["a", "b"].map((id) => ({ id, title: "Page " + id, body: "Fixture", rev: 1, workspace_id: "w" }));
  const data = () => ({
    "/session": { csrf: "fixture", workspace_id: "w", role, user: { id: "admin", display_name: "User", is_admin: true } },
    "/workspaces": [{ id: "w", role, name: "Alpha" }],
    "/notes": notes.map((n) => ({ ...n })),
    "/notes/a": { ...notes[0] },
    "/notes/b": { ...notes[1] },
    "/graph": { nodes: [], edges: [] },
    "/status": { jobs: [], indexed: 0, total: 0 },
    "/organization/settings": { enabled: false },
    "/setup/status": { enabled: false },
    "/collections": { collections: [], has_more: false, next_offset: null },
    "/agent/settings": { enabled: true, provider_id: "p1", config_id: "cfg", base_url: "https://fixture.invalid", model: "one", reasoning_effort: null, has_api_key: true, providers: [{ provider_id: "p1", provider_rev: "r1", kind: "custom", name: "Fixture", base_url: "https://fixture.invalid", has_api_key: true }] },
    "/agent/models": { config_id: "cfg", groups: [{ provider_id: "p1", provider_rev: "r1", name: "Fixture", items: [{ id: "one", label: "One", efforts: [], default_effort: null }], error: null }] },
  });
  const evilRequests = [];
  page.on("request", (req) => {
    if (new URL(req.url()).hostname === "evil.invalid") evilRequests.push(req.url());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  const chats = chatFixture();
  const bytes = (value) => Buffer.byteLength(value, "utf8");
  const answerCounter = { n: 0 };
  await page.route("**/*", async (route) => {
    const req = route.request(), path = new URL(req.url()).pathname, k = path.slice(4);
    if (k.startsWith("/agent/sessions")) return chats.serve(route);
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const f = join(process.argv[2], basename(path));
      return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
    }
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k.endsWith("/annotations")) return route.fulfill({ json: { manual: { tags: [], categories: [], related: [] }, related: [], derived: null } });
    if (k === "/preview-blocks") return route.fulfill({ json: { html: ["<p>Fixture</p>"] } });
    if (k.endsWith("/permissions")) return route.fulfill({ json: { read: true, write: role !== "viewer", admin: role === "owner", parent_id: null, restricted: false, grants: [] } });
    if (path === "/api/notes/a" && req.method() === "GET") noteFetches++;
    if (k === "/agent/run") {
      const body = req.postDataJSON();
      runs.push(body);
      const answer = "Proposal answer " + ++answerCounter.n;
      const appended = chats.append(body, answer);
      let p = null;
      if (pendingSpec) {
        const spec = pendingSpec;
        pendingSpec = null;
        p = chats.addProposal(appended.session.id, appended.turn_id, { preview: spec });
        lastProposal = p;
      }
      const response = {
        ...appended, answer, mode: "llm_rag", action: "ask", replace_allowed: false,
        suggested_links: [], tasks: [], source_truncated: false, insertable_markdown: "Result", suggested_title: "",
        citations: [], steps: [{ tool: "list_notes", label: "List", detail: "1", status: "done" }],
      };
      if (p) response.proposal = chats.publicRef(p);
      return route.fulfill({ json: response });
    }
    return route.fulfill({ json: data()[k] ?? [] });
  });
  const l = (s) => page.locator(s).first();
  const cardFor = (answer) => page.locator(".agent-msg-assistant").filter({ hasText: answer }).locator(".agent-proposal");
  const storageDump = () => page.evaluate(() => JSON.stringify({
    local: Object.assign({}, localStorage),
    session: Object.assign({}, sessionStorage),
    href: location.href,
  }));
  const assertNoLeak = async (...secrets) => {
    const dump = await storageDump();
    for (const secret of secrets) {
      if (!secret) continue;
      assert.ok(!dump.includes(secret), "leaked secret in storage or URL: " + secret.slice(0, 24));
    }
  };
  const sendProposal = async (prompt, spec) => {
    const before = await page.locator(".agent-proposal").count();
    pendingSpec = spec;
    await l(".agent-composer-input:visible").fill(prompt);
    await l(".agent-send-btn:visible").click();
    await page.waitForFunction((n) => document.querySelectorAll(".agent-proposal").length > n, before);
    lastAnswer = "Proposal answer " + answerCounter.n;
    return lastProposal;
  };
  const waitForDecisionStart = async (proposalId, beforeCount) => {
    const deadline = Date.now() + 5000;
    while (chats.decisionBodies.filter((d) => d.proposal_id === proposalId).length <= beforeCount) {
      if (Date.now() > deadline)
        throw new Error("decision POST did not start in time for " + proposalId);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const boundedWait = async (predicate, label, timeout = 4000) => {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for " + label);
      await page.waitForTimeout(20);
    }
  };
  const startUncertainProposal = async (prompt, beforeBody, afterBody, options = {}) => {
    const expiresIn = options.expiresIn ?? 900;
    const waitBeforeRelease = options.waitBeforeRelease ?? 1200;
    const getErrors = options.getErrors ?? [{ status: 503, detail: "action_unavailable" }];
    const proposal = await sendProposal(prompt, updatePreview(beforeBody, afterBody, { warnings: [] }));
    proposal.expires_at = new Date(Date.now() + expiresIn).toISOString();
    proposal.onApprove = () => { notes[0] = { ...notes[0], body: afterBody, rev: 2 }; };
    proposal.dropNextDecisionAfterApply = true;
    const c = cardFor(lastAnswer);
    await c.locator(".agent-proposal-toggle").click();
    await c.locator(".agent-proposal-pre").first().waitFor();
    proposal.getErrors = getErrors.map((e) => ({ ...e }));
    let release;
    proposal.delayDecisionAfterApply = new Promise((resolve) => { release = resolve; });
    heldReleases.push(() => release?.());
    const posts = chats.decisionBodies.filter((d) => d.proposal_id === proposal.proposal_id).length;
    await c.locator(".agent-proposal-approve").click();
    await waitForDecisionStart(proposal.proposal_id, posts);
    if (waitBeforeRelease > 0) await page.waitForTimeout(waitBeforeRelease);
    release();
    await c.getByText(ko ? "결과를 확인할 수 없습니다. 페이지를 새로고침한 뒤 상태를 확인하세요." : "Could not confirm the result. Reload the page to check the status.", { exact: true }).waitFor();
    await page.waitForTimeout(150);
    return { card: c, proposal };
  };
  const openAI = async () => {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await l("#note-title").waitFor();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page.locator(".nav-quick-item:visible").getByText(ko ? "AI 에이전트" : "AI agent", { exact: true }).click();
    await l(".agent-composer-model:visible").getByText(/One/).waitFor();
  };
  const pageSnap = (body, rev, title = "Page a") => ({ title, icon: "", rev, parent_id: null, body, byte_count: bytes(body) });
  const updatePreview = (beforeBody, afterBody, extra = {}) => ({
    kind: "update_page",
    workspace: { id: "w", name: "Alpha" },
    target_id: "a",
    collection: null,
    from_path: [{ id: "00000000-0000-4000-8000-000000000001", title: "Root <img src=\"https://evil.invalid/r.png\">", rev: 1 }],
    to_path: null,
    expected_rev: 1,
    mode: "replace",
    before: pageSnap(beforeBody, 1),
    after: pageSnap(afterBody, 2),
    warnings: ["clears_body"],
    ...extra,
  });
  try {
    await openAI();
    // Non-proposal answer with JSON-like text and step label must not synthesize controls.
    await l(".agent-composer-input:visible").fill("no proposal");
    await l(".agent-send-btn:visible").click();
    await page.getByText("Proposal answer 1", { exact: true }).first().waitFor();
    assert.equal(await page.locator(".agent-proposal").count(), 0);

    // 1. Malicious Markdown/HTML, delayed preview, Escape, exact diff, double click approve, clean note reload.
    const beforeBody = "line 1\r\n  <img src=\"https://evil.invalid/x.png\" onerror=\"window.__xss=1\">\r\n<script>window.__xss=2</script>\r\n[a](javascript:window.__xss=3)";
    const p1 = await sendProposal("proposal one", updatePreview(beforeBody, "", { warnings: ["clears_body", "unknown_code"] }));
    p1.review_token = "token-SECRET-p1";
    p1.onApprove = () => { notes[0] = { ...notes[0], body: "", rev: 2 }; };
    const answer1 = "Proposal answer 2";
    let card = cardFor(answer1);
    await card.waitFor();
    assert.equal(await card.locator(".agent-proposal-status").innerText(), ko ? "실행 전 확인 필요" : "Approval required");
    assert.equal(await card.locator(".agent-msg-actions").count(), 0);
    const aiActions = page.locator(".agent-msg-assistant").filter({ hasText: answer1 }).locator(".agent-msg-actions");
    assert.equal(await aiActions.getByText(ko ? "문서에 삽입" : "Insert into page", { exact: true }).count(), 0);
    assert.equal(await aiActions.getByText(ko ? "본문 교체" : "Replace page", { exact: true }).count(), 0);
    assert.equal(await aiActions.getByText(ko ? "새 문서로 만들기" : "Create page", { exact: true }).count(), 0);
    let release;
    p1.delayPreview = new Promise((resolve) => { releasePreview = resolve; });
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-body").waitFor();
    await card.getByText(ko ? "변경 내용을 불러오는 중…" : "Loading change details…", { exact: true }).waitFor();
    assert.equal(await card.locator(".agent-proposal-toggle").getAttribute("aria-busy"), "true");
    assert.equal(await card.getByRole("button", { name: ko ? "실행" : "Approve", exact: true }).isDisabled(), true);
    releasePreview();
    await card.locator(".agent-proposal-pre").first().waitFor();
    const pres = card.locator(".agent-proposal-pre");
    assert.equal(await pres.count(), 2);
    assert.equal(await pres.nth(0).textContent(), beforeBody);
    assert.equal(await pres.nth(1).textContent(), "");
    const cardText = await card.innerText();
    assert.match(cardText, new RegExp(bytes(beforeBody) + (ko ? "바이트" : " bytes")));
    assert.ok((await card.innerText()).includes(ko ? "본문이 비워집니다" : "body will be cleared"));
    assert.ok((await card.innerText()).includes(ko ? "추가 확인이 필요한 경고" : "warning that needs review"));
    assert.equal(await card.locator("a, img, script, iframe, object, embed, video, audio, link").count(), 0);
    assert.deepEqual(evilRequests, []);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(new URL(page.url()).href, "https://example.invalid/?workspace=w&note=a");
    // accessible structure and focus ring/name/controls
    const ids = await card.evaluate((el) => {
      const sec = el;
      const toggle = el.querySelector(".agent-proposal-toggle");
      const panel = el.querySelector(".agent-proposal-body");
      return {
        labelled: sec.getAttribute("aria-labelledby"),
        titleId: sec.querySelector(".agent-proposal-title")?.id,
        controls: toggle?.getAttribute("aria-controls"),
        panelId: panel?.id,
        expanded: toggle?.getAttribute("aria-expanded"),
        regionRole: panel?.getAttribute("role"),
        busy: panel?.getAttribute("aria-busy"),
      };
    });
    assert.equal(ids.labelled, ids.titleId);
    assert.equal(ids.controls, ids.panelId);
    assert.equal(ids.expanded, "true");
    assert.equal(ids.regionRole, "region");
    await card.locator(".agent-proposal-toggle").focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.className.includes("agent-proposal-approve")), true);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.className.includes("agent-proposal-reject")), true);
    // keyboard/touch/contrast/overflow checks while expanded
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    const layout = await card.evaluate((el) => {
      const pre = el.querySelector(".agent-proposal-pre");
      const r = el.getBoundingClientRect();
      const panes = [...el.querySelectorAll(".agent-proposal-pane")].map((n) => n.getBoundingClientRect());
      const contrastInfo = (() => {
        const parse = (value) => {
          const m = value.match(/rgba?\(([^)]+)\)/);
          if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p[3] ?? 1]; }
          const s = value.match(/color\(srgb ([^)]+)\)/);
          if (s) { const p = s[1].split(/[ /]+/).filter(Boolean).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1]; }
          return null;
        };
        const bg = (node) => { let cur = node; while (cur) { const c = parse(getComputedStyle(cur).backgroundColor); if (c && c[3] > 0.9) return c; cur = cur.parentElement; } return [255, 255, 255, 1]; };
        const lum = (c) => { const a = c.slice(0, 3).map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
        const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
        const targets = [".agent-proposal-title", ".agent-proposal-status", ".agent-proposal-warning", ".agent-proposal-label", ".agent-proposal-approve", ".agent-proposal-reject"];
        const rows = targets.map((sel) => {
          const node = el.querySelector(sel); if (!node) return { sel, ratio: 10 };
          const fg = parse(getComputedStyle(node).color) || [0, 0, 0, 1];
          const b = bg(node);
          return { sel, fg, bg: b, fgRaw: getComputedStyle(node).color, bgRaw: getComputedStyle(node).backgroundColor, ratio: ratio(fg, b) };
        });
        return { min: Math.min(...rows.map((r) => r.ratio)), rows };
      })();
      const contrast = contrastInfo.min;
      return {
        right: r.right, left: r.left, vw: innerWidth,
        docOverflow: document.documentElement.scrollWidth <= innerWidth,
        stacked: innerWidth > 699 ? true : panes[1].top >= panes[0].bottom - 1,
        preWrap: getComputedStyle(pre).whiteSpace === "pre-wrap",
        preOverflow: pre.scrollWidth <= pre.clientWidth + 1,
        contrast,
        contrastRows: contrastInfo.rows,
      };
    });
    assert.ok(layout.left >= -1 && layout.right <= layout.vw + 1, "card within viewport");
    assert.ok(layout.docOverflow, "no page horizontal overflow");
    assert.ok(layout.stacked, "mobile stacks before/after");
    assert.ok(layout.preWrap, "verbatim whitespace preserved");
    assert.ok(layout.preOverflow, "pre wraps without horizontal overflow");
    assert.ok(layout.contrast >= 4.5, "AA contrast " + layout.contrast + " " + JSON.stringify(layout.contrastRows));
    await assertNoLeak(p1.review_token, "line 1", "evil.invalid");
    // Escape collapses without POST and restores focus to toggle.
    await card.locator(".agent-proposal-toggle").focus();
    await page.keyboard.press("Escape");
    await card.locator(".agent-proposal-body").waitFor({ state: "hidden" });
    assert.equal(await card.locator(".agent-proposal-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("agent-proposal-toggle")), true);
    assert.equal(chats.decisionBodies.length, 0);
    // Reopen and double click Approve; only one exact POST body.
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    const approve = card.locator(".agent-proposal-approve");
    assert.equal(await approve.isDisabled(), false);
    const noteFetchPromise = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/notes/a" && r.request().method() === "GET");
    await approve.evaluate((el) => { el.click(); el.click(); });
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    await noteFetchPromise;
    await page.waitForFunction(() => document.activeElement?.classList.contains("agent-proposal-status"));
    const p1Posts = chats.decisionBodies.filter((d) => d.proposal_id === p1.proposal_id);
    assert.equal(p1Posts.length, 1);
    assert.deepEqual(p1Posts[0].body, { decision: "approve", turn_id: p1.turn_id, review_token: "token-SECRET-p1" });
    assert.equal(noteFetches >= 1, true);
    assert.equal(await l(".agent-composer:visible").count(), 1);
    await assertNoLeak(p1.review_token);

    // 2. Reject sends exact body without token and does not refresh workspace.
    const p2 = await sendProposal("proposal two", updatePreview("old", "new", { warnings: [] }));
    const answer2 = "Proposal answer 3";
    card = cardFor(answer2);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    const reject = card.locator(".agent-proposal-reject");
    assert.equal(await reject.isDisabled(), false);
    const fetchesBeforeReject = noteFetches;
    await reject.click();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "취소됨" : "Rejected" }).waitFor();
    const p2Posts = chats.decisionBodies.filter((d) => d.proposal_id === p2.proposal_id);
    assert.equal(p2Posts.length, 1);
    assert.deepEqual(p2Posts[0].body, { decision: "reject", turn_id: p2.turn_id });
    assert.equal("review_token" in p2Posts[0].body, false);
    await page.waitForTimeout(120);
    assert.equal(noteFetches, fetchesBeforeReject);

    // 3. Expiry clears preview/token and hides actions.
    const p3 = await sendProposal("proposal expiry", updatePreview("before expiry", "after expiry", { warnings: [] }));
    p3.expires_at = new Date(Date.now() + 900).toISOString();
    const answer3 = "Proposal answer 4";
    card = cardFor(answer3);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "만료됨" : "Expired" }).waitFor({ timeout: 4000 });
    assert.equal(await card.locator(".agent-proposal-body").count(), 0);
    assert.equal(await card.locator(".agent-proposal-approve").count(), 0);
    await assertNoLeak(p3.review_token, "before expiry");

    // 4. Lost decision response (still pending) re-fetches GET status and never retries POST.
    const p4 = await sendProposal("proposal lost pending", updatePreview("lost before", "lost after", { warnings: [] }));
    p4.decisionError = { status: 503, detail: "action_unavailable" };
    const answer4 = "Proposal answer 5";
    card = cardFor(answer4);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    const getsBeforeLost = chats.previewGets.filter((g) => g.proposal_id === p4.proposal_id).length;
    const postsBeforeLost = chats.decisionBodies.filter((d) => d.proposal_id === p4.proposal_id).length;
    await card.locator(".agent-proposal-approve").click();
    await card.getByText(ko ? "결정 결과를 확인하지 못했습니다." : "The decision result was not confirmed.", { exact: false }).waitFor();
    assert.equal(chats.previewGets.filter((g) => g.proposal_id === p4.proposal_id).length, getsBeforeLost + 1);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p4.proposal_id).length, postsBeforeLost + 1);
    assert.equal(await card.locator(".agent-proposal-approve").isDisabled(), true);
    assert.equal(await card.locator(".agent-proposal-pre").count(), 0);
    await assertNoLeak(p4.review_token, "lost before");

    // 5. Lost response after apply discovers terminal receipt through GET.
    const p5 = await sendProposal("proposal lost applied", updatePreview("applied before", "applied after", { warnings: [] }));
    p5.dropNextDecisionAfterApply = true;
    const answer5 = "Proposal answer 6";
    card = cardFor(answer5);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    await card.locator(".agent-proposal-approve").click();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p5.proposal_id).length, 1);
    assert.ok(chats.previewGets.filter((g) => g.proposal_id === p5.proposal_id).length >= 2);

    // 6. Stale decision disables approval, clears preview and still allows Reject.
    const p6 = await sendProposal("proposal stale", updatePreview("stale before", "stale after", { warnings: [] }));
    p6.staleDecision = true;
    const answer6 = "Proposal answer 7";
    card = cardFor(answer6);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    await card.locator(".agent-proposal-approve").click();
    await card.getByText(ko ? "대상이 변경되었습니다. 다시 요청하세요." : "The target changed. Request a new proposal.", { exact: true }).waitFor();
    assert.equal(await card.locator(".agent-proposal-pre").count(), 0);
    assert.equal(await card.locator(".agent-proposal-approve").isDisabled(), true);
    assert.equal(await card.locator(".agent-proposal-reject").isDisabled(), false);
    await card.locator(".agent-proposal-reject").click();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "취소됨" : "Rejected" }).waitFor();
    const p6Posts = chats.decisionBodies.filter((d) => d.proposal_id === p6.proposal_id);
    assert.equal(p6Posts.length, 2);
    assert.deepEqual(p6Posts[1].body, { decision: "reject", turn_id: p6.turn_id });

    // 7. Database property + permanent row delete previews: options, cells, warnings, destructive styling, inert URLs.
    const prop = { id: "priority", name: "Priority <b>x</b>", type: "select", options: [{ value: "High", color: "red" }, { value: "<img src=\"https://evil.invalid/o.png\">", color: "blue" }] };
    const dbBefore = { name: "Tasks", description: "Desc", icon: "i:table", default_view_kind: "table", properties: [{ id: "title", name: "Title", type: "text" }] };
    const dbAfter = { ...dbBefore, properties: [{ id: "title", name: "Title", type: "text" }, prop] };
    const p7 = await sendProposal("proposal property", {
      kind: "add_collection_property", workspace: { id: "w", name: "Alpha" }, target_id: "db1",
      collection: { id: "db1", name: "Tasks" }, from_path: null, to_path: null, expected_rev: null, mode: null,
      before: dbBefore, after: dbAfter, warnings: [],
    });
    const answer7 = "Proposal answer 8";
    card = cardFor(answer7);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-properties").first().waitFor();
    const propertyText = await card.innerText();
    assert.ok(propertyText.includes("Priority <b>x</b>"));
    assert.ok(propertyText.includes("High") && propertyText.includes("red"));
    assert.ok(propertyText.includes("blue") && propertyText.includes("<img src=\"https://evil.invalid/o.png\">"));
    assert.ok(propertyText.includes("priority") || (await card.locator(`[title="priority"]`).count()) > 0);
    assert.equal(await card.locator("img").count(), 0);
    await page.keyboard.press("Escape");
    await card.locator(".agent-proposal-body").waitFor({ state: "hidden" });

    const rowBefore = {
      title: "Row <img src=\"https://evil.invalid/row.png\">", icon: "", cover: "", position: 2,
      cells: [
        { property_id: "url_prop", name: "Link", type: "url", value: "https://evil.invalid/cell" },
        { property_id: "note_prop", name: "Memo", type: "text", value: "safe \u202e evil" },
        { property_id: "check_prop", name: "Done", type: "checkbox", value: false },
      ],
    };
    const p8 = await sendProposal("proposal delete row", {
      kind: "delete_collection_item", workspace: { id: "w", name: "Alpha" }, target_id: "row1",
      collection: { id: "db1", name: "Tasks" }, from_path: null, to_path: null, expected_rev: null, mode: null,
      before: rowBefore, after: null, warnings: ["permanent_item_delete", "linked_document_unchanged"],
    });
    const answer8 = "Proposal answer 9";
    card = cardFor(answer8);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-warning.is-destructive").waitFor();
    assert.equal(await card.evaluate((el) => el.classList.contains("is-destructive")), true);
    const deleteText = await card.innerText();
    assert.ok(deleteText.includes(ko ? "독립 항목이 영구 삭제됩니다." : "The standalone item will be permanently deleted."));
    assert.ok(deleteText.includes(ko ? "연결된 문서는 유지됩니다." : "The linked document will not change."));
    assert.ok(deleteText.includes("U+202E"));
    assert.ok(deleteText.includes("https://evil.invalid/cell"));
    assert.equal(await card.locator("a, img").count(), 0);
    const approve8 = card.locator(".agent-proposal-approve");
    assert.ok((await approve8.getAttribute("class")).includes("danger"));
    await page.keyboard.press("Escape");
    await card.locator(".agent-proposal-body").waitFor({ state: "hidden" });

    // 8. Preview-get stale / unavailable / role denial and viewer cannot execute.
    const p9 = await sendProposal("proposal preview unavailable", updatePreview("x", "y", { warnings: [] }));
    p9.previewError = { status: 404, detail: "Proposal not found" };
    const answer9 = "Proposal answer 10";
    card = cardFor(answer9);
    await card.locator(".agent-proposal-toggle").click();
    await card.getByText(ko ? "변경안을 확인할 수 없습니다." : "Could not verify this proposal.", { exact: true }).waitFor();
    assert.equal(await card.locator(".agent-proposal-approve").isDisabled(), true);
    assert.equal(await card.locator(".agent-proposal-reject").isDisabled(), true);
    await page.keyboard.press("Escape");

    // 9. Exact integer previews preserve unsafe integers verbatim for create/update/delete.
    const bigRow = (title, position) => ({
      title, icon: "", cover: "", position,
      cells: [{ property_id: "big", name: "Big", type: "number", value: "9007199254740993" }],
    });
    const bigBase = {
      workspace: { id: "w", name: "Alpha" }, collection: { id: "db1", name: "Tasks" },
      from_path: null, to_path: null, expected_rev: null, mode: null,
    };
    for (const [prompt, preview] of [
      ["proposal big create", {
        kind: "create_collection_item", ...bigBase, target_id: "row-big-create",
        before: null, after: bigRow("Big create", 3), warnings: [],
      }],
      ["proposal big update", {
        kind: "update_collection_item", ...bigBase, target_id: "row-big-update",
        before: bigRow("Big update", 4), after: bigRow("Big update next", 4), warnings: [],
      }],
      ["proposal big delete", {
        kind: "delete_collection_item", ...bigBase, target_id: "row-big-delete",
        before: bigRow("Big delete", 5), after: null,
        warnings: ["permanent_item_delete", "linked_document_unchanged"],
      }],
    ]) {
      await sendProposal(prompt, preview);
      card = cardFor(lastAnswer);
      await card.locator(".agent-proposal-toggle").click();
      await card.locator(".agent-proposal-cells").first().waitFor();
      const bigText = await card.innerText();
      assert.ok(bigText.includes("9007199254740993"), "exact integer rendered: " + bigText);
      assert.ok(!bigText.includes("9007199254740992"), "rounded integer absent: " + bigText);
      await page.keyboard.press("Escape");
      await card.locator(".agent-proposal-body").waitFor({ state: "hidden" });
    }

    // 10. Delayed approve crossing local expires_at still applies the real receipt.
    const pExpiry = await sendProposal("proposal delayed expiry", updatePreview("delayed before", "delayed after", { warnings: [] }));
    pExpiry.expires_at = new Date(Date.now() + 700).toISOString();
    pExpiry.onApprove = () => { notes[0] = { ...notes[0], body: "delayed applied", rev: 2 }; };
    card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    let releaseExpiry;
    pExpiry.delayDecisionAfterApply = new Promise((resolve) => { releaseExpiry = resolve; });
    heldReleases.push(() => releaseExpiry?.());
    const expiryPosts = chats.decisionBodies.filter((d) => d.proposal_id === pExpiry.proposal_id).length;
    const expiryFetches = noteFetches;
    await card.locator(".agent-proposal-approve").click();
    await waitForDecisionStart(pExpiry.proposal_id, expiryPosts);
    await page.waitForTimeout(1000);
    assert.equal(await card.getAttribute("data-status"), "pending");
    assert.ok(!/(Expired|만료)/.test(await card.locator(".agent-proposal-status").innerText()));
    releaseExpiry();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    await boundedWait(() => noteFetches > expiryFetches, "workspace refresh after delayed approve");
    assert.equal(await card.getAttribute("data-status"), "approved");
    assert.ok(noteFetches > expiryFetches);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === pExpiry.proposal_id).length, 1);

    // 11. Escape collapse during an in-flight approve still settles the real receipt.
    const pCollapse = await sendProposal("proposal collapse escape", updatePreview("collapse before", "collapse after", { warnings: [] }));
    pCollapse.onApprove = () => { notes[0] = { ...notes[0], body: "collapse applied", rev: 2 }; };
    card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    let releaseCollapse;
    pCollapse.delayDecision = new Promise((resolve) => { releaseCollapse = resolve; });
    heldReleases.push(() => releaseCollapse?.());
    const collapsePosts = chats.decisionBodies.filter((d) => d.proposal_id === pCollapse.proposal_id).length;
    const collapseFetches = noteFetches;
    await card.locator(".agent-proposal-approve").click();
    await waitForDecisionStart(pCollapse.proposal_id, collapsePosts);
    await page.keyboard.press("Escape");
    await card.locator(".agent-proposal-body").waitFor({ state: "hidden" });
    assert.equal(await card.locator(".agent-proposal-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === pCollapse.proposal_id).length, 1);
    releaseCollapse();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    await boundedWait(() => noteFetches > collapseFetches, "workspace refresh after collapsed approve");
    assert.ok(noteFetches > collapseFetches);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === pCollapse.proposal_id).length, 1);

    // 12. Toggle collapse during an in-flight approve reconciles a 503 via GET receipt.
    const pReconcile = await sendProposal("proposal collapse reconcile", updatePreview("reconcile before", "reconcile after", { warnings: [] }));
    pReconcile.dropNextDecisionAfterApply = true;
    card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    let releaseReconcile;
    pReconcile.delayDecision = new Promise((resolve) => { releaseReconcile = resolve; });
    heldReleases.push(() => releaseReconcile?.());
    const reconcileGets = chats.previewGets.filter((g) => g.proposal_id === pReconcile.proposal_id).length;
    const reconcilePosts = chats.decisionBodies.filter((d) => d.proposal_id === pReconcile.proposal_id).length;
    await card.locator(".agent-proposal-approve").click();
    await waitForDecisionStart(pReconcile.proposal_id, reconcilePosts);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-body").waitFor({ state: "hidden" });
    releaseReconcile();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    assert.ok(chats.previewGets.filter((g) => g.proposal_id === pReconcile.proposal_id).length > reconcileGets);
    assert.equal(await card.locator(".agent-proposal-body").count(), 0);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === pReconcile.proposal_id).length, 1);

    // 13. Delayed 503 crossing expiry plus failed receipt GET stays uncertain and retries GET only.
    const pUncertain = await sendProposal("proposal uncertain receipt", updatePreview("uncertain before", "uncertain after", { warnings: [] }));
    pUncertain.expires_at = new Date(Date.now() + 900).toISOString();
    pUncertain.onApprove = () => { notes[0] = { ...notes[0], body: "uncertain applied", rev: 2 }; };
    pUncertain.dropNextDecisionAfterApply = true;
    card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    pUncertain.getErrors = [{ status: 503, detail: "action_unavailable" }];
    let releaseUncertain;
    pUncertain.delayDecisionAfterApply = new Promise((resolve) => { releaseUncertain = resolve; });
    heldReleases.push(() => releaseUncertain?.());
    const uncertainPosts = chats.decisionBodies.filter((d) => d.proposal_id === pUncertain.proposal_id).length;
    const uncertainGets = chats.previewGets.filter((g) => g.proposal_id === pUncertain.proposal_id).length;
    const uncertainFetches = noteFetches;
    await card.locator(".agent-proposal-approve").click();
    await waitForDecisionStart(pUncertain.proposal_id, uncertainPosts);
    await page.waitForTimeout(1200);
    releaseUncertain();
    await card.getByText(ko ? "결과를 확인할 수 없습니다. 페이지를 새로고침한 뒤 상태를 확인하세요." : "Could not confirm the result. Reload the page to check the status.", { exact: true }).waitFor();
    await page.waitForTimeout(150);
    assert.equal(await card.getAttribute("data-status"), "pending");
    assert.ok(!/(Expired|만료)/.test(await card.locator(".agent-proposal-status").innerText()));
    assert.equal(await card.locator(".agent-proposal-approve").isDisabled(), true);
    assert.equal(await card.locator(".agent-proposal-reject").isDisabled(), true);
    assert.equal(await card.locator(".agent-proposal-toggle").count(), 1);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === pUncertain.proposal_id).length, 1);
    assert.ok(chats.previewGets.filter((g) => g.proposal_id === pUncertain.proposal_id).length > uncertainGets);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    await boundedWait(() => noteFetches > uncertainFetches, "workspace refresh after GET-only retry");
    assert.equal(await card.getAttribute("data-status"), "approved");
    assert.ok(noteFetches > uncertainFetches);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === pUncertain.proposal_id).length, 1);

    // 14. Escape collapse and reopening on an uncertain card keeps GET-only recovery until terminal.
    const uncertainEsc = await startUncertainProposal("proposal uncertain escape", "escape uncertain before", "escape uncertain after");
    await uncertainEsc.card.locator(".agent-proposal-toggle").focus();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    assert.equal(await uncertainEsc.card.getAttribute("data-status"), "pending");
    assert.ok(!/(Expired|만료)/.test(await uncertainEsc.card.locator(".agent-proposal-status").innerText()));
    assert.equal(await uncertainEsc.card.locator(".agent-proposal-toggle").count(), 1);
    assert.equal(await uncertainEsc.card.locator(".agent-proposal-body").count(), 0);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === uncertainEsc.proposal.proposal_id).length, 1);
    const escapeGets = chats.previewGets.filter((g) => g.proposal_id === uncertainEsc.proposal.proposal_id).length;
    await uncertainEsc.card.locator(".agent-proposal-toggle").click();
    await uncertainEsc.card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    assert.equal(await uncertainEsc.card.getAttribute("data-status"), "approved");
    assert.ok(chats.previewGets.filter((g) => g.proposal_id === uncertainEsc.proposal.proposal_id).length > escapeGets);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === uncertainEsc.proposal.proposal_id).length, 1);

    // 15. Opening another proposal card while uncertain keeps GET-only recovery on the first card.
    const uncertainA = await startUncertainProposal("proposal uncertain card a", "uncertain a before", "uncertain a after");
    await sendProposal("proposal card b", updatePreview("card b before", "card b after", { warnings: [] }));
    const cardB = cardFor(lastAnswer);
    await cardB.locator(".agent-proposal-toggle").click();
    await cardB.locator(".agent-proposal-pre").first().waitFor();
    await page.waitForTimeout(150);
    assert.equal(await uncertainA.card.getAttribute("data-status"), "pending");
    assert.ok(!/(Expired|만료)/.test(await uncertainA.card.locator(".agent-proposal-status").innerText()));
    assert.equal(await uncertainA.card.locator(".agent-proposal-toggle").count(), 1);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === uncertainA.proposal.proposal_id).length, 1);
    const cardAGets = chats.previewGets.filter((g) => g.proposal_id === uncertainA.proposal.proposal_id).length;
    await uncertainA.card.locator(".agent-proposal-toggle").click();
    await uncertainA.card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    assert.equal(await uncertainA.card.getAttribute("data-status"), "approved");
    assert.ok(chats.previewGets.filter((g) => g.proposal_id === uncertainA.proposal.proposal_id).length > cardAGets);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === uncertainA.proposal.proposal_id).length, 1);

    // 16. Uncertain receipt retry GET 404 before the local deadline stays unavailable, not pending/expired.
    const p404Before = await startUncertainProposal("proposal receipt 404 before", "404 before body", "404 after body", {
      expiresIn: 60000,
      waitBeforeRelease: 0,
      getErrors: [{ status: 503, detail: "action_unavailable" }, { status: 404, detail: "Proposal not found" }],
    });
    await p404Before.card.locator(".agent-proposal-toggle").click();
    await p404Before.card.locator(".agent-proposal-status").filter({ hasText: ko ? "변경안을 확인할 수 없습니다." : "Could not verify this proposal.", exact: true }).waitFor();
    await page.waitForTimeout(150);
    assert.equal(await p404Before.card.getAttribute("data-status"), "unavailable");
    const p404BeforeStatus = await p404Before.card.locator(".agent-proposal-status").innerText();
    assert.ok(!/(Expired|만료|Approval required|실행 전 확인 필요)/.test(p404BeforeStatus));
    assert.equal(await p404Before.card.locator(".agent-proposal-approve").isDisabled(), true);
    assert.equal(await p404Before.card.locator(".agent-proposal-reject").isDisabled(), true);
    assert.equal(await p404Before.card.locator(".agent-proposal-toggle").count(), 1);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p404Before.proposal.proposal_id).length, 1);
    const p404BeforeGets = chats.previewGets.filter((g) => g.proposal_id === p404Before.proposal.proposal_id).length;
    await p404Before.card.locator(".agent-proposal-toggle").click();
    await p404Before.card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    assert.equal(await p404Before.card.getAttribute("data-status"), "approved");
    assert.ok(chats.previewGets.filter((g) => g.proposal_id === p404Before.proposal.proposal_id).length > p404BeforeGets);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p404Before.proposal.proposal_id).length, 1);

    // 17. Uncertain receipt retry GET 404 after the local deadline stays unavailable, then GET-only retry settles approved.
    const p404After = await startUncertainProposal("proposal receipt 404 after", "404 after deadline body", "404 after deadline applied", {
      expiresIn: 900,
      waitBeforeRelease: 1200,
      getErrors: [{ status: 503, detail: "action_unavailable" }, { status: 404, detail: "Proposal not found" }],
    });
    assert.ok(Date.parse(p404After.proposal.expires_at) <= Date.now());
    assert.equal(await p404After.card.getAttribute("data-status"), "pending");
    await p404After.card.locator(".agent-proposal-toggle").click();
    await p404After.card.locator(".agent-proposal-status").filter({ hasText: ko ? "변경안을 확인할 수 없습니다." : "Could not verify this proposal.", exact: true }).waitFor();
    await page.waitForTimeout(150);
    assert.equal(await p404After.card.getAttribute("data-status"), "unavailable");
    const p404AfterStatus = await p404After.card.locator(".agent-proposal-status").innerText();
    assert.ok(!/(Expired|만료|Approval required|실행 전 확인 필요)/.test(p404AfterStatus));
    assert.equal(await p404After.card.locator(".agent-proposal-approve").isDisabled(), true);
    assert.equal(await p404After.card.locator(".agent-proposal-reject").isDisabled(), true);
    assert.equal(await p404After.card.locator(".agent-proposal-toggle").count(), 1);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p404After.proposal.proposal_id).length, 1);
    const p404AfterGets = chats.previewGets.filter((g) => g.proposal_id === p404After.proposal.proposal_id).length;
    await p404After.card.locator(".agent-proposal-toggle").click();
    await p404After.card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    assert.equal(await p404After.card.getAttribute("data-status"), "approved");
    assert.ok(chats.previewGets.filter((g) => g.proposal_id === p404After.proposal.proposal_id).length > p404AfterGets);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p404After.proposal.proposal_id).length, 1);

    // 18. Uncertain receipt retry GET 410 settles cleanly as expired with no second POST.
    const p410 = await startUncertainProposal("proposal receipt 410", "410 before body", "410 after body", {
      expiresIn: 60000,
      waitBeforeRelease: 0,
      getErrors: [{ status: 503, detail: "action_unavailable" }, { status: 410, detail: "proposal_expired" }],
    });
    await p410.card.locator(".agent-proposal-toggle").click();
    await p410.card.locator(".agent-proposal-status").filter({ hasText: ko ? "만료됨" : "Expired" }).waitFor();
    assert.equal(await p410.card.getAttribute("data-status"), "expired");
    assert.equal(await p410.card.locator(".agent-proposal-approve").count(), 0);
    assert.equal(await p410.card.locator(".agent-proposal-toggle").count(), 0);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p410.proposal.proposal_id).length, 1);

    // 19. Dirty guard: rendering never invokes wikiFlushBlock; approval still blocks on unflushed edits.
    const pDirty = await sendProposal("proposal dirty guard", updatePreview("dirty before", "dirty after", { warnings: [] }));
    card = cardFor(lastAnswer);
    await page.evaluate(() => {
      window.__flushCalls = 0;
      window.__previousFlush = window.wikiFlushBlock;
      window.wikiFlushBlock = () => {
        window.__flushCalls++;
        return "unflushed edit body";
      };
    });
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    assert.equal(await page.evaluate(() => window.__flushCalls), 0);
    assert.equal(await card.locator(".agent-proposal-approve").isDisabled(), false);
    const dirtyPosts = chats.decisionBodies.filter((d) => d.proposal_id === pDirty.proposal_id).length;
    await card.locator(".agent-proposal-approve").click();
    await card.getByText(ko ? "문서에 저장하지 않은 편집 내용이 있습니다" : "This page has unsaved edits", { exact: false }).waitFor();
    assert.ok((await page.evaluate(() => window.__flushCalls)) >= 1);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === pDirty.proposal_id).length, dirtyPosts);
    assert.equal(await card.getAttribute("data-status"), "pending");
    await page.evaluate(() => {
      if (window.__previousFlush) window.wikiFlushBlock = window.__previousFlush;
      else delete window.wikiFlushBlock;
    });
    await page.keyboard.press("Escape");
    await card.locator(".agent-proposal-body").waitFor({ state: "hidden" });

    const p10 = await sendProposal("proposal viewer", updatePreview("v", "w", { warnings: [] }));
    p10.previewError = { status: 403, detail: "Editor access required" };
    p10.decisionDenied = true;
    const answer10 = lastAnswer;
    role = "viewer";
    await page.reload();
    await openAI();
    await cardFor(answer10).waitFor();
    card = cardFor(answer10);
    assert.equal(await card.locator(".agent-proposal-toggle").count(), 1);
    await card.locator(".agent-proposal-toggle").click();
    await card.getByText(ko ? "이 변경을 실행할 권한이 없습니다." : "You do not have permission to apply this change.", { exact: true }).waitFor();
    assert.equal(await card.locator(".agent-proposal-approve").isDisabled(), true);
    assert.equal(await card.locator(".agent-proposal-reject").isDisabled(), true);
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === p10.proposal_id).length, 0);
    await assertNoLeak(p10.review_token);
    assert.deepEqual(consoleErrors.filter((text) => /Cannot update a component|while rendering/i.test(text)), []);
    assert.deepEqual(errors, []);
    console.log("PASS proposal", width, ko ? "ko" : "en");
  } catch (e) {
    console.error("proposal", width, ko, e.message, errors, runs.length, (await page.locator("body").innerText()).slice(-700));
    process.exitCode = 1;
  } finally {
    releasePreview?.();
    for (const release of heldReleases.splice(0)) release();
    await page.waitForTimeout(50).catch(() => {});
    await page.close();
  }
}


async function templateProposalCheck(width, ko) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript((theme) => localStorage.setItem("wiki-theme", theme), ko ? "light" : "dark");
  page.setDefaultTimeout(9000);
  const errors = [], consoleErrors = [], nav = navigationFixture();
  const notes = ["a", "b"].map((id) => ({ id, title: "Page " + id, body: "Fixture", rev: 1, workspace_id: "w", indexed: 1 }));
  let noteListReads = 0;
  let pendingSpec = null;
  let lastProposal = null;
  let lastAnswer = "";
  const data = () => ({
    "/session": { csrf: "fixture", workspace_id: "w", role: "owner", user: { id: "admin", display_name: "User", is_admin: true } },
    "/workspaces": [{ id: "w", role: "owner", name: "Alpha" }],
    "/notes/a": { ...notes[0] },
    "/notes/b": { ...notes[1] },
    "/graph": { nodes: [], edges: [] },
    "/status": { jobs: [], indexed: 0, total: 0 },
    "/organization/settings": { enabled: false },
    "/setup/status": { enabled: false },
    "/collections": { collections: [], has_more: false, next_offset: null },
    "/agent/settings": { enabled: true, provider_id: "p1", config_id: "cfg", base_url: "https://fixture.invalid", model: "one", reasoning_effort: null, has_api_key: true, providers: [{ provider_id: "p1", provider_rev: "r1", kind: "custom", name: "Fixture", base_url: "https://fixture.invalid", has_api_key: true }] },
    "/agent/models": { config_id: "cfg", groups: [{ provider_id: "p1", provider_rev: "r1", name: "Fixture", items: [{ id: "one", label: "One", efforts: [], default_effort: null }], error: null }] },
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  const chats = chatFixture();
  const bytes = (value) => Buffer.byteLength(value, "utf8");
  const answerCounter = { n: 0 };
  await page.route("**/*", async (route) => {
    const req = route.request(), path = new URL(req.url()).pathname, k = path.slice(4);
    if (k.startsWith("/agent/sessions")) return chats.serve(route);
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const f = join(process.argv[2], basename(path));
      return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
    }
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k.endsWith("/annotations")) return route.fulfill({ json: { manual: { tags: [], categories: [], related: [] }, related: [], derived: null } });
    if (k === "/preview-blocks") return route.fulfill({ json: { html: ["<p>Fixture</p>"] } });
    if (k.endsWith("/permissions")) return route.fulfill({ json: { read: true, write: true, admin: true, parent_id: null, restricted: false, grants: [] } });
    if (k === "/notes" && req.method() === "GET") {
      noteListReads++;
      return route.fulfill({ json: notes.map((n) => ({ ...n })) });
    }
    if (k === "/agent/run") {
      const body = req.postDataJSON();
      const answer = "Template proposal answer " + ++answerCounter.n;
      const appended = chats.append(body, answer);
      let p = null;
      if (pendingSpec) {
        const spec = pendingSpec;
        pendingSpec = null;
        p = chats.addProposal(appended.session.id, appended.turn_id, { preview: spec });
        lastProposal = p;
      }
      const response = {
        ...appended,
        answer,
        mode: "llm_rag",
        action: "ask",
        replace_allowed: false,
        suggested_links: [],
        tasks: [],
        source_truncated: false,
        insertable_markdown: "Result",
        suggested_title: "",
        citations: [],
        steps: [
          { tool: "list_note_templates", label: "List templates", detail: "1", status: "done", kind: "list", duration_ms: 1 },
          { tool: "propose_note_template", label: "Proposal", detail: "1", status: "done", kind: "propose", duration_ms: 1 },
        ],
      };
      if (p) response.proposal = chats.publicRef(p);
      return route.fulfill({ json: response });
    }
    return route.fulfill({ json: data()[k] ?? [] });
  });
  const l = (s) => page.locator(s).first();
  const cardFor = (answer) => page.locator(".agent-msg-assistant").filter({ hasText: answer }).locator(".agent-proposal");
  const openAI = async () => {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await l("#note-title").waitFor();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page.locator(".nav-quick-item:visible").getByText(ko ? "AI 에이전트" : "AI agent", { exact: true }).click();
    await l(".agent-composer-model:visible").getByText(/One/).waitFor();
  };
  const TEMPLATE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const COL_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const templateBefore = {
    id: TEMPLATE_ID,
    rev: 2,
    name: "Standup",
    description: "Team sync",
    title_pattern: "{{date}} {{title}}",
    body: "## Agenda\r\n",
    icon: "i:pen",
    cover: "gradient-mist",
    properties: { status: "Open" },
    collection_ids: [COL_ID],
    collections: [{ id: COL_ID, name: "Roadmap", rev: 1, content_rev: 1 }],
    issues: [],
  };
  const templateAfter = { ...templateBefore, rev: 3, name: "Standup v3", body: "## Updated\r\n" };
  const basePreview = (kind) => ({
    kind,
    workspace: { id: "w", name: "Alpha" },
    target_id: TEMPLATE_ID,
    collection: null,
    from_path: null,
    to_path: null,
    expected_rev: 2,
    mode: null,
    before: null,
    after: null,
    warnings: [],
  });
  const sendProposal = async (prompt, spec) => {
    const before = await page.locator(".agent-proposal").count();
    pendingSpec = spec;
    await l(".agent-composer-input:visible").fill(prompt);
    await l(".agent-send-btn:visible").click();
    await page.waitForFunction((n) => document.querySelectorAll(".agent-proposal").length > n, before);
    lastAnswer = "Template proposal answer " + answerCounter.n;
    return lastProposal;
  };
  try {
    await openAI();
    // Create template preview: before none, after template snapshot, workspace visibility warning.
    const create = await sendProposal("create template", {
      ...basePreview("create_note_template"),
      target_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      before: null,
      after: { ...templateBefore, id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", rev: 1 },
      warnings: ["workspace_visibility"],
    });
    let card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    assert.ok((await card.locator(".agent-proposal-title").innerText()).includes(ko ? "템플릿 만들기" : "Create template"));
    assert.ok((await card.innerText()).includes(ko ? "이 템플릿은 본문과 링크를 포함해" : "readable by every member of this workspace"));
    assert.ok((await card.innerText()).includes(ko ? "속성 기본값" : "Property defaults"));
    assert.equal(chats.decisionBodies.length, 0);

    // Update template preview: before/after, body, properties, linked collections, unchanged warning.
    const update = await sendProposal("update template", {
      ...basePreview("update_note_template"),
      before: templateBefore,
      after: templateAfter,
      warnings: ["workspace_visibility", "existing_pages_unchanged"],
    });
    assert.equal(update.preview.kind, "update_note_template");
    card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    assert.ok((await card.locator(".agent-proposal-title").innerText()).includes(ko ? "템플릿 수정" : "Update template"));
    const pres = card.locator(".agent-proposal-pre");
    assert.equal(await pres.count(), 2);
    assert.equal(await pres.nth(0).textContent(), "## Agenda\r\n");
    assert.equal(await pres.nth(1).textContent(), "## Updated\r\n");
    const updateText = await card.innerText();
    assert.ok(updateText.includes("Standup"));
    assert.ok(updateText.includes("Standup v3"));
    assert.ok(updateText.includes(ko ? "이 템플릿으로 만든 기존 문서는 변경되지 않습니다" : "Existing pages created from this template stay unchanged"));
    assert.ok(updateText.includes("Roadmap"));
    assert.ok(updateText.includes("{{date}} {{title}}"));
    assert.equal(await card.locator("a, img, script, iframe").count(), 0);
    assert.equal(chats.decisionBodies.length, 0);

    // Delete template preview: destructive styling and permanent warning; reject leaves no side effects.
    await sendProposal("delete template", {
      ...basePreview("delete_note_template"),
      before: templateBefore,
      after: null,
      warnings: ["permanent_template_delete", "existing_pages_unchanged"],
    });
    card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    assert.ok((await card.locator(".agent-proposal-title").innerText()).includes(ko ? "템플릿 삭제" : "Delete template"));
    assert.equal(await card.getAttribute("class").then((v) => v.includes("is-destructive")), true);
    assert.ok((await card.innerText()).includes(ko ? "템플릿이 영구적으로 삭제됩니다" : "permanently deletes the template"));
    assert.ok((await card.innerText()).includes(ko ? "기존 문서는 변경되지 않습니다" : "Existing pages stay unchanged"));
    const deleteApprove = card.locator(".agent-proposal-approve");
    assert.equal((await deleteApprove.getAttribute("class")).includes("danger"), true);
    await card.locator(".agent-proposal-reject").click();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "취소됨" : "Rejected" }).waitFor();

    // Apply preview: template before, effective page after, parent path, inheritance warning, approve refreshes notes.
    const noteBody = "## Agenda\r\n";
    const apply = await sendProposal("apply template", {
      ...basePreview("create_page_from_template"),
      target_id: "new-note-1",
      before: templateBefore,
      template: templateBefore,
      collections: [{ id: COL_ID, name: "Roadmap", rev: 1, content_rev: 1 }],
      to_path: [{ id: "a", title: "Page a", rev: 1 }],
      after: {
        title: "2026-12-30 Weekly",
        icon: "i:pen",
        cover: "gradient-mist",
        rev: 1,
        parent_id: "a",
        body: noteBody,
        byte_count: bytes(noteBody),
        properties: { status: "Open" },
        collection_ids: [COL_ID],
        template_id: TEMPLATE_ID,
        template_rev: 2,
      },
      warnings: ["inherits_access"],
    });
    apply.onApprove = () => {
      notes.push({ id: "new-note-1", title: "2026-12-30 Weekly", body: noteBody, rev: 1, workspace_id: "w", indexed: 1 });
    };
    card = cardFor(lastAnswer);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-pre").first().waitFor();
    assert.ok((await card.locator(".agent-proposal-title").innerText()).includes(ko ? "템플릿으로 문서 만들기" : "Create page from template"));
    const applyText = await card.innerText();
    assert.ok(applyText.includes("Standup"));
    assert.ok(applyText.includes("2026-12-30 Weekly"));
    assert.ok(applyText.includes("Page a"));
    assert.ok(applyText.includes("Roadmap"));
    assert.ok(applyText.includes(ko ? "새 문서는 선택한 위치의 접근 권한을 상속합니다" : "The new page inherits access from its location"));
    assert.equal(await card.locator(".agent-proposal-pre").count(), 2);
    assert.equal(await card.locator(".agent-proposal-pre").nth(1).textContent(), noteBody);
    const readsBefore = noteListReads;
    await card.locator(".agent-proposal-approve").click();
    await card.locator(".agent-proposal-status").filter({ hasText: ko ? "실행 완료" : "Applied" }).waitFor();
    await page.waitForTimeout(300);
    assert.ok(noteListReads > readsBefore, "approved apply refreshes notes");
    assert.equal(chats.decisionBodies.filter((d) => d.proposal_id === apply.proposal_id).length, 1);
    const refreshed = await page.evaluate(() => document.body.innerText);
    assert.ok(refreshed.length > 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    console.log("PASS template proposal", width, ko ? "ko" : "en");
  } catch (e) {
    console.error("template proposal", width, ko, e.message, errors, consoleErrors, (await page.locator("body").innerText()).slice(-900));
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}


async function activityCheck(width, ko, theme) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript((value) => localStorage.setItem("wiki-theme", value), theme);
  page.setDefaultTimeout(9000);
  const errors = [];
  const consoleErrors = [];
  const nav = navigationFixture();
  const notes = ["a", "b"].map((id) => ({
    id,
    title: "Page " + id,
    body: "Fixture",
    rev: 1,
    workspace_id: "w",
  }));
  const data = {
    "/session": {
      csrf: "fixture",
      workspace_id: "w",
      role: "owner",
      user: { id: "admin", display_name: "User", is_admin: true },
    },
    "/workspaces": [{ id: "w", role: "owner", name: "Alpha" }],
    "/notes": notes,
    "/notes/a": notes[0],
    "/notes/b": notes[1],
    "/graph": { nodes: [], edges: [] },
    "/status": { jobs: [], indexed: 0, total: 0 },
    "/organization/settings": { enabled: false },
    "/setup/status": { enabled: false },
    "/collections": { collections: [], has_more: false, next_offset: null },
    "/agent/settings": {
      enabled: true,
      provider_id: "p1",
      config_id: "cfg",
      base_url: "https://fixture.invalid",
      model: "one",
      reasoning_effort: null,
      has_api_key: true,
      providers: [
        {
          provider_id: "p1",
          provider_rev: "r1",
          kind: "custom",
          name: "Fixture",
          base_url: "https://fixture.invalid",
          has_api_key: true,
        },
      ],
    },
    "/agent/models": {
      config_id: "cfg",
      groups: [
        {
          provider_id: "p1",
          provider_rev: "r1",
          name: "Fixture",
          items: [{ id: "one", label: "One", efforts: [], default_effort: null }],
          error: null,
        },
      ],
    },
  };
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  const chats = chatFixture();
  let gate = null;
  const longTarget =
    (ko ? "아주 긴 검색어 " : "a very long query ") +
    "가나다라마바사아자차카타파하".repeat(3) +
    ' <img src=x onerror="window.__xss=1"> [x](javascript:window.__xss=2)';
  const richSteps = [
    {
      tool: "reasoning",
      label: "raw label",
      status: "done",
      detail: "",
      kind: "reasoning",
      summary: ko ? "워크스페이스 근거를 확인했습니다." : "Checked workspace evidence.",
      duration_ms: 500,
    },
    {
      tool: "search_notes",
      label: "raw label",
      status: "done",
      detail: "3",
      kind: "search",
      target: longTarget,
      duration_ms: 120,
      partial: true,
    },
    {
      tool: "read_note",
      label: "raw label",
      status: "done",
      detail: "v1",
      kind: "read",
      target: "2026-12-28 (v1)",
      duration_ms: 40,
    },
    {
      tool: "list_notes",
      label: "raw label",
      status: "done",
      detail: "2",
      kind: "list",
      target: "2026",
      duration_ms: 0,
    },
    {
      tool: "get_graph_neighbors",
      label: "raw label",
      status: "error",
      detail: "unavailable",
      kind: "graph",
    },
    {
      tool: "llm_synthesis",
      label: "raw label",
      status: "done",
      detail: "done",
      kind: "synth",
      duration_ms: 1300,
    },
  ];
  const fallbackReasons = [
    "effort",
    "model",
    "request",
    "auth",
    "quota",
    "timeout",
    "network",
    "incomplete",
  ];
  const fallbackSteps = [
    {
      tool: "tools_fallback",
      label: "raw label",
      status: "done",
      detail: "fallback",
      kind: "fallback",
    },
    ...fallbackReasons.map((reason) => ({
      tool: "llm_fallback",
      label: "raw label",
      status: "error",
      detail: reason,
      kind: "fallback",
    })),
  ];
  const neutralSteps = [
    {
      tool: "reasoning",
      label: "raw label",
      status: "done",
      detail: "",
      kind: "reasoning",
    },
    {
      tool: "llm_synthesis",
      label: "raw label",
      status: "done",
      detail: "done",
      kind: "synth",
      duration_ms: 44,
    },
  ];
  const localSteps = [
    {
      tool: "get_page_tree",
      label: "raw label",
      status: "done",
      detail: "3",
      kind: "tree",
      duration_ms: 20,
    },
  ];
  const omitTimeSteps = [
    {
      tool: "search_notes",
      label: "raw label",
      status: "done",
      detail: "2",
      kind: "search",
    },
    {
      tool: "read_note",
      label: "raw label",
      status: "done",
      detail: "v1",
      kind: "read",
      duration_ms: 10,
    },
    {
      tool: "list_notes",
      label: "raw label",
      status: "running",
      detail: "in progress",
      kind: "list",
      duration_ms: 5,
    },
  ];
  const answers = {
    "trace-a": ko ? "Trace A 응답" : "Trace A answer",
    "trace-fallback": ko ? "Trace fallback 응답" : "Trace fallback answer",
    "trace-neutral": ko ? "Trace neutral 응답" : "Trace neutral answer",
    "trace-local": ko ? "Trace local 응답" : "Trace local answer",
    "trace-omit-time": ko ? "Trace omit 응답" : "Trace omit answer",
  };
  const citation = {
    id: "b",
    title: "Page b",
    revision: 1,
    anchor: "",
    snippet: "x",
    heading: "Page b",
  };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const k = path.slice(4);
    if (k.startsWith("/agent/sessions")) return chats.serve(route);
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const f = join(process.argv[2], basename(path));
      return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
    }
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k.endsWith("/annotations"))
      return route.fulfill({
        json: { manual: { tags: [], categories: [], related: [] }, related: [], derived: null },
      });
    if (k === "/preview-blocks")
      return route.fulfill({ json: { html: ["<p>Fixture</p>"] } });
    if (k.endsWith("/permissions"))
      return route.fulfill({
        json: { read: true, write: true, admin: true, parent_id: null, restricted: false, grants: [] },
      });
    if (k === "/agent/run") {
      if (gate) {
        const wait = gate;
        gate = null;
        await wait.promise;
      }
      const body = req.postDataJSON();
      const prompt = String(body.prompt || "");
      let answer = answers[prompt] || "Trace answer";
      let mode = "llm_rag";
      let steps = richSteps;
      let sourceTruncated = false;
      let citations = [];
      if (prompt === "trace-a") {
        sourceTruncated = true;
        citations = [citation];
      } else if (prompt === "trace-fallback") {
        steps = fallbackSteps;
      } else if (prompt === "trace-neutral") {
        steps = neutralSteps;
      } else if (prompt === "trace-local") {
        mode = "local_rag";
        steps = localSteps;
      } else if (prompt === "trace-omit-time") {
        steps = omitTimeSteps;
      }
      const response = {
        mode,
        source_truncated: sourceTruncated,
        replace_allowed: false,
        action: "ask",
        answer,
        insertable_markdown: "Result",
        suggested_title: "",
        citations,
        suggested_links: [],
        tasks: [],
        steps,
      };
      const appended = chats.append(body, answer, {
        mode,
        source_truncated: sourceTruncated,
        action: "ask",
        citations,
        steps,
      });
      return route.fulfill({ json: { ...response, ...appended } });
    }
    return route.fulfill({ json: data[k] ?? [] });
  });
  const l = (selector) => page.locator(selector).first();
  const answerCard = (prompt) =>
    page
      .locator(".agent-msg-assistant")
      .filter({ hasText: answers[prompt] })
      .last();
  const openAI = async () => {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await l("#note-title").waitFor();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await l(".agent-composer-model:visible").getByText(/One/).waitFor();
  };
  const sendPrompt = async (prompt, hold = false) => {
    if (prompt === "trace-neutral") await l(".agent-scope-select:visible").selectOption("chat");
    else if (prompt === "trace-local")
      await l(".agent-scope-select:visible").selectOption("workspace");
    let release;
    if (hold) {
      gate = {};
      gate.promise = new Promise((resolve) => {
        release = resolve;
      });
    }
    await l(".agent-composer-input:visible").fill(prompt);
    await l(".agent-send-btn:visible").click();
    if (hold) {
      const runningRow = l(".agent-running-row[role=status]");
      await runningRow.waitFor();
      assert.equal(
        (await runningRow.innerText()).trim(),
        ko ? "처리 중…" : "Working…",
        "neutral pending label",
      );
      assert.equal(await page.locator(".agent-steps-list li").count(), 0, "no invented live tools");
      assert.equal(await page.locator(".agent-warning").count(), 0, "no invented fallback warning");
      release();
    }
    await answerCard(prompt).waitFor();
    return answerCard(prompt);
  };
  const expectedLabels = ko
    ? ["추론", "문서 검색", "문서 읽기", "문서 목록 조회", "그래프 이웃 조회", "LLM 응답 생성"]
    : ["Reasoning", "Search notes", "Read note", "List notes", "Graph neighbors", "LLM response"];
  const expectedWarnings = ko
    ? [
        "제공자가 도구 호출을 지원하지 않아 단일 검색 폴백을 사용했습니다.",
        "선택한 추론 강도를 이 제공자가 지원하지 않습니다.",
        "선택한 모델을 사용할 수 없습니다.",
        "모델 요청이 거부되었습니다. 모델 설정을 확인한 뒤 다시 시도하세요.",
        "API 키와 모델 접근 권한을 확인하세요.",
        "제공자의 요청 한도 또는 잔액을 확인하세요.",
        "모델 응답 시간이 초과되었습니다.",
        "서버에 연결할 수 없습니다. 주소와 서버 실행 상태를 확인하세요.",
        "모델 응답이 중간에 끊겨 부분 응답을 사용하지 않았습니다.",
      ]
    : [
        "The provider does not support tool calling. A single-turn search fallback was used.",
        "The selected reasoning effort is not supported by this provider.",
        "The selected model is unavailable.",
        "The model request was rejected. Check the model settings and try again.",
        "Check the API key and model permissions.",
        "Check rate limits or provider credit.",
        "Model request timed out.",
        "Check the server URL and whether the model server is running.",
        "The model stopped early. The partial response was discarded.",
      ];
  const ensureLayout = async (layout) => {
    const panel = page.locator(`.agent-panel.agent-${layout}:visible`).first();
    if ((await panel.count()) === 0) {
      await l(".agent-panel:visible .chat-resize").click();
      await panel.waitFor();
    }
    return panel;
  };
  const verifyLayout = async (layout, first) => {
    const panel = await ensureLayout(layout);
    assert.ok(await panel.evaluate((el, name) => el.classList.contains("agent-" + name), layout));
    if (first) {
      const rich = answerCard("trace-a");
      const fallback = answerCard("trace-fallback");
      const neutral = answerCard("trace-neutral");
      const local = answerCard("trace-local");
      const omit = answerCard("trace-omit-time");
      for (const card of [rich, fallback, neutral, local, omit]) {
        const toggle = card.locator(".agent-steps-toggle");
        assert.equal(await toggle.getAttribute("aria-expanded"), "false", "collapsed default");
        const listId = await toggle.getAttribute("aria-controls");
        assert.ok(listId, "aria-controls present");
        const list = card.locator("ol.agent-steps-list");
        assert.equal(await list.getAttribute("id"), listId, "aria-controls target id");
        assert.equal(
          await page.evaluate(
            (id) => document.getElementById(id)?.tagName.toLowerCase(),
            listId,
          ),
          "ol",
          "ordered list target",
        );
        assert.equal(await list.evaluate((el) => el.hidden), true, "list hidden by default");
      }
      const richToggle = rich.locator(".agent-steps-toggle");
      const richList = rich.locator("ol.agent-steps-list");
      const chevron = rich.locator(".agent-steps-chevron .ic");
      assert.equal(await chevron.evaluate((el) => getComputedStyle(el).transform), "none");
      await richToggle.focus();
      await page.keyboard.press("Enter");
      assert.equal(await richToggle.getAttribute("aria-expanded"), "true");
      assert.equal(await richList.evaluate((el) => el.hidden), false);
      await page.waitForFunction(
        (id) => {
          const list = document.getElementById(id);
          const btn = list?.previousElementSibling;
          const svg = btn?.querySelector(".agent-steps-chevron .ic");
          return svg && getComputedStyle(svg).transform !== "none";
        },
        await richToggle.getAttribute("aria-controls"),
      );
      assert.equal(
        await fallback.locator("ol.agent-steps-list").evaluate((el) => el.hidden),
        true,
        "independent collapse",
      );
      await page.keyboard.press("Space");
      assert.equal(await richToggle.getAttribute("aria-expanded"), "false");
      assert.equal(await richList.evaluate((el) => el.hidden), true);
      await page.keyboard.press("Enter");
      assert.equal(await richToggle.getAttribute("aria-expanded"), "true");
      await fallback.locator(".agent-steps-toggle").click();
      assert.equal(
        await fallback.locator("ol.agent-steps-list").evaluate((el) => el.hidden),
        false,
      );
      assert.equal(await richList.evaluate((el) => el.hidden), false, "independent expansion");
      await richToggle.focus();
      await page.keyboard.press("Space");
      assert.equal(await richList.evaluate((el) => el.hidden), true);
      assert.equal(
        await fallback.locator("ol.agent-steps-list").evaluate((el) => el.hidden),
        false,
        "other message stays open",
      );
      await richToggle.click();
      assert.equal(await richList.evaluate((el) => el.hidden), false);
      // Rich card content and safety.
      const richHeader = rich.locator(".agent-steps-toggle");
      assert.equal(
        (await rich.locator(".agent-steps-summary").innerText()).trim(),
        ko ? "도구 실행 3건 완료 · 1건 실패" : "3 tools completed · 1 failed",
      );
      assert.equal(
        (await rich.locator(".agent-step-row").nth(4).locator(".agent-step-detail").innerText()).trim(),
        ko ? "사용할 수 없음" : "Unavailable",
      );
      assert.equal(
        (await rich.locator(".agent-step-row").nth(5).locator(".agent-step-detail").innerText()).trim(),
        ko ? "완료" : "Completed",
      );
      assert.equal(
        (await rich.locator(".agent-steps-time").innerText()).trim(),
        ko ? "도구 시간 160ms" : "Tool time 160ms",
      );
      assert.equal((await rich.locator(".agent-mode-tag").innerText()).trim(), "LLM + RAG");
      assert.deepEqual(await rich.locator(".agent-step-label").allInnerTexts(), expectedLabels);
      assert.equal(await rich.locator(".agent-step-row").count(), 6);
      assert.deepEqual(
        await rich.locator(".agent-step-row").evaluateAll((rows) => rows.map((r) => r.dataset.kind)),
        ["reasoning", "search", "read", "list", "graph", "synth"],
      );
      const rows = rich.locator(".agent-step-row");
      assert.equal(await rows.nth(0).locator(".agent-step-ok svg").count(), 1);
      assert.ok(
        (await rows.nth(0).locator(".agent-step-summary").innerText()).includes(
          ko ? "추론 요약" : "Reasoning summary",
        ),
      );
      assert.ok(
        (await rows.nth(0).locator(".agent-step-summary").innerText()).includes(
          ko ? "워크스페이스 근거를 확인했습니다." : "Checked workspace evidence.",
        ),
      );
      assert.equal(await rows.nth(1).locator(".agent-step-partial").innerText(), ko ? "부분" : "Partial");
      assert.equal(
        (await rows.nth(1).locator(".agent-step-time").innerText()).trim(),
        "120ms",
      );
      const searchTarget = rows.nth(1).locator(".agent-step-target");
      const searchTargetText = await searchTarget.innerText();
      assert.ok(searchTargetText.includes("<img src=x onerror="), "inert injected text");
      assert.ok(searchTargetText.includes("[x](javascript:"), "inert markdown text");
      assert.ok(searchTargetText.includes("가나다라마바사아자차카타파하"), "long target retained");
      assert.ok(
        searchTargetText.startsWith(ko ? "검색어: “" : "Query: “"),
        "localized query punctuation",
      );
      assert.equal(await page.evaluate(() => window.__xss), undefined, "no injected execution");
      assert.equal(await rich.locator(".agent-steps-list img, .agent-steps-list script, .agent-steps-list a").count(), 0);
      assert.equal(
        (await rows.nth(2).locator(".agent-step-target").innerText()).trim(),
        (ko ? "문서: “" : "Note: “") + "2026-12-28 (v1)”",
      );
      assert.equal((await rows.nth(2).locator(".agent-step-time").innerText()).trim(), "40ms");
      assert.equal((await rows.nth(3).locator(".agent-step-time").innerText()).trim(), "0ms");
      assert.equal(
        (await rows.nth(3).locator(".agent-step-target").innerText()).trim(),
        (ko ? "필터: “" : "Filter: “") + "2026”",
      );
      assert.equal(await rows.nth(4).locator(".agent-step-err svg").count(), 1);
      assert.equal(await rows.nth(4).locator(".agent-step-time").count(), 0);
      assert.equal(
        (await rows.nth(4).locator(".agent-step-detail").innerText()).trim(),
        ko ? "사용할 수 없음" : "Unavailable",
      );
      assert.equal(
        (await rows.nth(5).locator(".agent-step-detail").innerText()).trim(),
        ko ? "완료" : "Completed",
      );
      assert.equal(await rows.nth(5).locator(".agent-step-time").innerText(), "1.3s");
      for (const row of await rows.all()) {
        assert.equal(
          await row.locator(".agent-step-status-text").innerText(),
          (await row.getAttribute("data-status")) === "error"
            ? ko ? "실패" : "Failed"
            : ko ? "완료" : "Done",
        );
      }
      // Non-tool markers inside the list do not rotate.
      assert.equal(
        await rows.nth(1).locator(".agent-step-kind .ic").evaluate((el) => getComputedStyle(el).transform),
        "none",
      );
      assert.equal(
        await rows.nth(1).locator(".agent-step-ok .ic").evaluate((el) => getComputedStyle(el).transform),
        "none",
      );
      // Source warning and replace guard.
      const sourceWarning = rich.locator(".agent-source-warning");
      await sourceWarning.waitFor();
      assert.equal(
        (await sourceWarning.innerText()).trim(),
        ko
          ? "일부 내용만 사용했습니다. 본문 교체는 비활성화됩니다."
          : "Only part of the source was used. Page replacement is disabled.",
      );
      assert.ok(!(await rich.innerText()).includes("4,000"));
      assert.equal(
        await rich.getByRole("button", { name: ko ? "본문 교체" : "Replace page" }).count(),
        0,
      );
      // Fallback warnings stay visible while collapsed.
      assert.equal(
        (await fallback.locator(".agent-steps-summary").innerText()).trim(),
        ko ? "활동 · 제공자 오류 8건" : "Activity · 8 provider failures",
      );
      const fallbackWarnings = await fallback.locator(".agent-warning").allInnerTexts();
      assert.equal(fallbackWarnings.length, 9);
      for (const expected of expectedWarnings) {
        assert.ok(fallbackWarnings.includes(expected), "missing warning: " + expected);
      }
      // Neutral chat-only activity.
      assert.equal((await neutral.locator(".agent-steps-summary").innerText()).trim(), ko ? "활동" : "Activity");
      assert.equal((await neutral.locator(".agent-mode-tag").innerText()).trim(), "LLM");
      assert.equal(await neutral.locator(".agent-steps-time").count(), 0);
      await neutral.locator(".agent-steps-toggle").click();
      assert.equal(await neutral.locator(".agent-step-summary").count(), 0);
      assert.equal(await neutral.locator(".agent-step-row").count(), 2);
      await neutral.locator(".agent-steps-toggle").click();
      // Local badge, singular English count, and total time.
      assert.equal(
        (await local.locator(".agent-steps-summary").innerText()).trim(),
        ko ? "도구 실행 1건 완료" : "1 tool completed",
      );
      assert.equal(
        (await local.locator(".agent-mode-tag").innerText()).trim(),
        ko ? "로컬 RAG" : "Local RAG",
      );
      assert.equal(
        (await local.locator(".agent-steps-time").innerText()).trim(),
        ko ? "도구 시간 20ms" : "Tool time 20ms",
      );
      // Missing duration omits the total; running status is distinct from success.
      assert.equal(
        (await omit.locator(".agent-steps-summary").innerText()).trim(),
        ko ? "도구 실행 2건 완료" : "2 tools completed",
      );
      assert.equal(await omit.locator(".agent-steps-time").count(), 0);
      await omit.locator(".agent-steps-toggle").click();
      assert.equal(await omit.locator(".agent-step-running").count(), 1);
      assert.equal(await omit.locator(".agent-step-running .agent-step-status-text").innerText(), ko ? "실행 중" : "Running");
      assert.equal(await omit.locator(".agent-step-ok").count(), 2);
      await omit.locator(".agent-steps-toggle").click();
      await rich.locator(".agent-steps-toggle").click();
      await fallback.locator(".agent-steps-toggle").click();
    }
    // Bounds, wrapping, tap targets, no horizontal overflow in either layout.
    const geometry = await panel.evaluate((root) => {
      const boxes = [...root.querySelectorAll(".agent-steps-box")];
      const toggles = [...root.querySelectorAll(".agent-steps-toggle")];
      const rows = [...root.querySelectorAll(".agent-step-row")];
      return {
        docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        panelOverflow: root.scrollWidth > root.clientWidth + 1,
        boxes: boxes.map((el) => ({
          scroll: el.scrollWidth,
          client: el.clientWidth,
          right: el.getBoundingClientRect().right,
          panelRight: root.getBoundingClientRect().right,
        })),
        rows: rows.map((el) => ({
          scroll: el.scrollWidth,
          client: el.clientWidth,
          right: el.getBoundingClientRect().right,
          boxRight: el.closest(".agent-steps-box").getBoundingClientRect().right,
        })),
        minToggleHeight: Math.min(...toggles.map((el) => el.getBoundingClientRect().height)),
        viewportHeight: innerHeight,
      };
    });
    assert.equal(geometry.docOverflow, false, "document horizontal overflow");
    assert.equal(geometry.panelOverflow, false, "panel horizontal overflow");
    for (const box of geometry.boxes) {
      assert.ok(box.scroll <= box.client + 1, "steps box overflow");
      assert.ok(box.right <= box.panelRight + 1, "steps box exceeds panel");
    }
    for (const row of geometry.rows) {
      assert.ok(row.scroll <= row.client + 1, "step row overflow");
      assert.ok(row.right <= row.boxRight + 1, "step row exceeds box");
    }
    if (width === 390) assert.ok(geometry.minToggleHeight >= 44 - 0.5, "mobile tap target");
    if (layout === "side" && width === 1440) {
      const widthSide = await panel.evaluate((el) => el.getBoundingClientRect().width);
      assert.ok(widthSide < 500, "side panel stays narrow");
    }
  };
  try {
    await openAI();
    // Delayed first run shows the neutral pending state.
    await sendPrompt("trace-a", true);
    await sendPrompt("trace-fallback");
    await sendPrompt("trace-neutral");
    await sendPrompt("trace-local");
    await sendPrompt("trace-omit-time");
    await verifyLayout("full", true);
    await verifyLayout("side", false);
    // Reload preserves stored steps and resets expansion.
    await page.reload();
    await l("#note-title").waitFor();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    const reloaded = answerCard("trace-a");
    await reloaded.waitFor();
    assert.equal(
      await reloaded.locator(".agent-steps-toggle").getAttribute("aria-expanded"),
      "false",
    );
    assert.equal(
      (await reloaded.locator(".agent-steps-summary").innerText()).trim(),
      ko ? "도구 실행 3건 완료 · 1건 실패" : "3 tools completed · 1 failed",
    );
    await reloaded.locator(".agent-steps-toggle").click();
    assert.ok(
      (await reloaded.locator(".agent-step-target").first().innerText()).includes("<img src=x"),
    );
    // Citation click still navigates to the cited page.
    await reloaded.locator(".agent-cite-pill").click();
    await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Page b");
    assert.deepEqual(errors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "console errors");
    console.log("PASS activity", width, ko ? "ko" : "en", theme);
  } catch (e) {
    console.error(
      "FAIL activity",
      width,
      ko ? "ko" : "en",
      theme,
      e.stack.slice(0, 1600),
      errors,
      consoleErrors,
      (await page.locator("body").innerText()).slice(-900),
    );
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}


async function heldStreamCheck(width, ko, theme) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript((value) => localStorage.setItem("wiki-theme", value), theme);
  await page.addInitScript(() => {
    window.__copied = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__copied.push(String(text));
        },
      },
    });
  });
  const reduced = theme === "dark" && ko;
  if (reduced) await page.emulateMedia({ reducedMotion: "reduce" });
  page.setDefaultTimeout(9000);
  const errors = [];
  const consoleErrors = [];
  const evilRequests = [];
  const nav = navigationFixture();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("request", (req) => {
    if (new URL(req.url()).hostname === "evil.invalid") evilRequests.push(req.url());
  });
  const notes = ["a", "b"].map((id) => ({
    id,
    title: "Page " + id,
    body: "Fixture",
    rev: 1,
    workspace_id: "w",
  }));
  const data = {
    "/session": {
      csrf: "fixture",
      workspace_id: "w",
      role: "owner",
      user: { id: "admin", display_name: "User", is_admin: true },
    },
    "/workspaces": [{ id: "w", role: "owner", name: "Alpha" }],
    "/notes": notes,
    "/notes/a": notes[0],
    "/notes/b": notes[1],
    "/graph": { nodes: [], edges: [] },
    "/status": { jobs: [], indexed: 0, total: 0 },
    "/organization/settings": { enabled: false },
    "/setup/status": { enabled: false },
    "/agent/settings": {
      enabled: true,
      provider_id: "p1",
      config_id: "cfg",
      base_url: "https://fixture.invalid",
      model: "one",
      reasoning_effort: null,
      has_api_key: true,
      providers: [
        {
          provider_id: "p1",
          provider_rev: "r1",
          kind: "custom",
          name: "Fixture",
          base_url: "https://fixture.invalid",
          has_api_key: true,
        },
      ],
    },
    "/agent/models": {
      config_id: "cfg",
      groups: [
        {
          provider_id: "p1",
          provider_rev: "r1",
          name: "Fixture",
          items: [{ id: "one", label: "One", efforts: [], default_effort: null }],
          error: null,
        },
      ],
    },
  };
  const chats = chatFixture();
  const held = await heldAgentStream(page);
  await page.route("**/*", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const k = path.slice(4);
    if (k.startsWith("/agent/sessions")) return chats.serve(route);
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const f = join(process.argv[2], basename(path));
      return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
    }
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k.endsWith("/annotations"))
      return route.fulfill({
        json: { manual: { tags: [], categories: [], related: [] }, related: [], derived: null },
      });
    if (k === "/preview-blocks") return route.fulfill({ json: { html: ["<p>Fixture</p>"] } });
    if (k.endsWith("/permissions"))
      return route.fulfill({
        json: { read: true, write: true, admin: true, parent_id: null, restricted: false, grants: [] },
      });
    return route.fulfill({ json: data[k] ?? [] });
  });
  const l = (selector) => page.locator(selector).first();
  const rec = (value) => JSON.stringify(value) + "\n";
  const copy = {
    working: ko ? "처리 중…" : "Working…",
    choosing: ko ? "분석 및 도구 선택 중…" : "Analyzing and choosing tools…",
    generating: ko ? "응답 생성 중…" : "Generating response…",
    list: ko ? "문서 목록 조회" : "List notes",
    read: ko ? "문서 읽기" : "Read note",
    graph: ko ? "그래프 이웃 조회" : "Graph neighbors",
    reasoning: ko ? "추론" : "Reasoning",
    synth: ko ? "LLM 응답 생성" : "LLM response",
    running: ko ? "실행 중" : "Running",
    done: ko ? "완료" : "Done",
    failed: ko ? "실패" : "Failed",
    unavailable: ko ? "사용할 수 없음" : "Unavailable",
    partial: ko ? "부분" : "Partial",
    listRunning: ko ? "문서 목록 조회 중…" : "Running List notes…",
    readRunning: ko ? "문서 읽기 중…" : "Running Read note…",
    listTarget: ko ? "필터: “2번 본문”" : "Filter: “2번 본문”",
    readTarget: ko ? "문서: “2026-12-28 (v1)”" : "Note: “2026-12-28 (v1)”",
    summaryFinal: ko ? "도구 실행 2건 완료" : "2 tools completed",
    toolsTime: ko ? "도구 시간 160ms" : "Tool time 160ms",
    toolsTimeZero: ko ? "도구 시간 0ms" : "Tool time 0ms",
  };
  const openAI = async () => {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await l("#note-title").waitFor();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await l(".agent-composer-model:visible").getByText(/One/).waitFor();
  };
  const ensureLayout = async (layout) => {
    const panel = page.locator(`.agent-panel.agent-${layout}:visible`).first();
    if ((await panel.count()) === 0) {
      await l(".agent-panel:visible .chat-resize").click();
      await panel.waitFor();
    }
    return panel;
  };
  const assertLiveMarkdown = async (answerBody, layoutPanel) => {
    const card = page.locator(".agent-msg-assistant:not(.agent-live-turn)").first();
    assert.equal(await card.locator(".agent-answer-body h1").innerText(), ko ? "답변 제목" : "Answer title");
    assert.equal(await card.locator(".agent-answer-body h1").count(), 1);
    assert.ok((await card.locator(".agent-answer-body strong").first().innerText()).includes(ko ? "굵게" : "bold"));
    assert.ok((await card.locator(".agent-answer-body em").first().innerText()).includes(ko ? "기울임" : "italic"));
    const checkboxes = card.locator('.agent-answer-body input[type="checkbox"]');
    assert.equal(await checkboxes.count(), 5);
    assert.equal(await checkboxes.nth(0).isChecked(), false);
    assert.equal(await checkboxes.nth(1).isChecked(), true);
    assert.equal(await checkboxes.nth(2).isChecked(), false);
    assert.equal(await checkboxes.nth(3).isChecked(), true);
    assert.equal(await checkboxes.nth(4).isChecked(), true);
    for (let index = 0; index < 5; index += 1) {
      assert.equal(await checkboxes.nth(index).isDisabled(), true);
    }
    assert.equal(await card.locator(".agent-answer-body ol li").count(), 2);
    assert.equal((await card.locator(".agent-answer-body blockquote").innerText()).trim(), ko ? "인용문" : "Quote line");
    const code = card.locator(".agent-answer-body pre code");
    assert.ok((await code.first().innerText()).includes("<script>window.__heldXss=1</script>"));
    assert.ok((await code.first().innerText()).includes("    indented();"));
    const links = card.locator(".agent-answer-body a");
    assert.equal(await links.count(), 1);
    assert.equal(await links.first().getAttribute("href"), "https://example.com/docs");
    assert.equal(await links.first().getAttribute("target"), "_blank");
    assert.equal(await links.first().getAttribute("rel"), "noopener noreferrer");
    assert.equal(await card.locator(".agent-answer-body img, .agent-answer-body script, .agent-answer-body iframe").count(), 0);
    assert.equal(await page.evaluate(() => window.__heldXss), undefined);
    assert.equal(await card.locator(".agent-answer-body table").count(), 1);
    assert.equal(await card.locator(".agent-answer-body table th[scope=col]").count(), 20);
    assert.equal(await card.locator(".agent-answer-body table thead th").count(), 20);
    assert.equal(await card.locator(".agent-answer-body table tbody tr").count(), 1);
    const answerText = await card.locator(".agent-answer-body").innerText();
    assert.ok(answerText.includes("EXTRA-CANARY"), "malformed table row stays visible");
    assert.ok(answerText.includes("-|x"), "malformed separator stays plain text");
    assert.equal(await card.locator(".agent-proposal").count(), 0);
    assert.equal(await card.locator(".agent-steps-list .agent-answer-body").count(), 0);
    const geometry = await layoutPanel.evaluate((root) => {
      const tableWrap = root.querySelector(".agent-answer-table-wrap");
      const codeBlocks = [...root.querySelectorAll(".agent-answer-body pre:not(.agent-answer-raw)")];
      const longPre = codeBlocks[codeBlocks.length - 1];
      const answer = root.querySelector(".agent-answer-body");
      return {
        docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        panelOverflow: root.scrollWidth > root.clientWidth + 1,
        tableScrollable: Boolean(tableWrap && tableWrap.scrollWidth > tableWrap.clientWidth + 1),
        codeScrollable: Boolean(longPre && longPre.scrollWidth > longPre.clientWidth + 1),
        tableFits: Boolean(tableWrap && tableWrap.getBoundingClientRect().right <= root.getBoundingClientRect().right + 1),
        answerFits: Boolean(answer && answer.getBoundingClientRect().right <= root.getBoundingClientRect().right + 1),
      };
    });
    assert.equal(geometry.docOverflow, false, "document overflow");
    assert.equal(geometry.panelOverflow, false, "panel overflow");
    assert.equal(geometry.tableScrollable, true, "wide table scrolls locally");
    assert.equal(geometry.codeScrollable, true, "wide code scrolls locally");
    assert.equal(geometry.tableFits, true, "table wrapper stays inside panel");
    assert.equal(geometry.answerFits, true, "answer stays inside panel");
    void answerBody;
  };
  try {
    await openAI();
    await ensureLayout("full");
    // Turn 1: live progress, docking, final markdown, collapse, reload.
    const markdownAnswer =
      (ko ? "# 답변 제목" : "# Answer title") +
      "\n\n" +
      (ko ? "문단 " : "Paragraph ") +
      `**${ko ? "굵게" : "bold"}** *${ko ? "기울임" : "italic"}* \`code\` ` +
      `[${ko ? "안전 링크" : "Safe link"}](https://example.com/docs) ` +
      `[${ko ? "위험" : "Bad"}](javascript:alert(1)) ` +
      `![${ko ? "이미지" : "Image"}](https://evil.invalid/p.png)\n\n` +
      `- [ ] ${ko ? "미완료" : "Unchecked"}\n- [x] ${ko ? "완료" : "Checked"}\n- [ ]\n- [x]\n- [X]\n\n` +
      `1. ${ko ? "하나" : "One"}\n2. ${ko ? "둘" : "Two"}\n\n` +
      `> ${ko ? "인용문" : "Quote line"}\n\n` +
      '```ts\nconst value = "<script>window.__heldXss=1</script>";\n    indented();\n```\n\n' +
      "| " +
      Array.from({ length: 20 }, (_, i) => `헤더${i}`).join(" | ") +
      " |\n| " +
      Array.from({ length: 20 }, () => "---").join(" | ") +
      " |\n| " +
      Array.from({ length: 20 }, (_, i) => `긴값${i} 콘텐츠 내용`).join(" | ") +
      " |\n\n" +
      "| A | B |\n| --- | --- |\n| 1 | 2 | EXTRA-CANARY |\n\n" +
      `|a|b|\n${" ".repeat(256)}-|x\n\n` +
      "```text\nvery-long-code-line-" +
      "x".repeat(500) +
      "\n```\n\n" +
      "<script>window.__heldXss=2</script>\n\n" +
      (ko ? "Create page approve reject" : "Create page approve reject");
    const finalSteps = [
      {
        tool: "reasoning",
        label: "raw label",
        kind: "reasoning",
        status: "done",
        detail: "",
        summary: ko ? "최종 요약" : "Final summary",
        duration_ms: 500,
      },
      {
        tool: "search_notes",
        label: "raw label",
        kind: "search",
        status: "done",
        detail: "3",
        target: "2026",
        duration_ms: 120,
        partial: true,
      },
      {
        tool: "read_note",
        label: "raw label",
        kind: "read",
        status: "done",
        detail: "v1",
        target: "2026-12-28 (v1)",
        duration_ms: 40,
      },
      {
        tool: "llm_synthesis",
        label: "raw label",
        kind: "synth",
        status: "done",
        detail: "done",
        duration_ms: 1300,
      },
    ];
    await l(".agent-composer-input:visible").fill("2번 본문 내용 줘봐");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(1);
    const call1 = held.calls[0];
    assert.equal(call1.method, "POST");
    assert.equal(call1.accept, "application/x-ndjson");
    assert.equal(call1.headers["x-csrf"], "fixture");
    const body1 = JSON.parse(call1.body);
    assert.equal(body1.prompt, "2번 본문 내용 줘봐");
    const neutral = l(".agent-running-row[role=status]");
    await neutral.waitFor();
    assert.equal((await neutral.innerText()).trim(), copy.working);
    assert.equal(await page.locator(".agent-steps-box").count(), 0);
    assert.equal(await page.locator(".agent-steps-list li").count(), 0);

    await held.pushText(rec({ type: "status", stage: "choosing" }));
    const liveBox = l('.agent-steps-box[data-live="true"]');
    await liveBox.waitFor();
    assert.equal(await page.locator(".agent-running-row").count(), 0);
    assert.equal(await l(".agent-steps-toggle").getAttribute("aria-expanded"), "true");
    assert.equal((await l(".agent-steps-summary").innerText()).trim(), copy.choosing);
    assert.equal(await page.locator(".agent-steps-list li").count(), 0);
    assert.equal(await liveBox.locator('[role="status"][aria-live="polite"][aria-atomic="true"]').count(), 1);
    assert.equal(
      (await liveBox.locator('[role="status"][aria-live="polite"][aria-atomic="true"]').innerText()).trim(),
      copy.choosing,
    );
    const elapsedBefore = await liveBox.locator(".agent-steps-elapsed").innerText();
    await page.waitForTimeout(650);
    const elapsedAfter = await liveBox.locator(".agent-steps-elapsed").innerText();
    assert.notEqual(elapsedBefore, elapsedAfter, "live elapsed clock updates");
    assert.equal(
      (await liveBox.locator('[role="status"][aria-live="polite"][aria-atomic="true"]').innerText()).trim(),
      copy.choosing,
      "timer ticks stay out of announcements",
    );
    if (width === 390) {
      const liveHeight = await l(".agent-steps-toggle").evaluate((el) => el.getBoundingClientRect().height);
      assert.ok(liveHeight >= 44 - 0.5, "mobile live toggle tap target");
    }
    await held.pushText(
      rec({
        type: "step_start",
        id: 1,
        step: {
          tool: "list_notes",
          label: "문서 목록 조회",
          kind: "list",
          status: "running",
          detail: "",
        },
      }),
    );
    await l('[data-live-id="1"]').waitFor();
    const motion = await liveBox.evaluate((el) => {
      const box = getComputedStyle(el);
      const chevron = el.querySelector(".agent-steps-chevron .ic");
      const running = el.querySelector(".agent-step-status.agent-step-running .ic");
      return {
        hasRunning: Boolean(running),
        boxAnimation: box.animationName,
        chevronTransition: chevron ? getComputedStyle(chevron).transitionDuration : "0s",
        runningAnimation: running ? getComputedStyle(running).animationName : null,
      };
    });
    assert.equal(motion.hasRunning, true, "running icon element must exist after step_start");
    if (reduced) {
      assert.equal(motion.boxAnimation, "none");
      assert.equal(motion.chevronTransition, "0s");
      assert.equal(motion.runningAnimation, "none");
    } else {
      assert.equal(motion.runningAnimation, "agent-live-pulse", "running icon pulses when motion enabled");
    }
    assert.equal(await page.locator(".agent-step-row").count(), 1);
    assert.equal(
      (await l('[data-live-id="1"] .agent-step-label').innerText()).trim(),
      copy.list,
    );
    assert.equal(
      (await l('[data-live-id="1"] .agent-step-status-text').innerText()).trim(),
      copy.running,
    );
    assert.equal(await l('[data-live-id="1"] .agent-step-target').count(), 0);
    assert.ok((await l('[data-live-id="1"] .agent-step-running svg').count()) >= 1);
    assert.equal((await l(".agent-steps-summary").innerText()).trim(), copy.listRunning);

    const listEndText = rec({
      type: "step_end",
      id: 1,
      step: {
        tool: "list_notes",
        label: "문서 목록 조회",
        kind: "list",
        status: "done",
        detail: "2",
        duration_ms: 17,
        target: "2번 본문",
      },
    });
    const listEndBytes = Buffer.from(listEndText, "utf8");
    const koreanIndex = listEndBytes.indexOf(Buffer.from("본", "utf8"));
    assert.ok(koreanIndex > 0);
    await held.pushBytes(listEndBytes.subarray(0, koreanIndex + 1));
    await page.waitForTimeout(60);
    assert.equal(await l('[data-live-id="1"]').getAttribute("data-status"), "running");
    await held.pushBytes(listEndBytes.subarray(koreanIndex + 1));
    await page.waitForFunction(
      () => document.querySelector('[data-live-id="1"]')?.getAttribute("data-status") === "done",
    );
    assert.equal(await page.locator(".agent-step-row").count(), 1);
    assert.equal((await l('[data-live-id="1"] .agent-step-time').innerText()).trim(), "17ms");
    assert.ok((await l('[data-live-id="1"] .agent-step-ok svg').count()) >= 1);
    assert.equal(
      (await l('[data-live-id="1"] .agent-step-target').innerText()).trim(),
      copy.listTarget,
    );
    assert.equal((await l(".agent-steps-summary").innerText()).trim(), copy.choosing);

    const readStartText = rec({
      type: "step_start",
      id: 2,
      step: {
        tool: "read_note",
        label: "문서 읽기",
        kind: "read",
        status: "running",
        detail: "",
      },
    });
    const readStartBytes = Buffer.from(readStartText, "utf8");
    const hangulByte = readStartBytes.indexOf(Buffer.from("문", "utf8"));
    assert.ok(hangulByte > 0);
    await held.pushBytes(readStartBytes.subarray(0, hangulByte + 1));
    await page.waitForTimeout(50);
    assert.equal(await page.locator('[data-live-id="2"]').count(), 0);
    await held.pushBytes(readStartBytes.subarray(hangulByte + 1));
    await l('[data-live-id="2"]').waitFor();
    assert.equal((await l(".agent-steps-summary").innerText()).trim(), copy.readRunning);
    assert.equal(
      (await l('[data-live-id="2"] .agent-step-status-text').innerText()).trim(),
      copy.running,
    );
    assert.equal(await l('[data-live-id="2"] .agent-step-target').count(), 0, "running read has no title");
    assert.equal((await l(".agent-steps-box").innerText()).includes("2026-12-28 (v1)"), false);

    await held.pushText(
      rec({
        type: "step_end",
        id: 2,
        step: {
          tool: "read_note",
          label: "문서 읽기",
          kind: "read",
          status: "done",
          detail: "v1",
          duration_ms: 13,
          target: "2026-12-28 (v1)",
        },
      }),
    );
    await page.waitForFunction(
      () => document.querySelector('[data-live-id="2"]')?.getAttribute("data-status") === "done",
    );
    assert.equal(
      (await l('[data-live-id="2"] .agent-step-target').innerText()).trim(),
      copy.readTarget,
    );
    assert.equal((await l('[data-live-id="2"] .agent-step-time').innerText()).trim(), "13ms");

    await held.pushText(
      rec({
        type: "step_start",
        id: 3,
        step: {
          tool: "get_graph_neighbors",
          label: "그래프 이웃 조회",
          kind: "graph",
          status: "running",
          detail: "",
        },
      }),
    );
    await l('[data-live-id="3"]').waitFor();
    assert.equal((await l(".agent-steps-summary").innerText()).trim(), ko ? "그래프 이웃 조회 중…" : "Running Graph neighbors…");
    await held.pushText(
      rec({
        type: "step_end",
        id: 3,
        step: {
          tool: "get_graph_neighbors",
          label: "그래프 이웃 조회",
          kind: "graph",
          status: "error",
          detail: "unavailable",
          duration_ms: 5,
        },
      }),
    );
    await page.waitForFunction(
      () => document.querySelector('[data-live-id="3"]')?.getAttribute("data-status") === "error",
    );
    assert.equal(await page.locator(".agent-step-row").count(), 3);
    assert.equal((await l('[data-live-id="3"] .agent-step-status-text').innerText()).trim(), copy.failed);
    assert.equal((await l('[data-live-id="3"] .agent-step-detail').innerText()).trim(), copy.unavailable);
    assert.ok((await l('[data-live-id="3"] .agent-step-err svg').count()) >= 1);

    await held.pushText(rec({ type: "status", stage: "generating" }));
    await page.waitForFunction(
      (text) => document.querySelector(".agent-steps-summary")?.textContent?.trim() === text,
      copy.generating,
    );
    assert.equal(await page.locator(".agent-answer-body").count(), 0, "no premature answer");
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 0);

    // Docking during the live turn preserves rows, stage and one request.
    const beforeLayout = await l(".agent-panel:visible").evaluate((el) =>
      el.classList.contains("agent-full") ? "full" : "side",
    );
    await l(".agent-panel:visible .chat-resize").click();
    const afterLayout = beforeLayout === "full" ? "side" : "full";
    await page.locator(`.agent-panel.agent-${afterLayout}:visible`).first().waitFor();
    await page.locator(`.agent-panel.agent-${afterLayout}:visible .agent-steps-box[data-live="true"]`).waitFor();
    assert.equal(
      (await page.locator(`.agent-panel.agent-${afterLayout}:visible .agent-steps-summary`).innerText()).trim(),
      copy.generating,
    );
    assert.equal(
      await page.locator(`.agent-panel.agent-${afterLayout}:visible .agent-step-row`).count(),
      3,
    );
    assert.equal(held.calls.length, 1);
    await ensureLayout("full");

    const finalBase = {
      mode: "llm_rag",
      source_truncated: false,
      replace_allowed: true,
      action: "ask",
      answer: markdownAnswer,
      insertable_markdown: markdownAnswer,
      suggested_title: "",
      citations: [
        { id: "b", title: "Page b", heading: "Page b", anchor: "", snippet: "x", revision: 1 },
      ],
      suggested_links: [],
      tasks: [],
      steps: finalSteps,
    };
    const final1 = appendHeldResult(chats, body1, finalBase);
    await held.pushText(rec({ type: "done", result: final1 }));
    await page.locator(".agent-msg-assistant:not(.agent-live-turn)").first().waitFor();
    assert.equal(await page.locator(".agent-live-turn").count(), 0);
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 1);
    assert.equal(await page.locator(".agent-msg-user").count(), 1);
    const finalCard = page.locator(".agent-msg-assistant:not(.agent-live-turn)").first();
    const finalToggle = finalCard.locator(".agent-steps-toggle");
    assert.equal(await finalToggle.getAttribute("aria-expanded"), "false", "default collapse");
    assert.equal((await finalCard.locator(".agent-steps-summary").innerText()).trim(), copy.summaryFinal);
    assert.equal((await finalCard.locator(".agent-steps-time").innerText()).trim(), copy.toolsTime);
    assert.equal(await finalCard.locator(".agent-steps-list").evaluate((el) => el.hidden), true);
    assert.equal(await finalCard.locator(".agent-mode-tag").innerText(), "LLM + RAG");
    await finalCard.locator(".agent-steps-toggle").click();
    const finalRows = finalCard.locator(".agent-step-row");
    assert.equal(await finalRows.count(), 4);
    assert.deepEqual(
      await finalRows.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-kind"))),
      ["reasoning", "search", "read", "synth"],
    );
    assert.deepEqual(
      await finalCard.locator(".agent-step-label").allInnerTexts(),
      [copy.reasoning, ko ? "문서 검색" : "Search notes", copy.read, copy.synth],
    );
    assert.equal(await finalRows.nth(1).locator(".agent-step-partial").innerText(), copy.partial);
    assert.equal(await finalRows.nth(1).locator(".agent-step-time").innerText(), "120ms");
    assert.equal(await finalRows.nth(2).locator(".agent-step-time").innerText(), "40ms");
    assert.equal(await finalRows.nth(3).locator(".agent-step-time").innerText(), "1.3s");
    assert.equal(await finalCard.locator("[data-live-id]").count(), 0);
    assert.equal(await finalCard.locator(".agent-step-err").count(), 0);
    assert.equal(
      (await finalCard.locator(".agent-step-target").first().innerText()).trim(),
      ko ? "검색어: “2026”" : "Query: “2026”",
    );
    assert.equal(
      (await finalRows.nth(0).locator(".agent-step-summary").innerText()).includes(ko ? "최종 요약" : "Final summary"),
      true,
    );
    const fullPanel = await ensureLayout("full");
    await assertLiveMarkdown(finalCard.locator(".agent-answer-body"), fullPanel);
    const sidePanel = await ensureLayout("side");
    await assertLiveMarkdown(finalCard.locator(".agent-answer-body"), sidePanel);
    // Expanded disclosure state survives docking.
    assert.equal(await finalCard.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 1);
    assert.equal(await page.locator(".agent-live-turn").count(), 0);
    // Raw copy preserves Markdown rather than rendered DOM text.
    await finalCard.getByRole("button", { name: ko ? "응답 복사" : "Copy response" }).click();
    await page.waitForFunction(() => window.__copied.length >= 1);
    assert.equal(await page.evaluate(() => window.__copied.at(-1)), markdownAnswer);
    assert.equal(await finalCard.locator(".agent-source-warning").count(), 0);
    assert.equal(await finalCard.getByRole("button", { name: ko ? "본문 교체" : "Replace page" }).count(), 1);
    assert.equal(await finalCard.locator(".agent-cite-pill").count(), 1);

    // Turn 2: chat-only zero-step completion with neutral preflight and explicit live close.
    await ensureLayout("full");
    await l(".agent-scope-select:visible").selectOption("chat");
    await l(".agent-composer-input:visible").fill("chat only zero steps");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(2);
    const neutral2 = l(".agent-running-row[role=status]");
    await neutral2.waitFor();
    assert.equal((await neutral2.innerText()).trim(), copy.working);
    await held.pushText(rec({ type: "status", stage: "generating" }));
    const live2 = page.locator('.agent-steps-box[data-live="true"]').last();
    await live2.waitFor();
    assert.equal(await live2.locator(".agent-step-row").count(), 0);
    assert.equal((await live2.locator(".agent-steps-summary").innerText()).trim(), copy.generating);
    await live2.locator(".agent-steps-toggle").click();
    assert.equal(await live2.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "false");
    const body2 = JSON.parse(held.calls[1].body);
    const final2 = appendHeldResult(chats, body2, {
      mode: "llm_rag",
      source_truncated: false,
      replace_allowed: false,
      action: "ask",
      answer: "Chat only answer",
      insertable_markdown: "Chat only answer",
      suggested_title: "",
      citations: [],
      suggested_links: [],
      tasks: [],
      steps: [],
    });
    await held.pushText(rec({ type: "done", result: final2 }));
    await page.getByText("Chat only answer", { exact: true }).waitFor();
    assert.equal(await page.locator(".agent-live-turn").count(), 0);
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 2);
    const secondCard = page.locator(".agent-msg-assistant:not(.agent-live-turn)").nth(1);
    assert.equal(await secondCard.locator(".agent-steps-box").count(), 0, "zero-step completion has no disclosure");
    assert.equal(await secondCard.locator(".agent-mode-tag").count(), 0);
    assert.equal(await secondCard.locator(".agent-answer-body").innerText(), "Chat only answer");

    // Turn 3: explicit reopen retained, focus handoff, zero duration authoritative time.
    await l(".agent-scope-select:visible").selectOption("workspace");
    await l(".agent-composer-input:visible").fill("third turn");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(3);
    await held.pushText(rec({ type: "status", stage: "choosing" }));
    await held.pushText(
      rec({
        type: "step_start",
        id: 1,
        step: {
          tool: "list_notes",
          label: "문서 목록 조회",
          kind: "list",
          status: "running",
          detail: "",
        },
      }),
    );
    const live3 = page.locator('.agent-steps-box[data-live="true"]').last();
    await live3.waitFor();
    await live3.locator(".agent-steps-toggle").click();
    assert.equal(await live3.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "false");
    await live3.locator(".agent-steps-toggle").click();
    assert.equal(await live3.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "true");
    await held.pushText(
      rec({
        type: "step_end",
        id: 1,
        step: {
          tool: "list_notes",
          label: "문서 목록 조회",
          kind: "list",
          status: "done",
          detail: "1",
          duration_ms: 11,
        },
      }),
    );
    await page.waitForFunction(
      () => document.querySelector('[data-live-id="1"]')?.getAttribute("data-status") === "done",
    );
    const body3 = JSON.parse(held.calls[2].body);
    const final3 = appendHeldResult(chats, body3, {
      mode: "llm_rag",
      source_truncated: false,
      replace_allowed: false,
      action: "ask",
      answer: "Third answer",
      insertable_markdown: "Third answer",
      suggested_title: "",
      citations: [],
      suggested_links: [],
      tasks: [],
      steps: [
        {
          tool: "read_note",
          label: "raw",
          kind: "read",
          status: "done",
          detail: "v1",
          target: "2026-12-28 (v1)",
          duration_ms: 0,
        },
      ],
    });
    await held.pushText(rec({ type: "done", result: final3 }));
    await page.getByText("Third answer", { exact: true }).waitFor();
    const thirdCard = page.locator(".agent-msg-assistant:not(.agent-live-turn)").nth(2);
    assert.equal(await thirdCard.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "true");
    assert.equal(await thirdCard.locator(".agent-step-row").count(), 1);
    assert.equal(await thirdCard.locator(".agent-step-row .agent-step-label").innerText(), copy.read);
    assert.equal(await thirdCard.locator(".agent-step-time").innerText(), "0ms");
    assert.equal((await thirdCard.locator(".agent-steps-time").innerText()).trim(), copy.toolsTimeZero);
    await page.waitForFunction(
      () => document.activeElement?.classList?.contains("agent-steps-toggle"),
    );
    assert.equal(
      await page.evaluate(() => document.activeElement === [...document.querySelectorAll(".agent-steps-toggle")].at(-1)),
      true,
      "focus transfers to canonical disclosure",
    );
    assert.equal(held.calls.length, 3);

    // Turn 4: explicit close retained with final steps.
    await l(".agent-composer-input:visible").fill("fourth turn");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(4);
    await held.pushText(rec({ type: "status", stage: "searching" }));
    await held.pushText(
      rec({
        type: "step_start",
        id: 1,
        step: {
          tool: "search_notes",
          label: "문서 검색",
          kind: "search",
          status: "running",
          detail: "",
        },
      }),
    );
    const live4 = page.locator('.agent-steps-box[data-live="true"]').last();
    await live4.waitFor();
    await live4.locator(".agent-steps-toggle").click();
    assert.equal(await live4.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "false");
    await held.pushText(
      rec({
        type: "step_end",
        id: 1,
        step: {
          tool: "search_notes",
          label: "문서 검색",
          kind: "search",
          status: "done",
          detail: "1",
          duration_ms: 9,
        },
      }),
    );
    await page.waitForFunction(
      () => document.querySelector('[data-live-id="1"]')?.getAttribute("data-status") === "done",
    );
    const body4 = JSON.parse(held.calls[3].body);
    const final4 = appendHeldResult(chats, body4, {
      mode: "llm_rag",
      source_truncated: false,
      replace_allowed: false,
      action: "ask",
      answer: "Fourth answer",
      insertable_markdown: "Fourth answer",
      suggested_title: "",
      citations: [],
      suggested_links: [],
      tasks: [],
      steps: [
        {
          tool: "search_notes",
          label: "raw",
          kind: "search",
          status: "done",
          detail: "1",
          duration_ms: 0,
        },
      ],
    });
    await held.pushText(rec({ type: "done", result: final4 }));
    await page.getByText("Fourth answer", { exact: true }).waitFor();
    const fourthCard = page.locator(".agent-msg-assistant:not(.agent-live-turn)").nth(3);
    assert.equal(await fourthCard.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(await fourthCard.locator(".agent-steps-list").evaluate((el) => el.hidden), true);
    assert.equal(await fourthCard.locator(".agent-step-row").count(), 1);
    assert.equal(await fourthCard.locator(".agent-step-row .agent-step-label").innerText(), ko ? "문서 검색" : "Search notes");
    await page.waitForFunction(
      () => {
        const toggles = [...document.querySelectorAll(".agent-msg-assistant:not(.agent-live-turn) .agent-steps-toggle")];
        return document.activeElement === toggles.at(-1);
      },
    );
    assert.equal(held.calls.length, 4);
    assert.equal(await page.locator(".agent-msg-user").count(), 4);
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 4);

    // Reload restores persisted final traces and Markdown, with no live preview leak.
    await page.reload();
    await l("#note-title").waitFor();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await page.locator(".agent-msg-assistant:not(.agent-live-turn)").first().waitFor();
    assert.equal(await page.locator(".agent-live-turn").count(), 0);
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 4);
    const reloaded = page.locator(".agent-msg-assistant:not(.agent-live-turn)").first();
    // Open the reloaded first disclosure to verify persisted final-only trace.
    assert.equal(await reloaded.locator(".agent-steps-toggle").getAttribute("aria-expanded"), "false");
    await reloaded.locator(".agent-steps-toggle").click();
    assert.equal(await reloaded.locator(".agent-step-row").count(), 4);
    assert.equal(await reloaded.locator(".agent-step-err").count(), 0);
    assert.equal(await reloaded.locator("[data-live-id]").count(), 0);
    assert.equal(
      (await reloaded.locator(".agent-steps-summary").innerText()).trim(),
      copy.summaryFinal,
    );
    await assertLiveMarkdown(
      reloaded.locator(".agent-answer-body"),
      await ensureLayout("full"),
    );
    await reloaded.locator(".agent-cite-pill").click();
    await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Page b");
    assert.equal(await reloaded.locator(".agent-live-turn").count(), 0);
    assert.deepEqual(errors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "console errors");
    assert.deepEqual(evilRequests, [], "no external image requests");
    console.log("PASS held tools", width, ko ? "ko" : "en", theme);
  } catch (e) {
    console.error(
      "FAIL held tools",
      width,
      ko ? "ko" : "en",
      theme,
      e.stack.slice(0, 1800),
      errors,
      consoleErrors,
      (await page.locator("body").innerText()).slice(-1200),
    );
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}
