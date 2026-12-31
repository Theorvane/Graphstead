/** Scoped collection request sequencing. Navigation supersedes older work; reloads
 *  and queries compete only within the same workspace/collection key in request order. */

export type CollectionRequestIntent = "navigation" | "reload" | "query" | "detail" | "list";

export function collectionRequests() {
  let navigation = 0;
  let sequence = 0;
  const lastApplied = new Map<string, number>();

  return (
    collectionId: string,
    mode: boolean | CollectionRequestIntent = "navigation",
    workspaceId = "",
  ) => {
    const intent: CollectionRequestIntent =
      typeof mode === "boolean" ? (mode ? "reload" : "navigation") : mode;
    const key = `${intent === "list" ? "list" : "collection"}:${workspaceId}:${collectionId}`;
    const isNavigation = intent === "navigation";
    const generation = isNavigation ? ++navigation : navigation;
    const order = ++sequence;
    return () => {
      if (generation !== navigation) return false;
      if ((lastApplied.get(key) ?? 0) >= order) return false;
      lastApplied.set(key, order);
      return true;
    };
  };
}

/** Keyed list pagination guard by workspace, language and cursor sequence. */
export function keyedRequestGuard() {
  let sequence = 0;
  const lastApplied = new Map<string, number>();
  return (key: string) => {
    const order = ++sequence;
    return () => {
      if ((lastApplied.get(key) ?? 0) >= order) return false;
      lastApplied.set(key, order);
      return true;
    };
  };
}
