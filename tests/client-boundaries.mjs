import {collectionRequests} from '../frontend/application/collection-requests.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHttpClient, ApiError} from '../frontend/adapters/web/http-client.ts';
import {createWorkspaceService} from '../frontend/application/workspace-service.ts';
import {replaceSlice, canClearDirty, recordEdit, emptyHistory} from '../frontend/domain/document.ts';
import {editorReducer, initialEditorState} from '../frontend/domain/editor-state.ts';

test('HTTP adapter preserves CSRF, JSON, multipart and search metadata', async () => {
  const calls = [], semantic = [];
  let csrf = 'synthetic-csrf';
  const client = createHttpClient({getCsrf: () => csrf, onSemantic: value => semantic.push(value), fetch: async (url, options) => {
    calls.push({url, ...options});
    return new Response('{"ok":true}', {headers: {'X-Semantic-Available': 'false'}});
  }});
  const body = '\ufeff---\r\nlabel: synthetic\r\n---\r\nCafe\u0301\r\n';
  await client('/notes', {method: 'POST', body: {title: 'Synthetic', body}});
  assert.equal(calls[0].url, '/api/notes');
  assert.equal(calls[0].headers['X-CSRF'], csrf);
  assert.equal(JSON.parse(calls[0].body).body, body);
  csrf = 'rotated-synthetic-csrf';
  const upload = new FormData(); upload.append('file', new Blob([body]), 'Synthetic.md');
  await client('/import', {method: 'POST', body: upload});
  assert.equal(calls[1].body, upload);
  assert.equal(calls[1].headers['Content-Type'], undefined);
  assert.equal(calls[1].headers['X-CSRF'], csrf);
  await client('/search?q=synthetic'); assert.deepEqual(semantic, [false]);
  csrf = null;
  await client('/setup/owner', {method: 'POST', headers: {'X-CSRF': 'synthetic-setup-challenge'}, body: {}});
  assert.equal(calls.at(-1).headers['X-CSRF'], 'synthetic-setup-challenge');
});

test('401 clears session and 409 remains an actionable conflict', async () => {
  for (const status of [401, 409, 503]) {
    let cleared = 0;
    const client = createHttpClient({getCsrf: () => null, onUnauthorized: () => cleared++, fetch: async () => new Response('{"detail":"synthetic failure"}', {status})});
    await assert.rejects(client('/notes'), error => error instanceof ApiError && error.status === status && error.message === 'synthetic failure');
    assert.equal(cleared, status === 401 ? 1 : 0);
  }
});

test('application works through a replacement client without browser state', async () => {
  const calls = [], note = {id: 'synthetic-id', title: 'Synthetic', body: '# raw\r\n', rev: 4};
  const service = createWorkspaceService(async (path, options) => {
    calls.push([path, options]);
    if (options) return {id: note.id};
    return path === '/notes/' + note.id ? note : [];
  });
  assert.equal(await service.save(note, note.body), note);
  assert.deepEqual(calls[0], ['/notes/synthetic-id', {method: 'PUT', body: {title: note.title, body: note.body, rev: 4}}]);
  calls.length = 0;
  await service.save({title: 'New'}, '\ufeff# New\r\n');
  assert.equal(calls[0][0], '/notes'); assert.equal(calls[0][1].method, 'POST');
  assert.equal('rev' in calls[0][1].body, false);
  assert.deepEqual(Object.keys(await service.refresh()), ['notes', 'status', 'policy', 'jev']);
});

test('members without instance settings access can still load the workspace', async () => {
  const service = status => createWorkspaceService(async path => {
    if (path.endsWith('/settings')) throw new ApiError('denied', status);
    return [];
  });
  assert.deepEqual(await service(403).refresh(), {notes: [], status: [], policy: {enabled: false, rev: 1}, jev: null});
  await assert.rejects(service(503).refresh(), error => error.status === 503);
});

