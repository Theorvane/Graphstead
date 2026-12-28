# C2 anchored source transactions for future block adapters

Tracking #25; #46 remains separately blocked. Base:
`80d2fecf58fd55434753106c523359b593a8bf5f` (approved dev with merged lifecycle).
This is a source-transaction primitive milestone, not a rich-editor binding or
application composition. Default-off and all identity/persistence/presence gates
remain unchanged.

## Audit and file ownership

PR48 row editing serializes an active Crepe slice, preserves LF changes with
`MD.applyLf`, and patches an absolute source range. Continuous editing does the
same for a rich segment, shifts later segments locally and rebuilds segments on
external raw changes. Neither provides a proved rich transaction-to-source
offset map. Whole-row movement permutes text while preserving source seams; it
is not a native identity-preserving CRDT move.

Do not attach an XML/ProseMirror Yjs document or replace stale whole Markdown.
C1's canonical roots remain plain `body` and `title` Y.Text. Rich editing needs
independently verified source mapping, structural dependencies and renderer
lifecycle/selection proof before either renderer is bound.

Owned matrix: existing `frontend/adapters/web/collaboration-source.ts`, new
`frontend/adapters/web/collaboration-block-transactions.ts`, dedicated
`tests/collaboration-client.mjs`, this document. No shared editor-internal
reservation is required: blocks.tsx, block-session.ts, continuous-blocks.tsx,
workspace/shell, backend, PR44/52/A2, themes/vendor, dependencies and shared
harnesses remain untouched. The merged lifecycle implementation is untouched.

## Proposed transaction contract

Patches are disjoint scalar-safe UTF-16 edits against one immutable source
projection. Validate the whole batch before mutation, then apply descending
offsets in one local-origin Yjs transaction and one local undo unit. Relative
anchors retain edited/read ranges across unrelated remote changes; expected
source verifies that touched ranges and declared read dependencies still match.
Any conflict rejects the entire plan without partial source/history mutation.
Structural/formatting operations must declare the source context they read.

This API will accept actual source edits, not infer rich intent from serialized
Markdown. A later renderer mapping adapter must produce those edits and prove its
read set. No app mount, queue composition, rich renderer control, new wire,
presence or identity grant is included. PR48 authenticated user/workspace fields
still do not independently establish the complete verified offline/lifecycle
contract. No adoption receipt or caller identity assertion is used.

## Acceptance and limits

Scaffold only; implementation/checks and independent exact-head review pending.
Tests will cover scalar/range validation, atomic undo/redo, relative rebasing,
concurrent replicas, conflict rejection, source-only constructs and original
BOM/frontmatter/CRLF/Unicode bytes. Full rich-step mapping, structural moves,
application identity/persistence, awareness and actual WSS remain incomplete.
No runtime/model/Docker build, provider/live calls, approval, merge, enablement
or deployment. Task-only generated test caches must be removed. #25/#46 stay open.
