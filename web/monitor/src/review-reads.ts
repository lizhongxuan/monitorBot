import { useEffect, useState, type RefObject } from "react";
import { readDraft, saveDraft } from "./draft-storage";

// Store only request identities, never a title, answer, or tool input. The workspace
// is keyed by the same member/project scope and clears its local data on sign-out.
function storedKeys(key: string): string[] {
  try {
    const value: unknown = JSON.parse(readDraft(key) || "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

export function useUnreadReviews(scope: string, pane: RefObject<HTMLElement | null>, active: boolean,
  rows: readonly { key: string; pending?: boolean }[]) {
  const storageKey = scope + "review-reads";
  const [read, setRead] = useState(() => new Set(storedKeys(storageKey)));
  const unread = new Set(rows.filter(row => row.pending && !read.has(row.key)).map(row => row.key));
  // Polling refreshes the row objects even if the same requests are still open.
  const watching = active && unread.size ? JSON.stringify([...unread]) : "";

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === storageKey || event.key === null) setRead(new Set(storedKeys(storageKey)));
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey]);

  useEffect(() => {
    const root = pane.current;
    if (!watching || !root) return;
    let observer: IntersectionObserver | undefined;
    function watch() {
      observer?.disconnect();
      if (!root || document.hidden) return;
      observer = new IntersectionObserver((entries, source) => {
        if (source !== observer || document.hidden || root.hidden) return;
        const seen: string[] = [];
        for (const entry of entries) {
          const row = entry.target.closest<HTMLElement>("[data-unread-review]");
          if (row?.dataset.unreadReview && entry.intersectionRatio >= 0.5 && entry.intersectionRect.height > 0) {
            seen.push(row.dataset.unreadReview);
            source.unobserve(entry.target);
          }
        }
        if (!seen.length) return;
        // Merge with other tabs before writing. A blocked store still permits in-memory reads.
        const merged = new Set([...storedKeys(storageKey), ...seen]);
        saveDraft(storageKey, JSON.stringify([...merged].slice(-2048)));
        setRead(prev => new Set([...prev, ...merged]));
      }, { root, threshold: 0.5 });
      // Observe the heading so even a form taller than the viewport can be read.
      for (const row of root.querySelectorAll("[data-unread-review]")) {
        observer.observe(row.querySelector(".card-meta,header") ?? row);
      }
    }
    watch();
    document.addEventListener("visibilitychange", watch);
    return () => {
      document.removeEventListener("visibilitychange", watch);
      observer?.disconnect();
      observer = undefined;
    };
  }, [pane, watching, storageKey]);
  return unread;
}
