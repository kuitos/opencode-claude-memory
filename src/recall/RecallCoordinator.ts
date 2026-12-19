// Per-session recall state: which memories were already surfaced, the frozen rendered MEMORY.md
// section for the current compaction epoch, pinned message-tail recall blocks, whether the user
// asked to ignore memory, and the in-flight selector prefetch for the current turn. One instance
// per plugin instance.
//
// Two kinds of state live here with different lifetimes: the turn/epoch cache (prefetch, turn id,
// index section, pinned recalls, read/saved files) of *other* idle sessions is evicted after
// SESSION_STATE_TTL_MS or beyond MAX_TRACKED_SESSIONS (LRU) so a long-running `serve` does not
// leak, while an active session resuming after a pause is touched first and never self-evicted;
// the user's "ignore memory" instruction is a session preference and lasts until the session is
// removed or an explicit resume.
//
// The host adapter turns its own hook payloads into a `RecallTurn` (src/host/<version>/).
import type { MemoryConfig } from "../config.js"
import type { MemoryHost } from "../host/types.js"
import { formatIndexSection } from "../prompt/systemPrompt.js"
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
import type { RecallAnchor } from "./messages.js"
import { selectRelevantMemories } from "./selector.js"
import { detectIgnoreMemory, detectResumeMemory } from "./turn.js"

export const SESSION_STATE_TTL_MS = 60 * 60 * 1000
export const MAX_TRACKED_SESSIONS = 200
export const SELECTOR_GRACE_MS = 60_000

// A recall injection pinned to a chronological position in `messages`. The rendered text (including
// its age/staleness warning) is frozen at creation time so prior turns stay byte-identical for
// prompt caching. `files` stores canonical relative filenames (e.g. `team/rules.md`) so memories
// with the same basename in different subdirectories never collide.
export type PinnedRecall = {
  anchor: RecallAnchor
  text: string
  files: readonly string[]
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
  turnID?: string
  prefetch?: Prefetch
  indexSection?: string
  pinnedRecalls: PinnedRecall[]
  surfacedFiles: Set<string>
}

