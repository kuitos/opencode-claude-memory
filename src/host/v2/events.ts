// V2 events → coordinator calls.
//
// The event stream is global across server locations, and the session execution events carry no
// location at all, so the adapter only acts on sessions it knows belong to its own location: those
// created here (`session.created` with this location) or seen by the location-scoped context hook.
// Turn boundaries: `session.execution.started` = busy, `succeeded` / `failed` / `interrupted` =
// idle. Compaction end (`session.compaction.ended`) refreshes the frozen MEMORY.md section and
// clears recall pins. The deprecated `session.status` / `session.idle` events are honoured too.
import { MEMORY_AGENTS, type MemoryAgents } from "../../config.js"
import type { ExtractionCoordinator } from "../../extraction/ExtractionCoordinator.js"
import { type RecallCoordinator, SESSION_STATE_TTL_MS } from "../../recall/RecallCoordinator.js"
import type { OwnedSessions } from "../../util/ownedSessions.js"
import { isMemoryAgent } from "./agents.js"
import { isMemoryForkMetadata } from "./fork.js"

export type V2Event = {
  type?: string
  location?: { directory?: string } | null
  data?: Record<string, unknown>
}

const IDLE_EVENTS: readonly string[] = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
]

export const MAX_IGNORED_FORKS = 512
const MAX_PROMPTS_PER_SESSION = 128