test('canonical document state preserves bytes and concurrent edit dirtiness', () => {
  const raw = '\ufeff# Cafe\u0301\r\n\r\nuntouched\r\n';
  assert.equal(replaceSlice(raw, 1, 2, '##'), '\ufeff## Cafe\u0301\r\n\r\nuntouched\r\n');
  let state = editorReducer(initialEditorState, {field: 'raw', value: raw});
  state = editorReducer(state, {field: 'raw', value: previous => previous + 'later'});
  assert.equal(state.raw, raw + 'later'); assert.equal(initialEditorState.raw, '');
  assert.equal(canClearDirty({raw: state.raw, note: {title: 'Synthetic'}}, {body: raw, title: 'Synthetic'}), false);
  const history = emptyHistory(); for (let i = 0; i < 120; i++) recordEdit(history, String(i));
  assert.equal(history.undo.length, 100); assert.equal(history.undo[0], '20'); assert.deepEqual(history.redo, []);
});
import "./editor-api-retry.mjs";
import "./agent-run-stream.mjs";
import "./agent-answer.mjs";
import "./design-tokens.mjs";

test('a slow database click cannot overwrite a later applied save reload', () => {
  const start = collectionRequests();
  const click = start('A', false);
  const reload = start('A', true);
  assert.equal(reload(), true);
  assert.equal(click(), false);
  const older = start('A', true);
  const newer = start('A', true);
  assert.equal(newer(), true);
  assert.equal(older(), false);
});

test('meeting adoption preview and commit send write guard headers and accept exact wire payloads', async () => {
  const previewPayload = {
    mode: 'append', workspace_id: 'ws', recording_id: 'rec-1', recording_revision: 2,
    target_note_id: 'note-1', expected_note_revision: 3, title: 'Synthetic',
    markdown: '\\[00:00:01\\] **Speaker 1** Hello', rendered_sha256: 'a'.repeat(64),
    audience_digest: 'b'.repeat(64), proposal_digest: 'c'.repeat(64), target_readers: 2,
    public_read: false, restricted: true, has_share_links: false, has_direct_shares: false,
    has_grants: true, collaborative: false,
  };
  const commitPayload = {
    ok: true, mode: 'append', workspace_id: 'ws', recording_id: 'rec-1',
    recording_revision: 3, note_id: 'note-1', revision: 4, title: 'Synthetic',
    rendered_sha256: previewPayload.rendered_sha256, proposal_digest: previewPayload.proposal_digest,
  };
  const calls = [];
  const client = createHttpClient({
    getCsrf: () => 'synthetic-csrf', getWorkspaceId: () => 'ws',
    fetch: async (url, options) => {
      calls.push({url, ...options});
      return new Response(JSON.stringify(calls.length === 1 ? previewPayload : commitPayload), {status: 200});
    },
  });
  const previewRequest = {mode: 'append', target_note_id: 'note-1', expected_note_revision: 3, expected_recording_revision: 2};
  assert.deepEqual(await client('/meetings/rec-1/adopt/preview', {method: 'POST', body: previewRequest}), previewPayload);
  const commitRequest = {...previewRequest, proposal_digest: 'c'.repeat(64), human_confirmed: true};
  assert.deepEqual(await client('/meetings/rec-1/adopt', {method: 'POST', body: commitRequest}), commitPayload);
  assert.equal(calls[0].url, '/api/meetings/rec-1/adopt/preview');
  assert.equal(calls[1].url, '/api/meetings/rec-1/adopt');
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['X-CSRF'], 'synthetic-csrf');
    assert.equal(call.headers['X-Workspace-Id'], 'ws');
    assert.equal(call.headers['Content-Type'], 'application/json');
  }
  assert.deepEqual(JSON.parse(calls[0].body), previewRequest);
  assert.deepEqual(JSON.parse(calls[1].body), commitRequest);
});