// One user turn as seen by a host hook. The lazy fields are only evaluated when they are needed
// (first sight of the session, start of a prefetch).
export type RecallTurn = {
  sessionID: string
  // Stable for every model call of the same user turn (tool loops), so recall runs once per turn.
  turnID: string
  query: string | undefined
  // Whether the conversation so far left memory ignored (first sight of a session only).
  ignoredInHistory: () => boolean
  // Optional legacy `surfaceKey` (`name|type`) or canonical filenames already shown in history.
  surfaced?: () => ReadonlySet<string>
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

export class RecallCoordinator {
  private readonly sessions = new Map<string, SessionState>()
  private readonly now: () => number

  constructor(protected readonly deps: RecallCoordinatorDeps) {
    this.now = deps.now ?? Date.now
  }

  // Touches the active session FIRST (refreshing its timestamp and LRU position) and then evicts
  // *other* sessions that are stale or exceed MAX_TRACKED_SESSIONS, so an active session resuming
  // after a long pause never self-evicts its frozen index snapshot or pinned recall blocks.
  private touchSession(sessionID: string, now: number, initialIgnored?: () => boolean): SessionState {
    let state = this.sessions.get(sessionID)
    if (state) {
      state.updatedAt = now
      this.sessions.delete(sessionID)
      this.sessions.set(sessionID, state)
    } else {
      state = {
        updatedAt: now,
        ignored: initialIgnored ? initialIgnored() : false,
        pinnedRecalls: [],
        surfacedFiles: new Set(),
      }
      this.sessions.set(sessionID, state)
    }
    this.evictStale(now, sessionID)
    return state
  }

  // Derives the turn state and starts the selector prefetch. Returns whether memory is ignored for
  // this session, so the host can drop the plugin's own prompt segment from the history.
  onTurn(turn: RecallTurn): { ignored: boolean } {
    const { sessionID } = turn
    if (this.deps.owned.has(sessionID)) return { ignored: false }

    const state = this.touchSession(sessionID, this.now(), turn.ignoredInHistory)
    if (state.turnID === undefined && !state.ignored) {
      state.ignored = turn.ignoredInHistory()
    }

    if (state.turnID !== turn.turnID) {
      if (detectIgnoreMemory(turn.query)) {
        state.ignored = true
        state.prefetch = undefined
      } else if (state.ignored && detectResumeMemory(turn.query)) {
        state.ignored = false
        // Resuming memory intentionally refreshes the frozen MEMORY.md section on the next call.
        state.indexSection = undefined
      }
      state.turnID = turn.turnID
      state.prefetch = state.ignored ? undefined : this.startPrefetch(turn, state)
    }
    return { ignored: state.ignored }
  }

  // Waits for the prefetch (bounded by `recall.waitMs` on the first call of a turn, zero-wait on
  // subsequent steps) and hands the result over at most once. Verifies after `await` that the
  // session was not compacted, replaced, deleted, or moved to a new turn while waiting.
  async takeRecalled(sessionID: string): Promise<RecalledMemory[]> {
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

    // Re-validate identity after `await`: compaction, deletion, turn change, or ignore-memory
    // during the wait invalidates this prefetch so stale memories are never committed.
    if (this.sessions.get(sessionID) !== state || state.prefetch !== prefetch || prefetch.consumed || state.ignored) {
      return []
    }
    prefetch.consumed = true
    const known = this.knownSurfacedFiles(state)
    return result.filter((memory) => !known.has(memory.fileName))
  }

  // Consumes any ready recall batch for this turn and atomically freezes + pins it to `anchor`.
  async consumeAndPin(sessionID: string, anchor: RecallAnchor | undefined): Promise<PinnedRecall | undefined> {
    if (!anchor) return undefined
    const recalled = await this.takeRecalled(sessionID)
    if (recalled.length === 0) return undefined
    const state = this.sessions.get(sessionID)
    if (!state || state.ignored) return undefined
    const text = formatRecalledReminder(recalled)
    if (!text) return undefined
    const pin: PinnedRecall = {
      anchor,
      text,
      files: recalled.map((memory) => memory.fileName),
      bytes: utf8ByteLength(text),
    }
    state.pinnedRecalls.push(pin)
    return pin
  }

  getPinnedRecalls(sessionID: string): readonly PinnedRecall[] {
    const state = this.sessions.get(sessionID)
    if (!state || state.ignored) return []
    return state.pinnedRecalls
  }

  prunePinnedRecalls(sessionID: string, keep: (pin: PinnedRecall) => boolean): void {
    const state = this.sessions.get(sessionID)
    if (!state || state.pinnedRecalls.length === 0) return
    state.pinnedRecalls = state.pinnedRecalls.filter(keep)
  }

  // Renders and caches the truncated `## MEMORY.md` section once per session / compaction epoch so
  // live memory_save or background extraction edits do not mutate `system` mid-session and large
  // index files are never re-truncated on every request.
  getIndexSection(sessionID: string | undefined): string {
    if (!sessionID) return formatIndexSection(this.deps.store.readIndex(), Boolean(this.deps.store.readOnly))
    const state = this.touchSession(sessionID, this.now())
    if (state.indexSection === undefined) {
      state.indexSection = formatIndexSection(this.deps.store.readIndex(), Boolean(this.deps.store.readOnly))
    }
    return state.indexSection
  }

  // Records a memory already read or written by the main agent (canonical relative filename, e.g.
  // `team/conventions.md`) so recall does not redundantly re-surface it in this compaction epoch.
  markSurfaced(sessionID: string | undefined, fileName: string): void {
    if (!sessionID || !fileName || this.deps.owned.has(sessionID)) return
    const state = this.touchSession(sessionID, this.now())
    state.surfacedFiles.add(fileName)
  }

  // Resets compaction-epoch state: MEMORY.md is re-snapshotted on the next turn and old recall
  // pins / read tracking are cleared so compacted-away memories can be recalled again if needed.
  // The user's explicit `ignored` preference survives compaction.
  onCompacted(sessionID: string): void {
    const state = this.sessions.get(sessionID)
    if (!state) return
    state.indexSection = undefined
    state.pinnedRecalls = []
    state.surfacedFiles.clear()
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

  private knownSurfacedFiles(state: SessionState): Set<string> {
    const files = new Set<string>(state.surfacedFiles)
    for (const pin of state.pinnedRecalls) {
      for (const file of pin.files) files.add(file)
    }
    return files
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

  // Drops the epoch/turn cache of *other* sessions idle past the TTL or exceeding the LRU bound.
  // An ignored session keeps its entry (only its epoch/turn cache is cleared) so the instruction
  // survives until the session is deleted.
  private evictStale(now: number, activeSessionID?: string): void {
    const cutoff = now - SESSION_STATE_TTL_MS
    for (const [id, state] of this.sessions) {
      if (id === activeSessionID) continue
      if (state.updatedAt >= cutoff) continue
      if (state.ignored) {
        state.prefetch = undefined
        state.turnID = undefined
        state.indexSection = undefined
        state.pinnedRecalls = []
        state.surfacedFiles.clear()
      } else {
        this.sessions.delete(id)
      }
    }

    if (this.sessions.size <= MAX_TRACKED_SESSIONS) return
    for (const [id, state] of this.sessions) {
      if (this.sessions.size <= MAX_TRACKED_SESSIONS) break
      if (id === activeSessionID || state.ignored) continue
      this.sessions.delete(id)
    }
  }

  private startPrefetch(turn: RecallTurn, state: SessionState): Prefetch | undefined {
    const { host, config, store, owned } = this.deps
    const { query } = turn
    if (!config.recall.enabled || !host || !isUsefulRecallQuery(query)) return undefined
    if (this.surfacedBytes(state) >= MAX_SESSION_RECALL_BYTES) return undefined

    const alreadySurfaced = this.knownSurfacedFiles(state)
    if (turn.surfaced) {
      for (const key of turn.surfaced()) alreadySurfaced.add(key)
    }
    const recentTools = turn.recentTools()
    const headers = store
      .scan()
      .filter((header) => !alreadySurfaced.has(header.filename) && !alreadySurfaced.has(surfaceKey(header)))
    if (headers.length === 0) return undefined

    const now = this.now()
    const prefetch: Prefetch = {
      turnID: turn.turnID,
      promise: Promise.resolve([]),
      settled: false,
      waited: false,
      consumed: false,
    }
    prefetch.promise = selectRelevantMemories({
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
      .then((selected) => {
        prefetch.settled = true
        return recallSelectedMemories(headers, selected, alreadySurfaced, {
          maxMemories: config.recall.maxMemories,
          now,
        })
      })
      .catch(() => {
        prefetch.settled = true
        return [] as RecalledMemory[]
      })

    return prefetch
  }
}
