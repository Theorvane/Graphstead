// Browser-equivalent shared text operations, deliberately outside frontend deps.
import * as Y from 'yjs';
import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const doc = new Y.Doc({ gc: false });
for (const state of input.history || []) Y.applyUpdate(doc, Buffer.from(state, 'base64'));
// Reconstruct one synthetic replica before restoring its own stable client ID.
// Real concurrent replicas always receive different IDs.
if (input.client) doc.clientID = input.client;
const before = Y.encodeStateVector(doc);
for (const change of input.changes || []) {
  const text = doc.getText(change.root || 'body');
  if (change.kind === 'insert') text.insert(change.index, change.text);
  else if (change.kind === 'delete') text.delete(change.index, change.length);
  else if (change.kind === 'format') text.format(change.index, change.length, { bold: true });
  else throw new Error('Unknown synthetic operation');
}
if (input.map) doc.getMap('metadata').set('extra', 'synthetic');
process.stdout.write(JSON.stringify({
  update: Buffer.from(Y.encodeStateAsUpdate(doc, before)).toString('base64'),
  state: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'),
  vector: Buffer.from(Y.encodeStateVector(doc)).toString('base64'),
  body: doc.getText('body').toString(), title: doc.getText('title').toString(),
}));