test('meeting adoption responses fail closed on unreadable or inexact 2xx payloads', async () => {
  const preview = {
    mode: 'append', workspace_id: 'ws', recording_id: 'rec-1', recording_revision: 2,
    target_note_id: 'note-1', expected_note_revision: 3, title: 'Synthetic', markdown: 'line',
    rendered_sha256: 'a'.repeat(64), audience_digest: 'b'.repeat(64), proposal_digest: 'c'.repeat(64),
    target_readers: 2, public_read: false, restricted: true, has_share_links: false,
    has_direct_shares: false, has_grants: true, collaborative: false,
  };
  const result = {
    ok: true, mode: 'append', workspace_id: 'ws', recording_id: 'rec-1', recording_revision: 3,
    note_id: 'note-1', revision: 4, title: 'Synthetic', rendered_sha256: 'a'.repeat(64),
    proposal_digest: 'c'.repeat(64),
  };
  const previews = [
    '{',
    JSON.stringify({...preview, markdown: ''}),
    JSON.stringify({...preview, proposal_digest: 'not-a-digest'}),
    JSON.stringify({...preview, restricted: 'true'}),
    JSON.stringify({...preview, mode: 'create'}),
    JSON.stringify({...preview, extra: true}),
  ];
  const results = [
    '{',
    JSON.stringify({...result, ok: false}),
    JSON.stringify({...result, recording_revision: 0}),
    JSON.stringify({...result, proposal_digest: 'Z'.repeat(64)}),
    JSON.stringify({...result, extra: true}),
  ];
  for (const body of previews) {
    const client = createHttpClient({getCsrf: () => null, fetch: async () => new Response(body, {status: 200})});
    await assert.rejects(
      client('/meetings/rec-1/adopt/preview', {method: 'POST', body: {}}),
      error => error instanceof ApiError && error.status === 502 && error.code === 'meeting_adoption_response_unreadable',
    );
  }
  for (const body of results) {
    const client = createHttpClient({getCsrf: () => null, fetch: async () => new Response(body, {status: 200})});
    await assert.rejects(
      client('/meetings/rec-1/adopt', {method: 'POST', body: {}}),
      error => error instanceof ApiError && error.status === 502 && error.code === 'meeting_adoption_response_unreadable',
    );
  }
});

test('meeting adoption rejects empty 204 and 205 receipts on both endpoints', async () => {
  for (const status of [204, 205]) {
    for (const path of ['/meetings/rec-1/adopt/preview', '/meetings/rec-1/adopt']) {
      const client = createHttpClient({
        getCsrf: () => 'csrf',
        fetch: async () => new Response(null, {status}),
      });
      await assert.rejects(
        client(path, {method: 'POST', body: {}}),
        error => error instanceof ApiError && error.status === 502 && error.code === 'meeting_adoption_response_unreadable',
      );
    }
  }
});

test('meeting adoption error statuses remain explicit and are not retried', async () => {
  for (const [status, detail] of [[403, 'adoption_access_denied'], [404, 'meetings_disabled'], [409, 'adoption_precondition_stale'], [410, 'meeting_draft_expired'], [500, 'meeting_commit_uncertain']]) {
    let calls = 0;
    const client = createHttpClient({
      getCsrf: () => 'csrf',
      fetch: async () => { calls++; return new Response(JSON.stringify({detail}), {status}); },
    });
    await assert.rejects(
      client('/meetings/rec-1/adopt', {method: 'POST', body: {}}),
      error => error instanceof ApiError && error.status === status && error.message === detail,
    );
    assert.equal(calls, 1);
  }
});

test('refreshing A cannot cancel navigation to B and old navigation cannot win', () => {
  const start = collectionRequests();
  const oldClick = start('A', false);
  const clickB = start('B', false);
  const refreshA = start('A', true);
  assert.equal(refreshA(), true);
  assert.equal(clickB(), true);
  assert.equal(oldClick(), false);
  const reloadB = start('B', true);
  const clickA = start('A', false);
  assert.equal(clickA(), true);
  assert.equal(reloadB(), false);
});

