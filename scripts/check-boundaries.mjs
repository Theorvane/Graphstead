import assert from 'node:assert/strict';
import {readFileSync, readdirSync, realpathSync} from 'node:fs';
import {resolve, relative, dirname} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// An alternate local toolchain can be selected without moving source.
const require = createRequire(resolve(process.env.GRAPHSTEAD_FRONTEND_TOOLS || resolve(root, 'frontend'), 'package.json'));
const ts = require('typescript');
const {build} = require('esbuild');

export function inspectSource(name, text, core = false) {
  const ast = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function walk(node) {
    if (ts.isIdentifier(node)) {
      assert.ok(!['process', 'Buffer', 'require', '__dirname', '__filename'].includes(node.text), `${name}: privileged identifier ${node.text}`);
      if (core) assert.ok(!['window', 'document', 'fetch', 'localStorage', 'navigator', 'FormData'].includes(node.text), `${name}: browser dependency ${node.text}`);
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const target = node.moduleSpecifier.text;
      const sourceAdapter = /^frontend\/adapters\/web\/[^/]+\.[jt]sx?$/.test(name);
      if (core) assert.ok(target.startsWith('../contracts/') || target.startsWith('../domain/') || target.startsWith('./'), `${name}: core dependency ${target}`);
      // These browser modules are already used by Crepe; direct imports supply
      // its CSP nonce facet and accessible highlighting, never a server adapter.
      else assert.ok(target.startsWith('.') || (sourceAdapter && target === 'yjs') || /^(react(?:-dom)?(?:\/.*)?|@radix-ui\/.*|@milkdown\/.*|@codemirror\/(?:view|language)|@lezer\/highlight|@floating-ui\/dom|get-nonce|i18next|react-i18next)$/.test(target), `${name}: renderer dependency ${target}`);
      assert.ok(!/app\/|infra\/|secrets|node:|electron|dotenv/.test(target), `${name}: privileged dependency ${target}`);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) assert.fail(`${name}: dynamic imports need explicit review`);
    ts.forEachChild(node, walk);
  }
  walk(ast);
}

function files(directory) {
  return readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
    if (entry.name.startsWith('.') || ['node_modules', 'dist', 'editor.js'].includes(entry.name)) return [];
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? files(path) : /\.[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

export async function checkBoundaries() {
  const sources = [...files(resolve(root, 'frontend')), ...files(resolve(root, 'app/static'))];
  for (const path of sources) {
    const name = relative(root, path).replaceAll('\\', '/');
    inspectSource(name, readFileSync(path, 'utf8'), /^frontend\/(domain|application|contracts)\//.test(name));
  }
  const plugins = process.env.GRAPHSTEAD_FRONTEND_TOOLS ? [{name: 'ssd-toolchain', setup(builder) {
    builder.onResolve({filter: /^[^./]/}, async args => {
      if (args.pluginData?.ssd || args.path.startsWith('#') || !['import-statement', 'require-call', 'dynamic-import', 'require-resolve'].includes(args.kind)) return;
      return builder.resolve(args.path, {resolveDir: process.env.GRAPHSTEAD_FRONTEND_TOOLS, kind: args.kind, pluginData: {ssd: true}});
    });
  }}] : [];
  const bundle = await build({absWorkingDir: root, entryPoints: ['frontend/workspace.tsx'], plugins, bundle: true, platform: 'browser', format: 'esm', write: false, outdir: 'out', metafile: true, loader: {'.woff': 'file', '.woff2': 'file', '.ttf': 'file'}});
  const inputs = Object.keys(bundle.metafile.inputs);
  const toolchain = realpathSync(resolve(process.env.GRAPHSTEAD_FRONTEND_TOOLS || resolve(root, 'frontend'), 'node_modules'));
  assert.ok(inputs.every(path => path.startsWith('frontend/') || resolve(root, path).startsWith(toolchain + '/')), 'Renderer imported outside frontend/toolchain');
  // TypeScript may record erased type-only imports as external in input metadata.
  // Enforce runtime imports on the emitted bundle, alongside the source AST guard.
  for (const [name, output] of Object.entries(bundle.metafile.outputs)) for (const dependency of output.imports) assert.ok(!dependency.external, `External renderer dependency in ${name}: ${JSON.stringify(dependency)}`);
  const classic = await build({absWorkingDir: root, entryPoints: ['frontend/adapters/web/markdown-global.ts'], bundle: true, platform: 'browser', format: 'iife', write: false});
  const legacyWindow = {};
  runInNewContext(classic.outputFiles[0].text, {window: legacyWindow, TextDecoder});
  assert.deepEqual(Object.keys(legacyWindow.MD).sort(), ['applyLf','decode','eol','esc','inline','parse','plain','render']);
  const raw = '\ufeff# Cafe\u0301\r\n\r\nSynthetic  \r\n';
  assert.equal(legacyWindow.MD.applyLf(raw, raw.replace(/\r\n?/g, '\n')), raw);
  assert.equal(legacyWindow.MD.decode(new TextEncoder().encode(raw)), raw);
  console.log(JSON.stringify({renderer_boundary: 'passed', source_files: sources.length, bundled_inputs: inputs.length, node_or_server_imports: 0, classic_markdown_compatibility: 'passed'}));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await checkBoundaries();
