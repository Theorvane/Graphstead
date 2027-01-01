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
