import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectSource} from '../scripts/check-boundaries.mjs';
test('boundary guard rejects privileged imports, globals and browser-coupled core', () => {
  for (const text of ['import fs from "node:fs";', 'import db from "../../app/infra/storage.js";', 'process.env.SECRET;', 'require("fs");', 'import("electron");']) {
    assert.throws(() => inspectSource('fixture.jsx', text));
  }
  assert.throws(() => inspectSource('domain/fixture.js', 'fetch("/notes")', true));
  assert.doesNotThrow(() => inspectSource('presentation/fixture.jsx', 'import React from "react"; document.title="Synthetic";'));
});
test('only reviewed browser editor modules are admitted, never core or sibling packages', () => {
  assert.doesNotThrow(() => inspectSource('presentation/code.ts', 'import {EditorView} from "@codemirror/view";'));
  assert.doesNotThrow(() => inspectSource('presentation/code.ts', 'import {HighlightStyle} from "@codemirror/language"; import {tags} from "@lezer/highlight";'));
  assert.doesNotThrow(() => inspectSource('presentation/menu.ts', 'import {shift} from "@floating-ui/dom";'));
  assert.throws(() => inspectSource('domain/code.ts', 'import {EditorView} from "@codemirror/view";', true));
  assert.throws(() => inspectSource('domain/code.ts', 'import {tags} from "@lezer/highlight";', true));
  assert.throws(() => inspectSource('domain/menu.ts', 'import {shift} from "@floating-ui/dom";', true));
  assert.throws(() => inspectSource('presentation/code.ts', 'import server from "@codemirror/server";'));
  assert.throws(() => inspectSource('presentation/code.ts', 'import internal from "@codemirror/view/internal";'));
});
test('Yjs is admitted only as the exact bare dependency in web adapters', () => {
  assert.doesNotThrow(() => inspectSource('frontend/adapters/web/collaboration-source.ts', 'import * as Y from "yjs";'));
  for (const path of ['frontend/domain/source.ts', 'frontend/application/source.ts', 'frontend/contracts/source.ts']) {
    assert.throws(() => inspectSource(path, 'import * as Y from "yjs";', true));
  }
  for (const path of ['frontend/presentation/source.ts', 'frontend/workspace.tsx', 'frontend/adapters/desktop/source.ts']) {
    assert.throws(() => inspectSource(path, 'import * as Y from "yjs";'));
  }
  for (const target of ['yjs/dist/yjs.mjs', 'yjs/server', 'y-prosemirror', 'lib0', 'isomorphic.js']) {
    assert.throws(() => inspectSource('frontend/adapters/web/collaboration-source.ts', `import value from "${target}";`));
  }
});
