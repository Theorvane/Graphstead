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
