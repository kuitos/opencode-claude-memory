// Per-session recall state: which memories were already surfaced, the frozen MEMORY.md index
// snapshot for the current compaction epoch, pinned message-tail recall blocks, whether the user
// asked to ignore memory, and the in-flight selector prefetch for the current turn. One instance
// per plugin instance.
//
// Two kinds of state live here with different lifetimes: the turn/epoch cache (prefetch, turn id,
// index snapshot, pinned recalls, read keys) is evicted after SESSION_STATE_TTL_MS so a
// long-running `serve` does not leak; the user's "ignore memory" instruction is a session
// preference and lasts until the session is removed or an explicit resume. Eviction never clears
// it, and a session seen for the first time derives it from the conversation history so a restart
// does not silently bring memory back.
//
// The host adapter turns its own hook payloads into a `RecallTurn` (src/host/<version>/).
import type { MemoryConfig } from "../config.js"
import type { MemoryHost } from "../host/types.js"
import type { MemoryType } from "../store/frontmatter.js"
import type { MemoryStore } from "../store/MemoryStore.js"
import { surfaceKey } from "../store/scan.js"
import type { Logger } from "../util/log.js"
import type { OwnedSessions } from "../util/ownedSessions.js"
import {
  formatRecalledReminder,
  MAX_SESSION_RECALL_BYTES,
  type RecalledMemory,
  recallSelectedMemories,
  utf8ByteLength,
} from "./format.js"
import { selectRelevantMemories } from "./selector.js"
import { detectIgnoreMemory, detectResumeMemory } from "./turn.js"

export const SESSION_STATE_TTL_MS = 60 * 60 * 1000
export const SELECTOR_GRACE_MS = 60_000

// A recall injection pinned to a chronological position in `messages`. The rendered text (including
// its age/staleness warning) is frozen at creation time so prior turns stay byte-identical for
// prompt caching.
export type PinnedRecall<Anchor = unknown> = {
  anchor: Anchor
  text: string
  keys: readonly string[]
  bytes: number
}

type Prefetch = {
  turnID: string
  promise: Promise<RecalledMemory[]>
  settled: boolean
  waited: boolean
  consumed: boolean
}

type SessionState = {
  updatedAt: number
  ignored: boolean
  historyChecked: boolean
  turnID?: string
  prefetch?: Prefetch
  indexSnapshot?: string
  pinnedRecalls: PinnedRecall[]
  readKeys: Set<string>
}

// One user turn as seen by a host hook. The lazy fields are only evaluated when they are needed
// (first sight of the session, start of a prefetch).
export type RecallTurn = {
  sessionID: string
  // Stable for every model call of the same user turn (tool loops), so recall runs once per turn.
  turnID: string
  query: string | undefined
  // Whether the conversation so far left memory ignored (first sight of a session only). Omit when
  // the hook has no access to message history (e.g. V2's prompt hook) so a later context hook can
  // still replay history via `syncIgnoredFromHistory`.
  ignoredInHistory?: () => boolean
  // Keys (`surfaceKey`) of memories already shown in this session (e.g. from prior messages).
  surfaced: () => ReadonlySet<string>
  recentTools: () => readonly string[]
}

export type RecallCoordinatorDeps = {
  store: MemoryStore
  config: MemoryConfig
  host: MemoryHost | undefined
  owned: OwnedSessions
  log: Logger
  now?: () => number
}

const TIMEOUT = Symbol("recall-timeout")

function isUsefulRecallQuery(query: string | undefined): query is string {
  const trimmed = query?.trim()
  if (!trimmed) return false
  if (/\s/.test(trimmed)) return true
  return /[㐀-鿿]/.test(trimmed) && trimmed.length >= 4
}

function recalledKey(memory: Pick<RecalledMemory, "name" | "type">): string {
  return surfaceKey({ name: memory.name, type: memory.type as MemoryType })
}

export class RecallCoordinator {
  private readonly sessions = new Map<string, SessionState>()
  private warnedMissingSessionID = false
  private readonly now: () => number

  constructor(protected readonly deps: RecallCoordinatorDeps) {
    this.now = deps.now ?? Date.now
  }

  private getOrCreateState(sessionID: string, now: number): SessionState {
    let state = this.sessions.get(sessionID)
    if (!state) {
      state = {
        updatedAt: now,
        ignored: false,
        historyChecked: false,
        pinnedRecalls: [],
        readKeys: new Set(),
      }
      this.sessions.set(sessionID, state)
    } else {
      state.updatedAt = now
    }
    return state
  }

