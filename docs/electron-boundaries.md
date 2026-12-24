# Web-first architecture and future desktop reuse

Graphstead remains React 19/Radix/Milkdown, bundled by esbuild. The web entry is
`frontend/workspace.tsx`; static hosting is `app/static/index.html` from FastAPI
`app.main:app`; `app.worker` processes durable jobs. No Next.js migration, Electron
dependency, desktop packaging or desktop build is included.

The composition root supplies `createHttpClient` to `App`. React presentation and
DOM lifecycle effects live in `frontend/presentation/`; editor state, source-slice
rules and history live in `frontend/domain/`; save/refresh use cases live in
`frontend/application/`. `frontend/contracts/wiki.ts` defines wire and service
types. All active UI, hooks, shared state/use cases and transport source is strict
TypeScript/TSX. The canonical lossless engine is `frontend/domain/markdown.ts`;
the classic `/static/source-map.js` entry is generated from that same source for
compatibility. Only the existing static icon asset remains hand-written app JS;
Node `.mjs` harness scripts/tests are outside the renderer. The web adapter preserves
`/api` paths, CSRF/secure-cookie sessions,
multipart upload, HTTP statuses and semantic-availability headers. A replacement
client can drive the same use cases; pure state and use cases need no browser.
Browser UI still needs a DOM, including the editor, theme, clipboard and download
link. Reuse does not imply that every browser action already has a desktop adapter.

On the server, FastAPI and MCP are inbound adapters. Note commands use an injected
writer/reader port. Title rules and bounded sanitized preview are domain modules.
PostgreSQL, Neo4j, S3 and embedding connections live in `app/infra/storage.py`.
The transactional `app/store.py` facade and existing retrieval, organization and
indexer modules remain server-only and keep current schema/data behavior. This is
an incremental boundary, not an alternate storage implementation.

## Future Electron trust model

The **server remains canonical** for Markdown, revision conflict decisions,
authentication, manual/derived metadata and durable indexing. Desktop storage is
a disposable cache. An offline edit must retain its base revision and reconcile
through the existing optimistic write contract; never silently overwrite, make a
second canonical database or reconstruct missing Markdown. A cache design and
offline conflict UI require separate implementation and tests.

The **main process** would own OS access, credential-vault integration, a bounded
cache and authenticated server requests. It must enforce trusted sender frame and
origin, operation allowlist, schema/size/revision validation and authorization on
each request. Renderer-supplied URLs, paths and channel names are never authority.
Never expose arbitrary shell, filesystem, SQL, raw network or `ipcRenderer` APIs.

The **preload** would expose a frozen, narrow `contextBridge` client with named
operations (session, list/read/save/delete, preview, search, graph/backlinks,
settings, bounded import/export). Validate request and response schemas on both
sides. Map only validated operations to fixed IPC channels, preserve cancellation
and structured errors such as 401/409/503, cap payload sizes, and remove listener
subscriptions on disposal. Secrets and bearer/session credentials stay outside
renderer state. The generic web path client is an internal application port;
never expose an unrestricted path/request dispatcher over IPC. A desktop adapter
must translate the finite supported route/verb combinations into named methods,
and reject unknown paths and verbs before IPC.

The **renderer** would run with sandbox and context isolation enabled and Node
integration disabled, under a strict CSP. Load only packaged/trusted content;
deny unexpected navigation/windows and validate external links before OS opening.
Markdown, HTML, imported files, MCP results and cached content remain untrusted.
Keep current sanitization and inert MDX/unsupported-source behavior. Renderer
dependencies cannot include Node, DB, filesystem, secrets or server modules.

Reuse path: add a separate desktop composition root, implement the typed client
using the validated preload bridge, route import/export/clipboard through explicit
UI ports, and reuse presentation/domain/application modules. Keep the web root and
HTTP adapter as the default. Add IPC allowlist, malformed payload, sender/origin,
credential non-exposure, cache reconciliation and renderer sandbox tests before
introducing Electron. No such bridge or security claim is shipped in this PR.

`scripts/check-boundaries.mjs` inspects first-party AST dependencies and globals,
enforces browser-free core modules, and resolves the actual renderer bundle with
esbuild's browser target. It rejects server inputs, Node built-ins and external
imports; negative tests prove the guard catches representative violations. This
is a dependency check, not a full dependency supply-chain or Electron security audit.
