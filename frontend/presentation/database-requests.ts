/** Navigation supersedes older work. Reloads only compete within the same database. */
export function databaseRequests() {
  let navigation = 0;
  let sequence = 0;
  let lastApplied: { id: string; order: number } | undefined;

  return (id: string, reload: boolean) => {
    const generation = reload ? navigation : ++navigation;
    const order = ++sequence;
    return () => {
      if (generation !== navigation) return false;
      if (lastApplied?.id === id && lastApplied.order >= order) return false;
      lastApplied = { id, order };
      return true;
    };
  };
}