  // Rebuilds `ignored` from conversation history when a session is first observed without a prior
  // `onTurn` call (for instance on V2 when a process restarts mid-conversation).
  syncIgnoredFromHistory(sessionID: string, ignoredInHistory: () => boolean): boolean {
    if (this.deps.owned.has(sessionID)) return false
    const now = this.now()
    this.evictStale(now)
    const state = this.getOrCreateState(sessionID, now)
    if (!state.historyChecked) {
      state.ignored = ignoredInHistory()
      state.historyChecked = true
      if (state.ignored) state.prefetch = undefined
    }
    return state.ignored
  }

  // Derives the turn state and starts the selector prefetch. Returns whether memory is ignored for
  // this session, so the host can drop the plugin's own prompt segment from the history.
  onTurn(turn: RecallTurn): { ignored: boolean } {
    const { sessionID } = turn
    if (this.deps.owned.has(sessionID)) return { ignored: false }

    const now = this.now()
    this.evictStale(now)
    const state = this.getOrCreateState(sessionID, now)
    if (!state.historyChecked && turn.ignoredInHistory) {
      state.ignored = turn.ignoredInHistory()
      state.historyChecked = true
    }

    if (state.turnID !== turn.turnID) {
      if (detectIgnoreMemory(turn.query)) {
        state.ignored = true
        state.historyChecked = true
        state.prefetch = undefined
      } else if (state.ignored && detectResumeMemory(turn.query)) {
        state.ignored = false
        state.historyChecked = true
        // Resuming memory intentionally starts a fresh index snapshot on the next request.
        state.indexSnapshot = undefined
      } else if (detectResumeMemory(turn.query)) {
        state.ignored = false
        state.historyChecked = true
      }
      state.turnID = turn.turnID
      state.prefetch = state.ignored ? undefined : this.startPrefetch(turn, state)
    }
    return { ignored: state.ignored }
  }

  // Waits for the prefetch (bounded by `recall.waitMs` on the first call of a turn, zero-wait on
  // subsequent steps) and hands the result over exactly once. On timeout the prefetch keeps running
  // for the next model call; any memories already surfaced or read in the meantime are filtered out.
  async takeRecalled(sessionID: string | undefined): Promise<RecalledMemory[]> {
    if (!sessionID) {
      if (!this.warnedMissingSessionID) {
        this.warnedMissingSessionID = true
        this.deps.log("warn", "system.transform received no sessionID; memory recall is disabled for this call")
      }
      return []
    }
    const state = this.sessions.get(sessionID)
    const prefetch = state?.prefetch
    if (!state || state.ignored || !prefetch || prefetch.consumed) return []

    let result: RecalledMemory[]
    if (prefetch.settled) {
      result = await prefetch.promise
    } else if (!prefetch.waited) {
      prefetch.waited = true
      const waitMs = this.deps.config.recall.waitMs
      if (waitMs <= 0) return []
      const raced = await this.race(prefetch.promise, waitMs)
      if (raced === TIMEOUT) return []
      result = raced
    } else {
      // Subsequent step of the same turn: never block if the prefetch is still in flight.
      return []
    }

    if (prefetch.consumed || state.ignored) return []
    prefetch.consumed = true
    const known = this.knownSurfacedKeys(state)
    return result.filter((memory) => !known.has(recalledKey(memory)))
  }

  // Freezes a newly settled recall batch once and pins it to its anchor in `messages`.
  pinRecalled<Anchor>(
    sessionID: string,
    anchor: Anchor,
    memories: readonly RecalledMemory[],
  ): PinnedRecall<Anchor> | undefined {
    if (memories.length === 0) return undefined
    const state = this.sessions.get(sessionID)
    if (!state || state.ignored) return undefined
    const text = formatRecalledReminder(memories)
    if (!text) return undefined
    const pin: PinnedRecall<Anchor> = {
      anchor,
      text,
      keys: memories.map(recalledKey),
      bytes: utf8ByteLength(text),
    }
    state.pinnedRecalls.push(pin)
    return pin
  }

  getPinnedRecalls<Anchor>(sessionID: string): PinnedRecall<Anchor>[] {
    const state = this.sessions.get(sessionID)
    if (!state || state.ignored) return []
    return state.pinnedRecalls as PinnedRecall<Anchor>[]
  }

  prunePinnedRecalls(sessionID: string, keep: (pin: PinnedRecall) => boolean): void {
    const state = this.sessions.get(sessionID)
    if (!state || state.pinnedRecalls.length === 0) return
    state.pinnedRecalls = state.pinnedRecalls.filter(keep)
  }