const SECTION_NOTE = "11111111-1111-4111-8111-111111111111";
const SECTION_TARGET = "22222222-2222-4222-8222-222222222222";
const SECTION_ANCHOR = "33333333-3333-4333-8333-333333333333";
const SECTION_ANCHOR_2 = "44444444-4444-4444-8444-444444444444";
const SECTION_LINK = "55555555-5555-4555-8555-555555555555";
const SECTION_LINK_2 = "66666666-6666-4666-8666-666666666666";
const SECTION_PARSER = "heading-anchors-v1";
const sectionHeading = {
  anchor_id: SECTION_ANCHOR,
  title: "Alpha <img src=x onerror=alert(1)>",
  level: 2,
  start: 3,
  end: 20,
  section_end: 42,
  parent_anchor_id: null,
  state: "live",
};
const sectionList = {
  note_id: SECTION_TARGET,
  rev: 2,
  parser_version: SECTION_PARSER,
  headings: [sectionHeading],
};
const sectionLive = { note_id: SECTION_TARGET, rev: 2, ...sectionHeading };
const sectionPending = {
  status: "pending",
  detail: "Heading reconciliation pending",
  note_id: SECTION_TARGET,
  rev: 2,
};
const sectionLink = {
  id: SECTION_LINK,
  source_note_id: SECTION_NOTE,
  target_note_id: SECTION_TARGET,
  target_anchor_id: SECTION_ANCHOR,
  label_mode: "live",
  caption: null,
  version: 1,
};
const sectionSummary = {
  note_id: SECTION_TARGET,
  rev: 2,
  parser_version: SECTION_PARSER,
  groups: [
    {
      anchor_id: SECTION_ANCHOR,
      state: "live",
      title: "Alpha",
      level: 2,
      start: 3,
      end: 20,
      section_end: 42,
      parent_anchor_id: null,
      retired_rev: null,
      source_count: 1,
    },
    {
      anchor_id: SECTION_ANCHOR_2,
      state: "ambiguous",
      title: null,
      level: null,
      start: null,
      end: null,
      section_end: null,
      parent_anchor_id: null,
      retired_rev: 1,
      source_count: 2,
    },
  ],
};
const sectionEntry = {
  link_id: SECTION_LINK,
  source_note_id: SECTION_NOTE,
  source_title: "Source <script>inert</script>",
  target_anchor_id: SECTION_ANCHOR,
  label_mode: "live",
  caption: null,
  link_version: 1,
};
const sectionPage = {
  note_id: SECTION_TARGET,
  rev: 2,
  parser_version: SECTION_PARSER,
  anchor: {
    anchor_id: SECTION_ANCHOR,
    state: "live",
    title: "Alpha",
    level: 2,
    start: 3,
    end: 20,
    section_end: 42,
    parent_anchor_id: null,
    retired_rev: null,
  },
  source_count: 2,
  entries: [sectionEntry],
  next_cursor: "cursor-one",
  has_more: true,
};
const sectionCreateRequest = {
  expected_source_rev: 4,
  target_note_id: SECTION_TARGET,
  target_anchor_id: SECTION_ANCHOR,
  expected_target_rev: 2,
  label_mode: "live",
};
const sectionPatchRequest = {
  expected_source_rev: 4,
  target_note_id: SECTION_TARGET,
  target_anchor_id: SECTION_ANCHOR_2,
  expected_target_rev: 2,
  label_mode: "static",
  caption: "Custom caption",
  expected_old_target_rev: 2,
  expected_link_version: 1,
};
const sectionDeleteRequest = {
  expected_source_rev: 4,
  expected_old_target_rev: 2,
  expected_link_version: 1,
};

