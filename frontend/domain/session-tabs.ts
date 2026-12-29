/** Pure session-only tab state. Labels are always resolved from live authorized maps. */

export const MAX_OPEN_TABS = 12;
export const MAX_PINNED_TABS = 11;
export const MAX_CLOSED_TABS = 20;

export interface SessionTab {
  id: string;
  pinned: boolean;
}

export interface SessionTabsState {
  open: SessionTab[];
  closed: string[];
}

export function emptySessionTabs(): SessionTabsState {
  return { open: [], closed: [] };
}

function orderPinnedFirst(tabs: SessionTab[]): SessionTab[] {
  const pinned = tabs.filter((t) => t.pinned);
  const regular = tabs.filter((t) => !t.pinned);
  return [...pinned, ...regular];
}

function pushClosed(closed: string[], id: string): string[] {
  return [id, ...closed.filter((x) => x !== id)].slice(0, MAX_CLOSED_TABS);
}

export function openSessionTab(state: SessionTabsState, id: string): SessionTabsState {
  const closed = state.closed.filter((x) => x !== id);
  if (state.open.some((t) => t.id === id)) {
    return { open: state.open, closed };
  }
  const nextOpen = [...state.open];
  while (nextOpen.length >= MAX_OPEN_TABS) {
    const evictIdx = nextOpen.findIndex((t) => !t.pinned);
    if (evictIdx < 0) break;
    nextOpen.splice(evictIdx, 1);
  }
  if (nextOpen.length < MAX_OPEN_TABS) {
    nextOpen.push({ id, pinned: false });
  }
  return { open: orderPinnedFirst(nextOpen), closed };
}

export function togglePinSessionTab(
  state: SessionTabsState,
  id: string,
): { state: SessionTabsState; limited: boolean } {
  const target = state.open.find((t) => t.id === id);
  if (!target) return { state, limited: false };
  if (!target.pinned && state.open.filter((t) => t.pinned).length >= MAX_PINNED_TABS) {
    return { state, limited: true };
  }
  const nextOpen = state.open.map((t) => (t.id === id ? { ...t, pinned: !t.pinned } : t));
  return { state: { open: orderPinnedFirst(nextOpen), closed: state.closed }, limited: false };
}

export function closeSessionTab(
  state: SessionTabsState,
  id: string,
  activeId: string | null,
): { state: SessionTabsState; nextActiveId: string | null; closed: boolean } {
  const idx = state.open.findIndex((t) => t.id === id);
  if (idx < 0 || state.open[idx].pinned) {
    return { state, nextActiveId: activeId, closed: false };
  }
  const nextOpen = state.open.filter((t) => t.id !== id);
  const nextClosed = pushClosed(state.closed, id);
  let nextActiveId = activeId;
  if (activeId === id) {
    nextActiveId = nextOpen[Math.min(idx, nextOpen.length - 1)]?.id ?? null;
  }
  return {
    state: { open: nextOpen, closed: nextClosed },
    nextActiveId,
    closed: true,
  };
}

export function closeOtherSessionTabs(
  state: SessionTabsState,
  keepId: string,
  activeId: string | null,
): { state: SessionTabsState; nextActiveId: string | null; removedIds: string[] } {
  const kept: SessionTab[] = [];
  const removedIds: string[] = [];
  for (const tab of state.open) {
    if (tab.id === keepId || tab.pinned) kept.push(tab);
    else removedIds.push(tab.id);
  }
  let nextClosed = state.closed;
  for (let i = removedIds.length - 1; i >= 0; i--) {
    nextClosed = pushClosed(nextClosed, removedIds[i]);
  }
  const nextActiveId =
    activeId && kept.some((t) => t.id === activeId) ? activeId : (kept[0]?.id ?? null);
  return {
    state: { open: orderPinnedFirst(kept), closed: nextClosed },
    nextActiveId,
    removedIds,
  };
}

export function pruneSessionTabs(
  state: SessionTabsState,
  allowedIds: ReadonlySet<string>,
): SessionTabsState {
  const nextOpen = state.open.filter((t) => allowedIds.has(t.id));
  const nextClosed = state.closed.filter((id) => allowedIds.has(id));
  if (nextOpen.length === state.open.length && nextClosed.length === state.closed.length) {
    return state;
  }
  return { open: nextOpen, closed: nextClosed };
}

export function popReopenTabId(state: SessionTabsState): string | null {
  return state.closed[0] ?? null;
}

export function dropClosedTabId(state: SessionTabsState, id: string): SessionTabsState {
  const nextClosed = state.closed.filter((x) => x !== id);
  return nextClosed.length === state.closed.length
    ? state
    : { open: state.open, closed: nextClosed };
}
