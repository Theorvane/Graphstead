export type DatabaseRequestIntent = "navigation" | "reload" | "query";

/** Workspace+database-scoped request guard. Navigation supersedes older work; reloads and
 *  queries only compete within the same workspace/database key in request order. */
export function databaseRequests() {
  let navigation = 0;
  let sequence = 0;
  const lastApplied = new Map<string, number>();

  return (dbId: string, mode: boolean | DatabaseRequestIntent = "navigation", workspaceId = "") => {
    const intent: DatabaseRequestIntent =
      typeof mode === "boolean" ? (mode ? "reload" : "navigation") : mode;
    const key = `${workspaceId}:${dbId}`;
    const generation = intent === "navigation" ? ++navigation : navigation;
    const order = ++sequence;
    return () => {
      if (generation !== navigation) return false;
      if ((lastApplied.get(key) ?? 0) >= order) return false;
      lastApplied.set(key, order);
      return true;
    };
  };
}