test("section endpoints preserve exact wire payloads, CSRF headers and request bodies", async () => {
  const calls = [];
  const responses = new Map();
  const client = createHttpClient({
    getCsrf: () => "section-csrf",
    getWorkspaceId: () => "section-ws",
    onUnauthorized: () => assert.fail("410 is not unauthorized"),
    fetch: async (url, options) => {
      calls.push({ url, ...options });
      const key = `${options?.method || "GET"} ${url}`;
      const next = responses.get(key);
      assert.ok(next, `unexpected request ${key}`);
      return next;
    },
  });
  const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status });
  responses.set(`GET /api/notes/${SECTION_TARGET}/headings`, json(sectionList));
  responses.set(`GET /api/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`, json(sectionLive));
  responses.set(`GET /api/notes/${SECTION_TARGET}/section-backlinks`, json(sectionSummary));
  responses.set(
    `GET /api/notes/${SECTION_TARGET}/section-backlinks?anchor=${SECTION_ANCHOR}&limit=50`,
    json(sectionPage),
  );
  responses.set(`POST /api/notes/${SECTION_NOTE}/section-links`, json(sectionLink, 201));
  responses.set(
    `PATCH /api/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`,
    json({
      ...sectionLink,
      target_anchor_id: SECTION_ANCHOR_2,
      label_mode: "static",
      caption: "Custom caption",
      version: 2,
    }),
  );
  responses.set(
    `DELETE /api/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`,
    json({ id: SECTION_LINK, deleted: true }),
  );
  assert.deepEqual(await client(`/notes/${SECTION_TARGET}/headings`), sectionList);
  assert.deepEqual(
    await client(`/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`),
    sectionLive,
  );
  assert.deepEqual(await client(`/notes/${SECTION_TARGET}/section-backlinks`), sectionSummary);
  assert.deepEqual(
    await client(`/notes/${SECTION_TARGET}/section-backlinks?anchor=${SECTION_ANCHOR}&limit=50`),
    sectionPage,
  );
  assert.deepEqual(
    await client(`/notes/${SECTION_NOTE}/section-links`, {
      method: "POST",
      body: sectionCreateRequest,
    }),
    sectionLink,
  );
  assert.deepEqual(
    await client(`/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`, {
      method: "PATCH",
      body: sectionPatchRequest,
    }),
    {
      ...sectionLink,
      target_anchor_id: SECTION_ANCHOR_2,
      label_mode: "static",
      caption: "Custom caption",
      version: 2,
    },
  );
  assert.deepEqual(
    await client(`/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`, {
      method: "DELETE",
      body: sectionDeleteRequest,
    }),
    { id: SECTION_LINK, deleted: true },
  );
  for (const call of calls.filter((item) => (item.method || "GET") !== "GET")) {
    assert.equal(call.headers["X-CSRF"], "section-csrf");
    assert.equal(call.headers["X-Workspace-Id"], "section-ws");
    assert.equal(call.headers["Content-Type"], "application/json");
  }
  assert.deepEqual(
    JSON.parse(calls.find((item) => item.method === "POST").body),
    sectionCreateRequest,
  );
  assert.deepEqual(
    JSON.parse(calls.find((item) => item.method === "PATCH").body),
    sectionPatchRequest,
  );
  assert.deepEqual(
    JSON.parse(calls.find((item) => item.method === "DELETE").body),
    sectionDeleteRequest,
  );
});

test("section endpoints preserve 202 pending and 410 retired states strictly", async () => {
  const pending = () => new Response(JSON.stringify(sectionPending), { status: 202 });
  const retired = (state) =>
    new Response(
      JSON.stringify({
        note_id: SECTION_TARGET,
        anchor_id: SECTION_ANCHOR,
        state,
        retired_rev: 2,
      }),
      { status: 410 },
    );
  let respond = () => pending();
  const client = createHttpClient({
    getCsrf: () => null,
    fetch: async () => respond(),
  });
  assert.deepEqual(await client(`/notes/${SECTION_TARGET}/headings`), sectionPending);
  assert.deepEqual(
    await client(`/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`),
    sectionPending,
  );
  assert.deepEqual(await client(`/notes/${SECTION_TARGET}/section-backlinks`), sectionPending);
  for (const state of ["deleted", "ambiguous"]) {
    respond = () => retired(state);
    assert.deepEqual(await client(`/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`), {
      note_id: SECTION_TARGET,
      anchor_id: SECTION_ANCHOR,
      state,
      retired_rev: 2,
    });
  }
  respond = () =>
    new Response(JSON.stringify({ ...sectionPending, status: "ready" }), { status: 202 });
  await assert.rejects(
    client(`/notes/${SECTION_TARGET}/headings`),
    (error) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.code === "section_links_response_unreadable",
  );
  respond = () =>
    new Response(
      JSON.stringify({
        note_id: SECTION_TARGET,
        anchor_id: SECTION_ANCHOR,
        state: "live",
        retired_rev: null,
      }),
      { status: 410 },
    );
  await assert.rejects(
    client(`/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`),
    (error) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.code === "section_links_response_unreadable",
  );
  for (const mismatched of [
    {
      note_id: SECTION_NOTE,
      anchor_id: SECTION_ANCHOR,
      state: "deleted",
      retired_rev: 2,
    },
    {
      note_id: SECTION_TARGET,
      anchor_id: SECTION_ANCHOR_2,
      state: "ambiguous",
      retired_rev: 2,
    },
  ]) {
    respond = () => new Response(JSON.stringify(mismatched), { status: 410 });
    await assert.rejects(
      client(`/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`),
      (error) =>
        error instanceof ApiError &&
        error.status === 502 &&
        error.code === "section_links_response_unreadable",
    );
  }
});

