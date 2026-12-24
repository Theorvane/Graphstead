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