  // Snapshots MEMORY.md once per session / compaction epoch so live memory_save or background
  // extraction edits do not mutate the system prompt mid-session and invalidate the prompt cache.
  getIndexSnapshot(sessionID: string | undefined): string {
    if (!sessionID) return this.deps.store.readIndex()
    const now = this.now()
    this.evictStale(now)
    const state = this.getOrCreateState(sessionID, now)
    if (state.indexSnapshot === undefined) {
      state.indexSnapshot = this.deps.store.readIndex()
    }
    return state.indexSnapshot
  }

  // Records a memory already read or written by the main agent (via memory_read / memory_save) so
  // the recall selector does not redundantly re-surface it in the same compaction epoch.
  markSurfaced(sessionID: string | undefined, key: string): void {
    if (!sessionID || !key || this.deps.owned.has(sessionID)) return
    const now = this.now()
    this.evictStale(now)
    const state = this.getOrCreateState(sessionID, now)
    state.readKeys.add(key)
  }

  // Resets compaction-epoch state: MEMORY.md is re-snapshotted on the next turn and old recall
  // pins / read tracking are cleared so compacted-away memories can be recalled again if needed.
  // The user's explicit `ignored` preference survives compaction.
  onCompacted(sessionID: string): void {
    const state = this.sessions.get(sessionID)
    if (!state) return
    state.indexSnapshot = undefined
    state.pinnedRecalls = []
    state.readKeys.clear()
    state.prefetch = undefined
    state.turnID = undefined
  }

  isIgnored(sessionID: string | undefined): boolean {
    return sessionID !== undefined && this.sessions.get(sessionID)?.ignored === true
  }

  // The session was deleted: its preference and turn cache go with it.
  forget(sessionID: string): void {
    this.sessions.delete(sessionID)
  }

  get trackedSessions(): number {
    return this.sessions.size
  }

  private knownSurfacedKeys(state: SessionState): Set<string> {
    const keys = new Set<string>(state.readKeys)
    for (const pin of state.pinnedRecalls) {
      for (const key of pin.keys) keys.add(key)
    }
    return keys
  }

  private surfacedBytes(state: SessionState): number {
    let total = 0
    for (const pin of state.pinnedRecalls) total += pin.bytes
    return total
  }

  private race(promise: Promise<RecalledMemory[]>, waitMs: number): Promise<RecalledMemory[] | typeof TIMEOUT> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), waitMs)
    })
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  // Drops the turn cache of sessions idle for longer than the TTL. An ignored session keeps its
  // entry (only the epoch/turn cache is cleared) so the instruction survives until the session is
  // deleted.
  private evictStale(now: number): void {
    const cutoff = now - SESSION_STATE_TTL_MS
    for (const [id, state] of this.sessions) {
      if (state.updatedAt >= cutoff) continue
      if (state.ignored) {
        state.prefetch = undefined
        state.turnID = undefined
        state.indexSnapshot = undefined
        state.pinnedRecalls = []
        state.readKeys.clear()
      } else {
        this.sessions.delete(id)
      }
    }
  }

  private startPrefetch(turn: RecallTurn, state: SessionState): Prefetch | undefined {
    const { host, config, store, owned } = this.deps
    const { query } = turn
    if (!config.recall.enabled || !host || !isUsefulRecallQuery(query)) return undefined
    if (this.surfacedBytes(state) >= MAX_SESSION_RECALL_BYTES) return undefined

    const alreadySurfaced = this.knownSurfacedKeys(state)
    for (const key of turn.surfaced()) alreadySurfaced.add(key)
    const recentTools = turn.recentTools()
    const headers = store.scan().filter((header) => !alreadySurfaced.has(surfaceKey(header)))
    if (headers.length === 0) return undefined

    const now = this.now()
    const promise = selectRelevantMemories({
      host,
      parentSessionID: turn.sessionID,
      query,
      memories: headers,
      recentTools,
      agent: config.agents.recall,
      timeoutMs: config.recall.timeoutMs,
      maxMemories: config.recall.maxMemories,
      onSessionCreated: (id) => owned.add(id),
      onSessionFinished: (id) => owned.release(id, SELECTOR_GRACE_MS),
    })
      .then((selected) =>
        recallSelectedMemories(headers, selected, alreadySurfaced, {
          maxMemories: config.recall.maxMemories,
          now,
        }),
      )
      .catch(() => [] as RecalledMemory[])

    const prefetch: Prefetch = { turnID: turn.turnID, promise, settled: false, waited: false, consumed: false }
    void promise.finally(() => {
      prefetch.settled = true
    })
    return prefetch
  }
}