test("section captions count Unicode code points and reject blank or overlong values", async () => {
  const emojiCaption = "😀".repeat(251);
  const staticLink = { ...sectionLink, label_mode: "static", caption: emojiCaption };
  const staticEntry = { ...sectionEntry, label_mode: "static", caption: emojiCaption };
  const staticPage = { ...sectionPage, entries: [staticEntry] };
  const clientFor = (payload) =>
    createHttpClient({
      getCsrf: () => "csrf",
      fetch: async () => new Response(JSON.stringify(payload), { status: 200 }),
    });
  const pagePath = `/notes/${SECTION_TARGET}/section-backlinks?anchor=${SECTION_ANCHOR}&limit=50`;
  assert.deepEqual(await clientFor(staticPage)(pagePath), staticPage);
  const linkClient = createHttpClient({
    getCsrf: () => "csrf",
    fetch: async () => new Response(JSON.stringify(staticLink), { status: 201 }),
  });
  assert.deepEqual(
    await linkClient(`/notes/${SECTION_NOTE}/section-links`, {
      method: "POST",
      body: { ...sectionCreateRequest, label_mode: "static", caption: emojiCaption },
    }),
    staticLink,
  );
  for (const caption of ["   ", "😀".repeat(501), "valid\u0000caption"]) {
    const invalidLink = { ...staticLink, caption };
    const invalidPage = {
      ...staticPage,
      entries: [{ ...staticEntry, caption }],
    };
    const rejectClient = createHttpClient({
      getCsrf: () => "csrf",
      fetch: async () => new Response(JSON.stringify(invalidPage), { status: 200 }),
    });
    await assert.rejects(
      rejectClient(pagePath),
      (error) =>
        error instanceof ApiError &&
        error.status === 502 &&
        error.code === "section_links_response_unreadable",
      `invalid caption page ${JSON.stringify(caption).slice(0, 20)}`,
    );
    const invalidLinkClient = createHttpClient({
      getCsrf: () => "csrf",
      fetch: async () => new Response(JSON.stringify(invalidLink), { status: 201 }),
    });
    await assert.rejects(
      invalidLinkClient(`/notes/${SECTION_NOTE}/section-links`, {
        method: "POST",
        body: { ...sectionCreateRequest, label_mode: "static", caption },
      }),
      (error) =>
        error instanceof ApiError &&
        error.status === 502 &&
        error.code === "section_links_response_unreadable",
    );
  }
});

