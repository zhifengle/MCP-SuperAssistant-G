/**
 * Shared content-script lifecycle primitives:
 * - Visibility-aware periodic timers that pause or back off when the tab is hidden.
 * - A single ref-counted document.body MutationObserver hub for childList changes.
 */

export interface VisibilityAwareIntervalOptions {
  /** Run callback once immediately when the document transitions from hidden to visible (default true). */
  runOnVisible?: boolean;
  /**
   * Optional slower interval (ms) while document.hidden is true.
   * When omitted or null, no timer runs while hidden.
   */
  hiddenIntervalMs?: number | null;
}

type IntervalHandle = ReturnType<typeof setInterval> | number;

const scheduleInterval = (fn: () => void, ms: number): IntervalHandle => {
  if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
    return window.setInterval(fn, ms);
  }
  return setInterval(fn, ms);
};

const cancelInterval = (id: IntervalHandle): void => {
  if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
    window.clearInterval(id as number);
    return;
  }
  clearInterval(id as ReturnType<typeof setInterval>);
};

const isDocumentHidden = (): boolean =>
  typeof document !== 'undefined' && Boolean((document as { hidden?: boolean }).hidden);

/**
 * Schedule a periodic callback that pauses (or backs off to `hiddenIntervalMs`) when `document.hidden` is true,
 * and optionally triggers a catch-up run when the tab becomes visible again.
 */
export function createVisibilityAwareInterval(
  callback: () => void,
  intervalMs: number,
  options: VisibilityAwareIntervalOptions = {},
): () => void {
  const { runOnVisible = true, hiddenIntervalMs = null } = options;
  let disposed = false;
  let timerId: IntervalHandle | null = null;
  let activeMs: number | null = null;

  const stopTimer = (): void => {
    if (timerId !== null) {
      cancelInterval(timerId);
      timerId = null;
      activeMs = null;
    }
  };

  const syncTimer = (): void => {
    if (disposed) return;
    const hidden = isDocumentHidden();
    const targetMs = hidden ? (hiddenIntervalMs && hiddenIntervalMs > 0 ? hiddenIntervalMs : null) : intervalMs;
    if (targetMs === activeMs) return;
    stopTimer();
    if (targetMs !== null) {
      activeMs = targetMs;
      timerId = scheduleInterval(callback, targetMs);
    }
  };

  const onVisibilityChange = (): void => {
    if (disposed) return;
    const hidden = isDocumentHidden();
    syncTimer();
    if (!hidden && runOnVisible) {
      try {
        callback();
      } catch {
        // Keep visibility listener resilient to subscriber errors.
      }
    }
  };

  syncTimer();
  const canListenVisibility =
    typeof document !== 'undefined' && typeof document.addEventListener === 'function';
  if (canListenVisibility) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    if (canListenVisibility && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

export interface BodyChildListSummary {
  mutations: MutationRecord[];
  hasAdditions: boolean;
  hasRemovals: boolean;
}

export type BodyChildListListener = (summary: BodyChildListSummary) => void;

export interface BodyChildListSubscriptionOptions {
  /** Only invoke listener when at least one node was removed in the batch. */
  requireRemovals?: boolean;
  /** Only invoke listener when at least one node was added in the batch. */
  requireAdditions?: boolean;
}

interface SubscriberEntry {
  listener: BodyChildListListener;
  requireRemovals: boolean;
  requireAdditions: boolean;
}

const bodySubscribers = new Set<SubscriberEntry>();
let sharedBodyObserver: MutationObserver | null = null;
let observedRoot: Node | null = null;

const getObservationRoot = (): Node | null => {
  if (typeof document === 'undefined') return null;
  return document.body || document.documentElement || null;
};

const stopSharedBodyObserverIfIdle = (): void => {
  if (bodySubscribers.size === 0 && sharedBodyObserver) {
    sharedBodyObserver.disconnect();
    sharedBodyObserver = null;
    observedRoot = null;
  }
};

const ensureSharedBodyObserver = (): void => {
  if (bodySubscribers.size === 0 || typeof MutationObserver !== 'function') return;
  const root = getObservationRoot();
  if (!root) return;
  if (sharedBodyObserver && observedRoot === root) return;

  if (sharedBodyObserver) {
    sharedBodyObserver.disconnect();
    sharedBodyObserver = null;
    observedRoot = null;
  }

  sharedBodyObserver = new MutationObserver(mutations => {
    if (bodySubscribers.size === 0) {
      stopSharedBodyObserverIfIdle();
      return;
    }
    let hasAdditions = false;
    let hasRemovals = false;
    for (const m of mutations) {
      if (!hasAdditions && m.addedNodes.length > 0) hasAdditions = true;
      if (!hasRemovals && m.removedNodes.length > 0) hasRemovals = true;
      if (hasAdditions && hasRemovals) break;
    }

    const summary: BodyChildListSummary = { mutations, hasAdditions, hasRemovals };
    for (const entry of Array.from(bodySubscribers)) {
      if (entry.requireRemovals && !hasRemovals) continue;
      if (entry.requireAdditions && !hasAdditions) continue;
      try {
        entry.listener(summary);
      } catch {
        // Isolate subscriber failures so other observers continue receiving events.
      }
    }
  });

  sharedBodyObserver.observe(root, { childList: true, subtree: true });
  observedRoot = root;
};

/**
 * Subscribe to the single shared `{ childList: true, subtree: true }` MutationObserver
 * on `document.body` (falling back to `document.documentElement`).
 * Automatically connects on first subscriber and disconnects when the last unsubscribes.
 */
export function subscribeBodyChildList(
  listener: BodyChildListListener,
  options: BodyChildListSubscriptionOptions = {},
): () => void {
  const entry: SubscriberEntry = {
    listener,
    requireRemovals: Boolean(options.requireRemovals),
    requireAdditions: Boolean(options.requireAdditions),
  };
  bodySubscribers.add(entry);
  ensureSharedBodyObserver();

  return () => {
    if (!bodySubscribers.delete(entry)) return;
    stopSharedBodyObserverIfIdle();
  };
}
