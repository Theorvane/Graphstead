import { useEffect, useRef } from "react";
import { isComposing } from "../events";

/** Korean/Japanese IME-safe Enter/blur commit helpers. */
export function useIme() {
  const composing = useRef(false);
  const deferred = useRef<(() => void) | null>(null);
  return {
    composing,
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: () => {
      composing.current = false;
      const fn = deferred.current;
      deferred.current = null;
      fn?.();
    },
    enterBlocked: (e: { nativeEvent?: unknown }) => isComposing(e as never) || composing.current,
    blur: (fn: () => void) => {
      if (composing.current) {
        deferred.current = fn;
        return;
      }
      fn();
    },
  };
}

/** Register an editor's pending commit under a stable key while mounted. */
export function useCommitRegistration(
  registry: { current: Map<string, () => Promise<boolean>> } | undefined,
  key: string,
  commit: () => Promise<boolean>,
) {
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    if (!registry || !key) return;
    const fn = () => commitRef.current();
    registry.current.set(key, fn);
    return () => {
      if (registry.current.get(key) === fn) registry.current.delete(key);
    };
  }, [registry, key]);
}
