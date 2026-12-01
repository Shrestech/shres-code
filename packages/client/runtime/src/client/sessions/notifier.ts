// Notifier: subscription + batched notification primitive shared by Session and
// SessionManager. Semantics: N markDirty calls collapse into one microtask flush, while
// N markFrameDirty calls collapse into one animation-frame flush.
// A hidden document, or a host without requestAnimationFrame, uses the microtask
// path. A scheduled frame also arms a timeout and flushes when the document
// becomes hidden, so a callback that never runs cannot leave the notifier
// scheduled as 'frame'.
// The flush rebuilds the snapshot cache BEFORE notifying (useSyncExternalStore requires a stable
// getSnapshot reference). With no listeners the rebuild is skipped and only the dirty bit is set
// (keeps frame storms cheap); the next getSnapshot rebuilds lazily.
//
// Freshness and notification are SEPARATE bits: a pull (ensureFresh) between
// markDirty and the scheduled flush rebuilds the snapshot but must not
// swallow the notification — push subscribers (object-layer watchers) would
// otherwise starve whenever any reader pulls first.

/**
 * Upper bound on a pending animation-frame publication.
 * A visible window publishes from `requestAnimationFrame` first.
 * This timer publishes if that callback never runs.
 * Scheduling heuristic, not a deployment setting.
 */
export const FRAME_PUBLISH_BACKSTOP_MS = 100

/** Subscription + batched notification primitive (shared by Session and SessionManager). */
export class Notifier {
  private listeners = new Set<() => void>()
  private dirty = false
  private notifyPending = false
  private scheduled: 'none' | 'microtask' | 'frame' = 'none'
  private scheduleGeneration = 0
  private frameTimer: ReturnType<typeof setTimeout> | undefined
  private visibilityListening = false
  private readonly onVisibility = (): void => {
    if (typeof document === 'undefined' || !document.hidden || this.scheduled !== 'frame') return
    this.schedule('microtask')
  }

  /** @param rebuild - snapshot rebuild function injected by the owner (writes the owner's snapshotCache). */
  constructor(private readonly rebuild: () => void) {}

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** State-change entry: mark dirty and schedule the batched flush. */
  markDirty(): void {
    this.dirty = true
    this.notifyPending = true
    if (this.scheduled === 'microtask') return
    this.schedule('microtask')
  }

  /**
   * Stream-change entry: mark dirty and publish the cumulative state at most once per frame.
   * A hidden document, or a host without `requestAnimationFrame`, publishes on a microtask.
   * A scheduled frame also arms {@link FRAME_PUBLISH_BACKSTOP_MS} and flushes when the
   * document becomes hidden, so a callback that never runs cannot leave publication stuck.
   */
  markFrameDirty(): void {
    this.dirty = true
    this.notifyPending = true
    if (this.scheduled !== 'none') return
    const hidden = typeof document !== 'undefined' && document.hidden
    const frames = typeof globalThis.requestAnimationFrame === 'function'
    this.schedule(!hidden && frames ? 'frame' : 'microtask')
  }

  /**
   * Synchronous flush: controlled-input writes must notify in the same tick as
   * onChange, or React rolls the DOM back to the stale value and the caret jumps to the end.
   */
  notifyNow(): void {
    this.dirty = true
    this.notifyPending = true
    this.invalidateSchedule()
    this.flush()
  }

  /**
   * Pre-getSnapshot check: rebuild synchronously when dirty (read path
   * before first subscribe / while unobserved). Notification stays pending.
   */
  ensureFresh(): void {
    if (!this.dirty) return
    this.dirty = false
    this.rebuild()
  }

  private schedule(kind: 'microtask' | 'frame'): void {
    this.clearFrameWatch()
    const generation = ++this.scheduleGeneration
    this.scheduled = kind
    const publish = () => {
      if (generation !== this.scheduleGeneration) return
      this.clearFrameWatch()
      this.scheduled = 'none'
      this.flush()
    }
    if (kind === 'frame') {
      globalThis.requestAnimationFrame(publish)
      this.frameTimer = setTimeout(publish, FRAME_PUBLISH_BACKSTOP_MS)
      this.listenForVisibility()
    } else {
      queueMicrotask(publish)
    }
  }

  private listenForVisibility(): void {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    document.addEventListener('visibilitychange', this.onVisibility)
    this.visibilityListening = true
  }

  private clearFrameWatch(): void {
    if (this.frameTimer !== undefined) {
      clearTimeout(this.frameTimer)
      this.frameTimer = undefined
    }
    if (!this.visibilityListening || typeof document === 'undefined') return
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.visibilityListening = false
  }

  private invalidateSchedule(): void {
    this.scheduleGeneration++
    this.scheduled = 'none'
    this.clearFrameWatch()
  }

  private flush(): void {
    if (!this.notifyPending) return
    if (this.listeners.size === 0) return // lazy: dirty (if still set) rebuilds on next getSnapshot
    this.notifyPending = false
    if (this.dirty) {
      this.dirty = false
      this.rebuild()
    }
    for (const listener of this.listeners) listener()
  }
}
