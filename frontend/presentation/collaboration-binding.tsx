import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as MD from "../domain/markdown";
import type { SyncStatus } from "../contracts/collaboration";
import type { CollaborationSession } from "../adapters/web/collaboration-session";
import { scalarBoundary, sourceDelta, SourceSlice } from "../adapters/web/collaboration-source";

function sourceOffset(source: string, index: number): number {
  let raw = 0;
  let visible = 0;
  while (raw < source.length && visible < index) {
    if (source[raw] === "\r" && source[raw + 1] === "\n") raw++;
    raw++;
    visible++;
  }
  return raw;
}

/** Phase-scoped source editor. M2 rich text remains HTTP-only until its
 * transaction-to-source mapping and structural commands have dedicated proof.
 * Source-only syntax is always editable here without rich-text normalization.
 */
export function CollaborationSourceEditor({
  session,
  status,
}: {
  session: CollaborationSession;
  status: SyncStatus;
}) {
  const [value, setValue] = useState(session.replica.body.toString());
  const [conflict, setConflict] = useState(false);
  const conflictRef = useRef(false);
  const composing = useRef(false);
  const expected = useRef(value);
  const input = useRef<HTMLTextAreaElement>(null);
  const range = useRef<SourceSlice | null>(null);
  const selection = useRef<{
    anchor: ReturnType<typeof session.replica.anchor>;
    head: ReturnType<typeof session.replica.anchor>;
  } | null>(null);
  const restoreSelection = useRef<typeof selection.current>(null);
  useLayoutEffect(() => {
    const saved = restoreSelection.current;
    restoreSelection.current = null;
    if (!saved || !input.current || session.status.phase === "permission-lost") return;
    const anchor = session.replica.resolve(saved.anchor);
    const head = session.replica.resolve(saved.head);
    const source = session.replica.body.toString();
    if (anchor !== null && head !== null)
      input.current.setSelectionRange(
        source.slice(0, anchor).replace(/\r\n?/g, "\n").length,
        source.slice(0, head).replace(/\r\n?/g, "\n").length,
      );
  }, [value, session]);
  useEffect(() => {
    const replica = session.replica;
    const body = session.replica.body;
    const capture = (transaction: { origin: unknown }) => {
      const element = input.current;
      if (
        !element ||
        composing.current ||
        conflictRef.current ||
        transaction.origin !== replica.remoteOrigin
      )
        return;
      // Read actual DOM selection before remote integration. Native selectionchange
      // can arrive after a keyboard event and must not be our only source.
      const source = body.toString();
      const anchor = sourceOffset(source, element.selectionStart);
      const head = sourceOffset(source, element.selectionEnd);
      if (scalarBoundary(source, anchor) && scalarBoundary(source, head))
        selection.current = { anchor: replica.anchor(anchor), head: replica.anchor(head) };
    };
    const update = (_event?: unknown, transaction?: { origin: unknown }) => {
      const source = session.replica.body.toString();
      if (session.status.phase === "permission-lost") {
        expected.current = "";
        restoreSelection.current = null;
        setValue("");
        return;
      }
      if (conflictRef.current) return;
      if (composing.current) return;
      expected.current = source;
      range.current = new SourceSlice(session.replica, 0, source.length);
      setValue(source);
      const saved = selection.current;
      if (saved && input.current && transaction?.origin === session.replica.remoteOrigin) {
        restoreSelection.current = saved;
      }
    };
    update();
    replica.doc.on("beforeTransaction", capture);
    body.observe(update);
    return () => {
      replica.doc.off("beforeTransaction", capture);
      body.unobserve(update);
    };
  }, [session, session.replica]);
  useEffect(() => {
    const element = input.current;
    const history = (event: InputEvent) => {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
      // Native context-menu/OS undo must not replay a stale whole-text DOM value.
      event.preventDefault();
      if (composing.current || conflictRef.current || !session.status.writable) return;
      if (event.inputType === "historyUndo") session.replica.undo.undo();
      else session.replica.undo.redo();
    };
    element?.addEventListener("beforeinput", history);
    return () => element?.removeEventListener("beforeinput", history);
  }, [session]);
  function change(text: string) {
    const next = MD.applyLf(expected.current, text);
    setValue(next);
    if (!session.status.writable || conflict) return;
    const slice = range.current;
    let applied = false;
    try {
      applied = !!slice?.apply(expected.current, sourceDelta(expected.current, next));
    } catch {
      // Invalid scalar input is also an unapplied draft, never a synced edit.
    }
    if (!applied) {
      // Retain the composition draft for explicit recovery; never replace remote bytes.
      setConflict(true);
      conflictRef.current = true;
      session.requireRecovery();
      return;
    }
    expected.current = next;
    range.current = new SourceSlice(session.replica, 0, next.length);
  }
  return (
    <div lang="en">
      <textarea
        ref={input}
        aria-label="Collaborative Markdown source"
        lang=""
        value={value}
        readOnly={!status.writable || conflict}
        onSelect={(event) => {
          const element = event.currentTarget;
          // textarea uses LF positions even when canonical source retains CRLF.
          const source = session.replica.body.toString();
          const anchor = sourceOffset(source, element.selectionStart);
          const head = sourceOffset(source, element.selectionEnd);
          if (scalarBoundary(source, anchor) && scalarBoundary(source, head))
            selection.current = {
              anchor: session.replica.anchor(anchor),
              head: session.replica.anchor(head),
            };
        }}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={(event) => {
          composing.current = false;
          change(event.currentTarget.value);
        }}
        onChange={(event) => {
          if (composing.current) setValue(event.currentTarget.value);
          else change(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (composing.current || !session.status.writable || conflict) return;
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
            event.preventDefault();
            if (event.shiftKey) session.replica.undo.redo();
            else session.replica.undo.undo();
          }
        }}
      />
      {conflict ? (
        <p role="alert">
          Source changed during composition. Your draft is retained here; review it before
          reopening.
        </p>
      ) : null}
      <p>Source editing only. Rich blocks and presence are unavailable in this phase.</p>
    </div>
  );
}
