import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AttachNotesResponse,
  Collection,
  CollectionAck,
  CollectionItem,
  CollectionQueryResponse,
  CollectionsPort,
  CreateItemRequest,
  UpdateItemRequest,
} from "../../contracts/collections";
import {
  resolveRowAckSnapshot,
  sameLinkedSnapshot,
  walkRowAckChain,
  type ItemAckEdge,
  type ItemAckToken,
  type ItemRevisionTuple,
} from "../../domain/item-revisions";
import { titleValidation } from "../../domain/property-values";
import { createItemQueues } from "../../application/collection-commands";
import { newSyncSender, publishWorkspaceSync } from "../../adapters/web/workspace-sync";
import { translateCollectionError } from "../properties/use-catalog-draft";

export interface ItemPreconditions {
  expectedCollectionRev: number;
  expectedRev: number;
  expectedNoteRev?: number;
  expectedPropertiesRev?: number;
  expectedContentRev?: number;
  expectedIcon?: string;
  expectedCover?: string;
}

export interface MutationResult {
  ok: boolean;
  status?: number;
  message?: string;
  code?: string;
  itemRev?: number;
  noteRev?: number;
  propertiesRev?: number;
  contentRev?: number;
  collectionRev?: number;
  sentTuple?: ItemRevisionTuple;
}

export type AcknowledgedCell = { rev: number; value: unknown };

function errorStatus(error: unknown): number {
  return error && typeof error === "object" && "status" in error
    ? Number((error as { status?: unknown }).status)
    : 0;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : String((error ?? "") as string);
}