test("section endpoints fail closed on empty, malformed and mismatched 2xx receipts", async () => {
  const cases = [
    ["GET", `/notes/${SECTION_TARGET}/headings`, 204, null],
    ["GET", `/notes/${SECTION_TARGET}/headings`, 205, null],
    ["GET", `/notes/${SECTION_TARGET}/headings`, 200, {}],
    ["GET", `/notes/${SECTION_TARGET}/headings`, 200, "{", true],
    ["GET", `/notes/${SECTION_TARGET}/headings`, 200, { ...sectionList, extra: true }],
    ["GET", `/notes/${SECTION_TARGET}/headings`, 200, { ...sectionList, note_id: SECTION_NOTE }],
    [
      "GET",
      `/notes/${SECTION_TARGET}/headings`,
      200,
      { ...sectionList, headings: [{ ...sectionHeading, start: 99, end: 10 }] },
    ],
    ["GET", `/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`, 204, null],
    [
      "GET",
      `/notes/${SECTION_TARGET}/headings/${SECTION_ANCHOR}`,
      200,
      { ...sectionLive, anchor_id: SECTION_ANCHOR_2 },
    ],
    ["GET", `/notes/${SECTION_TARGET}/section-backlinks`, 204, null],
    [
      "GET",
      `/notes/${SECTION_TARGET}/section-backlinks`,
      200,
      { ...sectionSummary, groups: [{ ...sectionSummary.groups[0], title: null }] },
    ],
    [
      "GET",
      `/notes/${SECTION_TARGET}/section-backlinks?anchor=${SECTION_ANCHOR}`,
      200,
      { ...sectionPage, has_more: true, next_cursor: null },
    ],
    [
      "GET",
      `/notes/${SECTION_TARGET}/section-backlinks?anchor=${SECTION_ANCHOR}`,
      200,
      { ...sectionPage, entries: [{ ...sectionEntry, label_mode: "static", caption: null }] },
    ],
    [
      "GET",
      `/notes/${SECTION_TARGET}/section-backlinks?anchor=${SECTION_ANCHOR}`,
      200,
      { ...sectionPage, entries: [{ ...sectionEntry, source_title: 7 }] },
    ],
    ["POST", `/notes/${SECTION_NOTE}/section-links`, 204, null, false, sectionCreateRequest],
    [
      "POST",
      `/notes/${SECTION_NOTE}/section-links`,
      200,
      { ...sectionLink, version: 2 },
      false,
      sectionCreateRequest,
    ],
    [
      "POST",
      `/notes/${SECTION_NOTE}/section-links`,
      201,
      { ...sectionLink, target_anchor_id: SECTION_ANCHOR_2 },
      false,
      sectionCreateRequest,
    ],
    [
      "PATCH",
      `/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`,
      204,
      null,
      false,
      sectionPatchRequest,
    ],
    [
      "PATCH",
      `/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`,
      200,
      {
        ...sectionLink,
        target_anchor_id: SECTION_ANCHOR_2,
        label_mode: "static",
        caption: "Custom caption",
        version: 9,
      },
      false,
      sectionPatchRequest,
    ],
    [
      "DELETE",
      `/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`,
      205,
      null,
      false,
      sectionDeleteRequest,
    ],
    [
      "DELETE",
      `/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`,
      200,
      { id: SECTION_LINK_2, deleted: true },
      false,
      sectionDeleteRequest,
    ],
    [
      "DELETE",
      `/notes/${SECTION_NOTE}/section-links/${SECTION_LINK}`,
      200,
      { id: SECTION_LINK, deleted: false },
      false,
      sectionDeleteRequest,
    ],
  ];
  for (const [method, path, status, payload, raw, body] of cases) {
    let calls = 0;
    const client = createHttpClient({
      getCsrf: () => "csrf",
      fetch: async () => {
        calls += 1;
        if (raw) return new Response(payload, { status });
        return new Response(payload === null ? null : JSON.stringify(payload), { status });
      },
    });
    await assert.rejects(
      client(path, { method, body }),
      (error) =>
        error instanceof ApiError &&
        error.status === 502 &&
        error.code === "section_links_response_unreadable",
      `${method} ${path} ${status}`,
    );
    assert.equal(calls, 1);
  }
});

test("section endpoint denials preserve 401/403/404/409/410 without retry", async () => {
  for (const status of [401, 403, 404, 409, 410]) {
    let calls = 0;
    let unauthorized = 0;
    const detail = status === 404 ? "Not found" : "Section conflict";
    const client = createHttpClient({
      getCsrf: () => "csrf",
      onUnauthorized: () => unauthorized++,
      fetch: async () => {
        calls += 1;
        return new Response(JSON.stringify({ detail }), { status });
      },
    });
    await assert.rejects(
      client(`/notes/${SECTION_NOTE}/section-links`, {
        method: "POST",
        body: sectionCreateRequest,
      }),
      (error) => error instanceof ApiError && error.status === status && error.message === detail,
    );
    assert.equal(calls, 1);
    assert.equal(unauthorized, status === 401 ? 1 : 0);
  }
});

test("UTF-8 section offsets convert to JavaScript offsets without normalization", async () => {
  const { isCanonicalSectionUuid } = await import("../frontend/contracts/wiki.ts");
  const { utf8ByteOffsetToStringOffset } = await import("../frontend/domain/section-links.ts");
  assert.equal(isCanonicalSectionUuid(SECTION_ANCHOR), true);
  assert.equal(isCanonicalSectionUuid("not-a-uuid"), false);
  const raw = "\uFEFF# 제목 😀\r\n\r\n## 다음\n";
  const encoder = new TextEncoder();
  const boundaries = [];
  for (let index = 0; index <= raw.length; ) {
    boundaries.push(index);
    if (index === raw.length) break;
    const codePoint = raw.codePointAt(index) ?? 0;
    index += codePoint > 0xffff ? 2 : 1;
  }
  for (const charOffset of boundaries) {
    const byteOffset = encoder.encode(raw.slice(0, charOffset)).length;
    assert.equal(utf8ByteOffsetToStringOffset(raw, byteOffset), charOffset);
  }
  assert.equal(utf8ByteOffsetToStringOffset("\uFEFFCafe\u0301", 6), 4);
});
