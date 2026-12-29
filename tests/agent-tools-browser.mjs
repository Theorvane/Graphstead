import {chatFixture} from "./chat-fixture.mjs";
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
    "/databases": [],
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
    database: null,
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
    const dbBefore = { name: "Tasks", description: "Desc", icon: "i:table", default_view: "table", properties: [{ id: "title", name: "Title", type: "text" }] };
    const dbAfter = { ...dbBefore, properties: [{ id: "title", name: "Title", type: "text" }, prop] };
    const p7 = await sendProposal("proposal property", {
      kind: "add_database_property", workspace: { id: "w", name: "Alpha" }, target_id: "db1",
      database: { id: "db1", name: "Tasks" }, from_path: null, to_path: null, expected_rev: null, mode: null,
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
      kind: "delete_database_row", workspace: { id: "w", name: "Alpha" }, target_id: "row1",
      database: { id: "db1", name: "Tasks" }, from_path: null, to_path: null, expected_rev: null, mode: null,
      before: rowBefore, after: null, warnings: ["permanent_row_delete", "linked_page_unchanged"],
    });
    const answer8 = "Proposal answer 9";
    card = cardFor(answer8);
    await card.locator(".agent-proposal-toggle").click();
    await card.locator(".agent-proposal-warning.is-destructive").waitFor();
    assert.equal(await card.evaluate((el) => el.classList.contains("is-destructive")), true);
    const deleteText = await card.innerText();
    assert.ok(deleteText.includes(ko ? "이 행은 영구 삭제됩니다. 연결된 문서는 유지됩니다." : "This row will be permanently deleted."));
    assert.ok(deleteText.includes(ko ? "연결된 문서는 변경되지 않습니다." : "The linked page will not change."));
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
      workspace: { id: "w", name: "Alpha" }, database: { id: "db1", name: "Tasks" },
      from_path: null, to_path: null, expected_rev: null, mode: null,
    };
    for (const [prompt, preview] of [
      ["proposal big create", {
        kind: "create_database_row", ...bigBase, target_id: "row-big-create",
        before: null, after: bigRow("Big create", 3), warnings: [],
      }],
      ["proposal big update", {
        kind: "update_database_row", ...bigBase, target_id: "row-big-update",
        before: bigRow("Big update", 4), after: bigRow("Big update next", 4), warnings: [],
      }],
      ["proposal big delete", {
        kind: "delete_database_row", ...bigBase, target_id: "row-big-delete",
        before: bigRow("Big delete", 5), after: null,
        warnings: ["permanent_row_delete", "linked_page_unchanged"],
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