export function useItemEdits({
  collectionsClient,
  workspaceId,
  clearEpoch,
  collection,
  canEdit,
  onCollectionUpdated,
  onCollectionRevisions,
  onReloadCollection,
  onRefreshNotes,
  onNotify,
  onInvalidateSummaries,
}: {
  collectionsClient: CollectionsPort;
  workspaceId: string;
  clearEpoch: number;
  collection: Collection;
  canEdit: boolean;
  onCollectionUpdated: (collection: Collection) => void;
  onCollectionRevisions: (rev: number, contentRev: number) => void;
  onReloadCollection: () => Promise<Collection | null>;
  onRefreshNotes: (origin: { workspaceId: string; clearEpoch: number }) => Promise<void>;
  onNotify: (message: string) => void;
  onInvalidateSummaries?: (message?: string) => void;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const collectionRef = useRef(collection);
  collectionRef.current = collection;
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const onInvalidateSummariesRef = useRef(onInvalidateSummaries);
  onInvalidateSummariesRef.current = onInvalidateSummaries;

  const latestRef = useRef<{
    rev: number;
    content_rev: number;
    items: Map<string, CollectionItem>;
  }>({
    rev: collection.rev,
    content_rev: collection.content_rev,
    items: new Map(),
  });
  latestRef.current.rev = collection.rev;
  latestRef.current.content_rev = Math.max(latestRef.current.content_rev, collection.content_rev);
  const appliedSnapshotRef = useRef<{ collectionRev: number; contentRev: number }>({
    collectionRev: collection.rev,
    contentRev: collection.content_rev,
  });

  const itemQueues = useRef(createItemQueues()).current;
  const ackChainRef = useRef<Map<string, Map<number, ItemAckEdge>>>(new Map());
  const ackTokensRef = useRef<Map<string, Map<number, ItemAckToken>>>(new Map());
  const listenersRef = useRef<Map<string, Set<(ack: ItemAckEdge) => void>>>(new Map());
  const editorQueueCountRef = useRef<Map<string, number>>(new Map());
  const pendingCellsRef = useRef<Set<string>>(new Set());
  const [pendingCells, setPendingCells] = useState<Set<string>>(() => new Set());
  const [acknowledgedCells, setAcknowledgedCells] = useState<Map<string, AcknowledgedCell>>(
    () => new Map(),
  );
  const [resetToken, setResetToken] = useState(0);
  const inflightRef = useRef<Set<Promise<unknown>>>(new Set());
  const senderRef = useRef(newSyncSender());
  const [saveState, setSaveState] = useState<{
    state: "idle" | "saving" | "saved" | "rejected";
    message?: string;
  }>({ state: "idle" });
  const [conflict, setConflict] = useState<{ message: string } | null>(null);
  const conflictRef = useRef<{ message: string } | null>(null);
  const ownContentRevRef = useRef(0);

  const subscribeItemAck = useCallback(
    (itemId: string, listener: (ack: ItemAckEdge) => void): (() => void) => {
      let set = listenersRef.current.get(itemId);
      if (!set) {
        set = new Set();
        listenersRef.current.set(itemId, set);
      }
      set.add(listener);
      return () => {
        const cur = listenersRef.current.get(itemId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) listenersRef.current.delete(itemId);
      };
    },
    [],
  );
  function notifyItemAck(itemId: string, ack: ItemAckEdge) {
    const set = listenersRef.current.get(itemId);
    if (!set) return;
    for (const listener of set) listener(ack);
  }
  function resolveItemAckSnapshot(itemId: string, start: ItemRevisionTuple): ItemRevisionTuple {
    return resolveRowAckSnapshot(
      start,
      ackChainRef.current.get(itemId),
      ackTokensRef.current.get(itemId),
    );
  }
  function pruneItemAckChain(itemId: string, displayedItems: CollectionItem[] | null) {
    if (itemQueues.has(itemId) || (editorQueueCountRef.current.get(itemId) ?? 0) > 0) return;
    const chain = ackChainRef.current.get(itemId);
    if (!chain) return;
    if (displayedItems) {
      const displayed = displayedItems.find((item) => item.id === itemId);
      if (!displayed) {
        ackChainRef.current.delete(itemId);
        return;
      }
      for (const from of Array.from(chain.keys())) {
        if (from < displayed.rev) chain.delete(from);
      }
      if (chain.size === 0) ackChainRef.current.delete(itemId);
    }
  }
  function updateEditorQueueCount(itemId: string, delta: 1 | -1) {
    const next = (editorQueueCountRef.current.get(itemId) ?? 0) + delta;
    if (next <= 0) {
      editorQueueCountRef.current.delete(itemId);
      pruneItemAckChain(itemId, null);
    } else {
      editorQueueCountRef.current.set(itemId, next);
    }
  }

  function mergeItemSnapshot(item: CollectionItem, authoritative = false) {
    const existing = latestRef.current.items.get(item.id);
    if (!existing) {
      latestRef.current.items.set(item.id, item);
      return;
    }
    if (item.rev > existing.rev) {
      latestRef.current.items.set(item.id, item);
      return;
    }
    if (item.rev < existing.rev) return;
    const incomingNote = item.note_rev ?? 0;
    const existingNote = existing.note_rev ?? 0;
    const incomingProps = item.properties_rev ?? 0;
    const existingProps = existing.properties_rev ?? 0;
    if (incomingNote > existingNote || incomingProps > existingProps) {
      latestRef.current.items.set(item.id, item);
      return;
    }
    if (authoritative && incomingNote >= existingNote && incomingProps >= existingProps) {
      latestRef.current.items.set(item.id, item);
    }
  }

  function applyQuerySnapshot(res: CollectionQueryResponse) {
    appliedSnapshotRef.current = {
      collectionRev: res.collection.rev,
      contentRev: res.collection.content_rev,
    };
    for (const item of res.items) {
      mergeItemSnapshot(item);
      pruneItemAckChain(item.id, null);
    }
  }

  function registerAck(item: CollectionItem, collectionRev: number, contentRev: number) {
    latestRef.current.rev = Math.max(latestRef.current.rev, collectionRev);
    latestRef.current.content_rev = Math.max(latestRef.current.content_rev, contentRev);
    ownContentRevRef.current = Math.max(ownContentRevRef.current, contentRev);
    mergeItemSnapshot(item, true);
  }

  function captureOriginPreconditions(
    itemId: string,
    displayedRev?: number,
    renderedItem?: CollectionItem | null,
  ): ItemPreconditions {
    const rendered = renderedItem ?? latestRef.current.items.get(itemId) ?? null;
    const latest = latestRef.current.items.get(itemId);
    const baseItem = rendered ?? (latest && latest.rev === displayedRev ? latest : null);
    // Bind collection/content revisions to the applied query snapshot and the
    // rendered row, never to newer detail counters while /query is stalled.
    const applied = appliedSnapshotRef.current;
    const resolved = resolveItemAckSnapshot(itemId, {
      rev: displayedRev ?? baseItem?.rev ?? latest?.rev ?? 1,
      noteRev: baseItem?.note_rev,
      propertiesRev: baseItem?.properties_rev,
      contentRev: applied.contentRev,
    });
    const source = latest && latest.rev === resolved.rev ? latest : baseItem;
    return {
      expectedCollectionRev: applied.collectionRev,
      expectedRev: resolved.rev,
      expectedNoteRev: resolved.noteRev ?? baseItem?.note_rev,
      expectedPropertiesRev: resolved.propertiesRev ?? baseItem?.properties_rev,
      expectedContentRev: resolved.contentRev ?? applied.contentRev,
      expectedIcon: source?.icon ?? baseItem?.icon ?? "",
      expectedCover: source?.cover ?? baseItem?.cover ?? "",
    };
  }

  function messageFor(error: unknown): string {
    return translateCollectionError(error, (key) => tRef.current(key as never));
  }

  async function runMutation(
    fn: () => Promise<CollectionAck | void>,
    kind: "item" | "schema" = "item",
  ): Promise<MutationResult> {
    setSaveState({ state: "saving", message: tRef.current("collections.savingState") });
    const operation = (async (): Promise<MutationResult> => {
      try {
        await fn();
      } catch (error) {
        const status = errorStatus(error);
        const code = errorCode(error);
        const message = messageFor(error);
        setSaveState({ state: "rejected", message });
        onInvalidateSummariesRef.current?.();
        if (status === 409 && code !== "collaboration_required" && code !== "restricted_source") {
          const next = { message };
          conflictRef.current = next;
          setConflict(next);
          void onReloadCollection().catch(() => {
            onInvalidateSummariesRef.current?.();
          });
        }
        return { ok: false, status, message, code };
      }
      let refreshError: unknown = null;
      try {
        const fresh = await onReloadCollection();
        if (fresh) {
          latestRef.current.rev = fresh.rev;
          latestRef.current.content_rev = fresh.content_rev;
          ownContentRevRef.current = Math.max(ownContentRevRef.current, fresh.content_rev);
        }
      } catch (error) {
        refreshError = error;
      }
      publishWorkspaceSync(
        { workspaceId, collectionId: collectionRef.current.id, kind },
        senderRef.current,
      );
      if (refreshError !== null) {
        const message = tRef.current("collections.refreshFailed", {
          message: messageFor(refreshError),
        });
        onInvalidateSummariesRef.current?.();
        setSaveState({ state: "rejected", message });
        return { ok: true, message };
      }
      setSaveState({ state: "saved", message: tRef.current("common.saved") });
      return { ok: true };
    })();
    inflightRef.current.add(operation);
    try {
      return await operation;
    } finally {
      inflightRef.current.delete(operation);
    }
  }

  function resolveItem(itemId: string): CollectionItem | null {
    return latestRef.current.items.get(itemId) ?? null;
  }

  function performItemPatch(
    itemId: string,
    patch: Partial<Pick<UpdateItemRequest, "title" | "icon" | "cover" | "values">>,
    move?: { beforeItemId: string | null },
    preconditions?: ItemPreconditions,
  ): Promise<MutationResult> {
    const originItem = resolveItem(itemId);
    const originRev = preconditions?.expectedRev ?? originItem?.rev;
    const originNoteRev = preconditions?.expectedNoteRev ?? originItem?.note_rev;
    const originPropsRev = preconditions?.expectedPropertiesRev ?? originItem?.properties_rev;
    const originContentRev =
      preconditions?.expectedContentRev ?? appliedSnapshotRef.current.contentRev;
    const originCollectionRev =
      preconditions?.expectedCollectionRev ?? appliedSnapshotRef.current.collectionRev;
    const linkedNoteId = originItem?.note_id ?? null;
    const touchesTitle = patch.title !== undefined;
    const touchesValues = patch.values !== undefined;
    const touchesMeta = touchesTitle || patch.icon !== undefined || patch.cover !== undefined;
    const refreshOrigin = { workspaceId, clearEpoch };
    const previous = itemQueues.get(itemId);
    const run = (async (): Promise<MutationResult> => {
      const prior = previous ? await previous.catch(() => null) : null;
      const canAdvance = prior === null || Boolean((prior as MutationResult)?.ok);
      const currentItem = resolveItem(itemId);
      if (!currentItem && originRev === undefined) {
        return {
          ok: false,
          status: 404,
          message: tRef.current("collections.errors.itemNotFound"),
        };
      }
      let startRev: number;
      let startNoteRev = originNoteRev;
      let startPropsRev = originPropsRev;
      let startContentRev = originContentRev;
      if (preconditions !== undefined) {
        startRev = preconditions.expectedRev;
        startNoteRev = preconditions.expectedNoteRev ?? originNoteRev;
        startPropsRev = preconditions.expectedPropertiesRev ?? originPropsRev;
        startContentRev = preconditions.expectedContentRev ?? originContentRev;
      } else if (prior !== null) {
        const priorResult = prior as MutationResult;
        if (priorResult?.ok && typeof priorResult.itemRev === "number" && originRev === undefined) {
          startRev = priorResult.itemRev;
          startNoteRev = priorResult.noteRev ?? originNoteRev;
          startPropsRev = priorResult.propertiesRev ?? originPropsRev;
          startContentRev = originContentRev;
        } else {
          startRev = originRev ?? currentItem?.rev ?? 0;
        }
      } else if (canAdvance) {
        startRev = currentItem?.rev ?? originRev ?? 0;
        startNoteRev = currentItem?.note_rev ?? originNoteRev;
        startPropsRev = currentItem?.properties_rev ?? originPropsRev;
      } else {
        startRev = originRev ?? currentItem?.rev ?? 0;
      }
      const resolved = resolveItemAckSnapshot(itemId, {
        rev: startRev,
        noteRev: startNoteRev,
        propertiesRev: startPropsRev,
        contentRev: startContentRev,
      });
      const expectedRev = resolved.rev;
      const expectedNoteRev = resolved.noteRev;
      const expectedPropsRev = resolved.propertiesRev;
      const expectedContentRev = resolved.contentRev;
      const body: UpdateItemRequest = {
        expected_collection_rev: originCollectionRev,
        expected_item_rev: expectedRev,
      };
      if (patch.title !== undefined) body.title = patch.title;
      if (patch.icon !== undefined) body.icon = patch.icon;
      if (patch.cover !== undefined) body.cover = patch.cover;
      if (patch.values !== undefined) body.values = patch.values;
      const needsContentRev =
        Boolean(move) ||
        (linkedNoteId !== null &&
          (touchesTitle || patch.icon !== undefined || patch.cover !== undefined));
      if (
        linkedNoteId !== null &&
        (touchesTitle || touchesValues || patch.icon !== undefined || patch.cover !== undefined)
      ) {
        if (typeof expectedNoteRev === "number") body.expected_note_rev = expectedNoteRev;
        else if (touchesTitle || patch.icon !== undefined || patch.cover !== undefined)
          body.expected_note_rev = 1;
        if (typeof expectedPropsRev === "number") body.expected_properties_rev = expectedPropsRev;
        else if (touchesValues) body.expected_properties_rev = 0;
      }
      if (needsContentRev) {
        body.expected_content_rev = expectedContentRev ?? originContentRev;
      }
      if (move) body.before_item_id = move.beforeItemId;
      if (patch.icon !== undefined)
        body.expected_icon = preconditions?.expectedIcon ?? originItem?.icon ?? "";
      if (patch.cover !== undefined)
        body.expected_cover = preconditions?.expectedCover ?? originItem?.cover ?? "";
      let ackItem: CollectionItem | null = null;
      let ackCollectionRev: number | undefined;
      let ackContentRev: number | undefined;
      const ackEdges: ItemAckEdge[] = [];
      const sentFrom: ItemRevisionTuple = {
        rev: expectedRev,
        noteRev: expectedNoteRev,
        propertiesRev: expectedPropsRev,
        contentRev: expectedContentRev,
      };
      const res = await runMutation(async () => {
        const ack = await collectionsClient.updateItem(collectionRef.current.id, itemId, body);
        ackItem = ack.item;
        ackCollectionRev = ack.collection_rev;
        ackContentRev = ack.content_rev;
        registerAck(ack.item, ack.collection_rev, ack.content_rev);
        onCollectionRevisions(ack.collection_rev, ack.content_rev);
        if (patch.values) {
          setAcknowledgedCells((prev) => {
            const next = new Map(prev);
            for (const propId of Object.keys(patch.values ?? {})) {
              next.set(`${itemId}:${propId}`, {
                rev: ack.item.rev,
                value: ack.item.values[propId],
              });
            }
            return next;
          });
        }
        if (typeof expectedRev === "number" && ack.item.rev > expectedRev) {
          let chain = ackChainRef.current.get(itemId);
          if (!chain) {
            chain = new Map();
            ackChainRef.current.set(itemId, chain);
          }
          const edge: ItemAckEdge = {
            from: sentFrom,
            to: {
              rev: ack.item.rev,
              noteRev: ack.item.note_rev,
              propertiesRev: ack.item.properties_rev,
              contentRev: ack.content_rev,
            },
          };
          chain.set(expectedRev, edge);
          ackEdges.push(edge);
          notifyItemAck(itemId, edge);
        }
        return ack;
      });
      const resolvedAck = ackItem as CollectionItem | null;
      if (res.ok && resolvedAck && typeof resolvedAck.rev === "number") {
        const item = resolvedAck;
        let tokenMap = ackTokensRef.current.get(itemId);
        if (!tokenMap) {
          tokenMap = new Map();
          ackTokensRef.current.set(itemId, tokenMap);
        }
        if (ackEdges.length > 0 && typeof ackContentRev === "number") {
          ackEdges[0].to.contentRev = ackContentRev;
        }
        tokenMap.set(item.rev, {
          from: sentFrom,
          to: {
            rev: item.rev,
            noteRev: item.note_rev,
            propertiesRev: item.properties_rev,
            contentRev: ackContentRev,
          },
        });
      }
      if (
        res.ok &&
        touchesMeta &&
        (linkedNoteId || currentItem?.note_id) &&
        workspaceId === workspaceId &&
        clearEpoch === clearEpoch
      ) {
        void onRefreshNotes(refreshOrigin).catch(() => {});
      }
      return {
        ...res,
        itemRev: resolvedAck?.rev ?? res.itemRev,
        noteRev: resolvedAck?.note_rev ?? res.noteRev,
        propertiesRev: resolvedAck?.properties_rev ?? res.propertiesRev,
        contentRev: ackContentRev ?? res.contentRev,
        collectionRev: ackCollectionRev ?? res.collectionRev,
        sentTuple: sentFrom,
      };
    })();
    itemQueues.set(itemId, run);
    void run.finally(() => {
      pruneItemAckChain(itemId, null);
    });
    return run;
  }

  async function updateCell(
    item: CollectionItem,
    fieldOrId: string | { id: string },
    value: unknown,
    preconditions?: ItemPreconditions,
  ): Promise<MutationResult> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    const propId = typeof fieldOrId === "string" ? fieldOrId : fieldOrId.id;
    const key = `${item.id}:${propId}`;
    if (pendingCellsRef.current.has(key)) return { ok: false };
    pendingCellsRef.current.add(key);
    setPendingCells(new Set(pendingCellsRef.current));
    try {
      return await performItemPatch(
        item.id,
        { values: { [propId]: value } },
        undefined,
        preconditions,
      );
    } finally {
      pendingCellsRef.current.delete(key);
      setPendingCells(new Set(pendingCellsRef.current));
    }
  }

  async function updateTitle(
    item: CollectionItem,
    title: string,
    preconditions?: ItemPreconditions,
  ): Promise<MutationResult> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    return performItemPatch(item.id, { title }, undefined, preconditions);
  }

  async function updateAppearance(
    item: CollectionItem,
    patch: { icon?: string; cover?: string },
    preconditions?: ItemPreconditions,
  ): Promise<MutationResult> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    const origin = preconditions ?? captureOriginPreconditions(item.id, item.rev, item);
    const bodyPatch: { icon?: string; cover?: string } = {};
    if (patch.icon !== undefined) bodyPatch.icon = patch.icon;
    if (patch.cover !== undefined) bodyPatch.cover = patch.cover;
    return performItemPatch(item.id, bodyPatch, undefined, origin);
  }

  async function createItem(
    values: Record<string, unknown> = {},
    title?: string,
    options: { createDocument?: boolean; icon?: string; cover?: string } = {},
  ): Promise<MutationResult & { item?: CollectionItem }> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    const rawTitle = title ?? tRef.current("collections.untitledItem");
    const check = titleValidation(rawTitle);
    if (!check.ok) {
      const message = tRef.current("collections.titleRequired");
      setSaveState({ state: "rejected", message });
      return { ok: false, status: 400, message };
    }
    let created: CollectionItem | null = null;
    let ackCollectionRev: number | undefined;
    let ackContentRev: number | undefined;
    const refreshOrigin = { workspaceId, clearEpoch };
    const body: CreateItemRequest = {
      expected_collection_rev: collectionRef.current.rev,
      title: check.title,
      values,
      create_document: options.createDocument ?? true,
    };
    if (options.icon !== undefined) body.icon = options.icon;
    if (options.cover !== undefined) body.cover = options.cover;
    const result = await runMutation(async () => {
      const ack = await collectionsClient.createItem(collectionRef.current.id, body);
      created = ack.item;
      ackCollectionRev = ack.collection_rev;
      ackContentRev = ack.content_rev;
      registerAck(ack.item, ack.collection_rev, ack.content_rev);
      onCollectionRevisions(ack.collection_rev, ack.content_rev);
      return ack;
    });
    const item = created as CollectionItem | null;
    if (result.ok && item) {
      if (item.note_id) {
        void onRefreshNotes(refreshOrigin).catch(() => {});
      }
      return { ...result, item, collectionRev: ackCollectionRev, contentRev: ackContentRev };
    }
    return result;
  }

  async function attachNotes(
    noteIds: string[],
  ): Promise<MutationResult & { response?: AttachNotesResponse }> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    const refreshOrigin = { workspaceId, clearEpoch };
    let response: AttachNotesResponse | null = null;
    const result = await runMutation(async () => {
      const res = await collectionsClient.attachNotes(collectionRef.current.id, {
        expected_collection_rev: collectionRef.current.rev,
        note_ids: noteIds,
      });
      response = res;
      latestRef.current.rev = Math.max(latestRef.current.rev, res.collection_rev);
      latestRef.current.content_rev = Math.max(latestRef.current.content_rev, res.content_rev);
      for (const item of res.attached) mergeItemSnapshot(item, true);
      onCollectionRevisions(res.collection_rev, res.content_rev);
      return {
        item: res.attached[0],
        collection_rev: res.collection_rev,
        content_rev: res.content_rev,
      };
    });
    const res = response as AttachNotesResponse | null;
    if (result.ok && res) {
      if (res.attached.length > 0) {
        onNotify(
          tRef.current(
            res.attached.length === 1
              ? "collections.linkDocumentsSuccessOne"
              : "collections.linkDocumentsSuccessMany",
            { count: res.attached.length },
          ),
        );
      } else {
        onNotify(tRef.current("collections.linkDocumentsAllAlready"));
      }
      void onRefreshNotes(refreshOrigin).catch(() => {});
    }
    return { ...result, response: res ?? undefined };
  }

  async function duplicateItem(
    item: CollectionItem,
    createDocument = true,
  ): Promise<MutationResult & { item?: CollectionItem }> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    const latest = resolveItem(item.id) ?? item;
    const refreshOrigin = { workspaceId, clearEpoch };
    let created: CollectionItem | null = null;
    const body: {
      expected_collection_rev: number;
      expected_item_rev: number;
      create_document: boolean;
      expected_note_rev?: number;
      expected_properties_rev?: number;
    } = {
      expected_collection_rev: collectionRef.current.rev,
      expected_item_rev: latest.rev,
      create_document: createDocument,
    };
    if (latest.note_id) {
      body.expected_note_rev = latest.note_rev ?? 1;
      body.expected_properties_rev = latest.properties_rev ?? 0;
    }
    const result = await runMutation(async () => {
      const ack = await collectionsClient.duplicateItem(collectionRef.current.id, item.id, body);
      created = ack.item;
      registerAck(ack.item, ack.collection_rev, ack.content_rev);
      onCollectionRevisions(ack.collection_rev, ack.content_rev);
      return ack;
    });
    const copy = created as CollectionItem | null;
    if (result.ok && copy?.note_id) {
      void onRefreshNotes(refreshOrigin).catch(() => {});
    }
    return { ...result, item: copy ?? undefined };
  }

  async function deleteItem(itemId: string): Promise<MutationResult> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    const item = resolveItem(itemId);
    if (!item) return { ok: false, status: 404 };
    const result = await runMutation(async () => {
      const res = await collectionsClient.deleteItem(collectionRef.current.id, itemId, {
        expected_collection_rev: collectionRef.current.rev,
        expected_item_rev: item.rev,
      });
      latestRef.current.items.delete(itemId);
      latestRef.current.rev = Math.max(latestRef.current.rev, res.collection_rev);
      latestRef.current.content_rev = Math.max(latestRef.current.content_rev, res.content_rev);
      onCollectionRevisions(res.collection_rev, res.content_rev);
    });
    return result;
  }

  async function moveItem(
    item: CollectionItem,
    beforeItemId: string | null,
  ): Promise<MutationResult> {
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    const origin = captureOriginPreconditions(item.id, item.rev, item);
    return performItemPatch(item.id, {}, { beforeItemId }, origin);
  }

  async function openDocument(item: CollectionItem): Promise<{
    ok: boolean;
    noteId?: string;
    item?: CollectionItem;
    message?: string;
  }> {
    if (item.note_id) return { ok: true, noteId: item.note_id, item };
    if (!canEditRef.current) {
      return { ok: false, message: tRef.current("collections.readOnlyNotice") };
    }
    try {
      const res = await collectionsClient.openDocument(collectionRef.current.id, item.id, {
        expected_collection_rev: collectionRef.current.rev,
        expected_item_rev: item.rev,
      });
      registerAck(res.item, res.collection_rev, res.content_rev);
      onCollectionRevisions(res.collection_rev, res.content_rev);
      await onReloadCollection().catch((error) => {
        onInvalidateSummariesRef.current?.(messageFor(error));
        return null;
      });
      void onRefreshNotes({ workspaceId, clearEpoch }).catch(() => {});
      publishWorkspaceSync(
        { workspaceId, collectionId: collectionRef.current.id, noteId: res.note_id, kind: "item" },
        senderRef.current,
      );
      return { ok: true, noteId: res.note_id, item: res.item };
    } catch (error) {
      const message = messageFor(error);
      setSaveState({ state: "rejected", message });
      onInvalidateSummariesRef.current?.();
      if (errorStatus(error) === 409) {
        setConflict({ message });
        void onReloadCollection().catch(() => {
          onInvalidateSummariesRef.current?.();
        });
      }
      return { ok: false, message };
    }
  }

  const api = useMemo(
    () => ({
      subscribeItemAck,
      updateEditorQueueCount,
      resolveItemAckSnapshot,
      walkItemAckChain: (itemId: string, baseRev: number) =>
        walkRowAckChain(ackChainRef.current.get(itemId), baseRev),
      captureOriginPreconditions,
      performItemPatch,
      updateCell,
      updateTitle,
      updateAppearance,
      createItem,
      attachNotes,
      duplicateItem,
      deleteItem,
      moveItem,
      openDocument,
      resolveItem,
      mergeItemSnapshot,
      registerAck,
      applyQuerySnapshot,
      pruneItemAckChain,
      addAcknowledgedCell: (itemId: string, propId: string, value: unknown, rev: number) =>
        setAcknowledgedCells((prev) => {
          const next = new Map(prev);
          next.set(`${itemId}:${propId}`, { rev, value });
          return next;
        }),
      clearAcknowledged: () => setAcknowledgedCells(new Map()),
      resetEditors: () => setResetToken((n) => n + 1),
      latestRef,
      senderRef,
      inflightRef,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return {
    ...api,
    pendingCells,
    acknowledgedCells,
    resetToken,
    saveState,
    conflict,
    conflictRef,
    setConflict,
    setSaveState,
    ownContentRevRef,
  };
}