function rememberBounded(set: Set<string>, id: string, maxSize = MAX_IGNORED_FORKS): void {
  if (set.has(id)) set.delete(id)
  set.add(id)
  while (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

export type V2EventDeps = {
  directory: string
  owned: OwnedSessions
  recall: Pick<RecallCoordinator, "forget"> & Partial<Pick<RecallCoordinator, "onCompacted">>
  extraction: Pick<ExtractionCoordinator, "onSessionIdle" | "onSessionStatus" | "onSessionDeleted">
  agents?: MemoryAgents
  now?: () => number
}

export class V2SessionEvents {
  // Tracked sessions → last time a hook or event saw them. Entries idle for longer than
  // SESSION_STATE_TTL_MS are evicted so a long-running server does not leak; the next context
  // hook tracks the session again.
  private readonly sessions = new Map<string, number>()
  // Non-synthetic user prompts admitted via `session.hook("prompt")` (`messageID → trimmed text`),
  // so `session.hook("context")` starts recall only for genuine user turns once they actually enter
  // `event.messages` (preventing queued prompts, synthetic wakeups, restarted ignored sessions, and
  // residual memory forks from prematurely firing `generate.text`).
  private readonly userPrompts = new Map<string, Map<string, string>>()
  // Bounded sets of plugin forks that carry no `parentID` on V2: `seenForks` captures forks
  // announced on `session.created` (including when it races ahead of `session.create()`), while
  // `retainedForks` keeps forks whose cleanup delete failed or that a context hook observed under
  // a memory agent so successful forks cannot evict them after the 60 s `owned` grace expires.
  private readonly seenForks = new Set<string>()
  private readonly retainedForks = new Set<string>()
  private readonly now: () => number

  constructor(private readonly deps: V2EventDeps) {
    this.now = deps.now ?? Date.now
  }

  isIgnoredFork(sessionID: string): boolean {
    return this.seenForks.has(sessionID) || this.retainedForks.has(sessionID)
  }

  // Marks a session as a plugin-owned fork and clears any accidental user-session state.
  ignoreFork(sessionID: string, persistent = false): void {
    rememberBounded(persistent ? this.retainedForks : this.seenForks, sessionID)
    this.forget(sessionID)
  }

  // Drops any user-session tracking recorded before `session.create()` resolved (e.g., from an
  // unannotated `session.created` race), without permanently retaining normal deleted forks.
  untrack(sessionID: string): void {
    this.forget(sessionID)
  }

  track(sessionID: string): void {
    if (this.deps.owned.has(sessionID) || this.isIgnoredFork(sessionID)) return
    const now = this.now()
    this.sessions.set(sessionID, now)
    this.evictStale(now, sessionID)
  }

  isTracked(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  // Lightweight admission record from `session.hook("prompt")` (no tracking, no LLM call).
  recordUserPrompt(sessionID: string, messageID: string, text: string): void {
    if (this.deps.owned.has(sessionID) || this.isIgnoredFork(sessionID)) return
    const trimmed = text.trim()
    if (!trimmed) return
    let map = this.userPrompts.get(sessionID)
    if (!map) {
      map = new Map()
      this.userPrompts.set(sessionID, map)
    }
    if (map.has(messageID)) map.delete(messageID)
    map.set(messageID, trimmed)
    while (map.size > MAX_PROMPTS_PER_SESSION) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  // Checks whether a user message in `event.messages` corresponds to an admitted non-synthetic
  // user prompt, returning its canonical `messageID` when matched.
  matchUserPrompt(sessionID: string, messageID: string | undefined, text: string): string | undefined {
    const map = this.userPrompts.get(sessionID)
    if (!map || map.size === 0) return undefined
    if (messageID !== undefined) return map.has(messageID) ? messageID : undefined
    const trimmed = text.trim()
    let matched: string | undefined
    for (const [id, recorded] of map) {
      if (recorded === trimmed) matched = id
    }
    return matched
  }

  private evictStale(now: number, activeSessionID?: string): void {
    const cutoff = now - SESSION_STATE_TTL_MS
    for (const [id, seenAt] of this.sessions) {
      if (id === activeSessionID || seenAt >= cutoff) continue
      this.sessions.delete(id)
      this.userPrompts.delete(id)
    }
  }

  handle(event: V2Event): void {
    const type = event?.type
    const data = event?.data
    if (!type || !data) return
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    if (!sessionID) return

    if (type === "session.deleted") {
      this.deps.owned.release(sessionID, 5_000)
      this.seenForks.delete(sessionID)
      this.retainedForks.delete(sessionID)
      this.forget(sessionID)
      return
    }
    if (type === "session.created") {
      if (isMemoryForkMetadata(data.metadata) || isMemoryAgent(data.agent, this.deps.agents ?? MEMORY_AGENTS)) {
        this.ignoreFork(sessionID)
        return
      }
      const directory = (data.location as { directory?: unknown } | undefined)?.directory ?? event.location?.directory
      if (directory === this.deps.directory && !data.parentID) this.track(sessionID)
      return
    }
    if (this.deps.owned.has(sessionID) || this.isIgnoredFork(sessionID) || !this.sessions.has(sessionID)) return
    this.sessions.set(sessionID, this.now())

    if (type === "session.compaction.ended" || type === "session.compacted") {
      this.deps.recall.onCompacted?.(sessionID)
    } else if (type === "session.execution.started") {
      this.deps.extraction.onSessionStatus(sessionID, "busy")
    } else if (IDLE_EVENTS.includes(type)) {
      this.deps.extraction.onSessionIdle(sessionID)
    } else if (type === "session.status") {
      const status = (data.status as { type?: unknown } | undefined)?.type
      if (status === "idle") this.deps.extraction.onSessionIdle(sessionID)
      else if (typeof status === "string") this.deps.extraction.onSessionStatus(sessionID, status)
    }
  }

  private forget(sessionID: string): void {
    this.sessions.delete(sessionID)
    this.userPrompts.delete(sessionID)
    this.deps.recall.forget(sessionID)
    this.deps.extraction.onSessionDeleted(sessionID)
  }
}

export const RESUBSCRIBE_MIN_MS = 1_000
export const RESUBSCRIBE_MAX_MS = 30_000

// Consumes the event stream until `signal` aborts. A stream that fails (a slow consumer overflows
// it) is re-opened with a capped backoff.
export async function consumeEvents(
  subscribe: (options: { signal: AbortSignal }) => AsyncIterable<unknown>,
  signal: AbortSignal,
  onEvent: (event: V2Event) => void,
  onError: (error: unknown) => void,
  backoff = { minMs: RESUBSCRIBE_MIN_MS, maxMs: RESUBSCRIBE_MAX_MS },
): Promise<void> {
  let delay = backoff.minMs
  while (!signal.aborted) {
    try {
      for await (const event of subscribe({ signal })) {
        if (signal.aborted) return
        delay = backoff.minMs
        try {
          onEvent(event as V2Event)
        } catch (error) {
          onError(error)
        }
      }
    } catch (error) {
      if (signal.aborted) return
      onError(error)
    }
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay)
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
    })
    delay = Math.min(delay * 2, backoff.maxMs)
  }
}
