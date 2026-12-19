// Host-independent recall message anchoring, in-place replay, and strict reminder recognition.
// Shared by both V1 (`experimental.chat.messages.transform`) and V2 (`session.hook("context")`),
// so both adapters enforce the same cache-safe placement rules and mutate `messages` in place via
// `splice` (V1 hosts discard property reassignments on the hook output object).
import { RECALLED_MEMORIES_HEADING, RECALLED_MEMORY_MARKER } from "../prompt/systemPrompt.js"

const RECALL_ENVELOPE_PREFIX = `<system-reminder>\n${RECALLED_MEMORY_MARKER}\n${RECALLED_MEMORIES_HEADING}\n`
const RECALL_ENVELOPE_SUFFIX = "\n</system-reminder>"

// Strict match for a plugin-generated recall block. A plain substring check on the HTML comment
// marker would wrongly treat a user message quoting or asking about that marker as a plugin block.
export function isRecalledReminderText(text: string): boolean {
  return text.startsWith(RECALL_ENVELOPE_PREFIX) && text.endsWith(RECALL_ENVELOPE_SUFFIX)
}

export function replaceArrayInPlace<T>(target: T[], next: readonly T[]): void {
  target.splice(0, target.length, ...next)
}

export type RecallAnchor = {
  kind: "user-part" | "after-message"
  messageID?: string
  index: number
  role: string
  fingerprint?: string
}

export type AnchoredRecall = {
  anchor: RecallAnchor
  text: string
}

export type MessageAdapter<M> = {
  roleOf: (message: M) => string
  idOf: (message: M) => string | undefined
  textsOf: (message: M) => readonly string[]
  fingerprintOf?: (message: M) => string
  appendUserText: (message: M, text: string, seq: number) => M
  makeUserMessage: (text: string, seq: number) => M
}

function idKey(role: string, id: string): string {
  return `${role}\0${id}`
}

export function resolveTailAnchor<M>(messages: readonly M[], adapter: MessageAdapter<M>): RecallAnchor | undefined {
  if (messages.length === 0) return undefined
  const index = messages.length - 1
  const tail = messages[index]
  if (tail === undefined) return undefined
  const role = adapter.roleOf(tail)
  const messageID = adapter.idOf(tail)
  const fingerprint = messageID === undefined ? adapter.fingerprintOf?.(tail) : undefined
  return {
    kind: role === "user" ? "user-part" : "after-message",
    messageID,
    index,
    role,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
  }
}

function buildLookup<M>(
  messages: readonly M[],
  adapter: MessageAdapter<M>,
  collectTexts: boolean,
): { byRoleAndID: Map<string, number>; texts: Set<string> } {
  const byRoleAndID = new Map<string, number>()
  const texts = new Set<string>()
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message === undefined) continue
    const id = adapter.idOf(message)
    if (id !== undefined) {
      // Overwrite on each match so duplicate IDs (e.g. V2 assistant + tool messages split from one
      // DB record) resolve to the last matching message of that role.
      byRoleAndID.set(idKey(adapter.roleOf(message), id), i)
    }
    if (collectTexts) {
      for (const text of adapter.textsOf(message)) texts.add(text)
    }
  }
  return { byRoleAndID, texts }
}

function locateAnchor<M>(
  messages: readonly M[],
  anchor: RecallAnchor,
  byRoleAndID: ReadonlyMap<string, number>,
  adapter: MessageAdapter<M>,
): number {
  let idx = -1
  if (anchor.messageID !== undefined) {
    idx = byRoleAndID.get(idKey(anchor.role, anchor.messageID)) ?? -1
  } else {
    const candidate = messages[anchor.index]
    if (candidate !== undefined && adapter.roleOf(candidate) === anchor.role) {
      if (anchor.fingerprint === undefined || adapter.fingerprintOf?.(candidate) === anchor.fingerprint) {
        idx = anchor.index
      }
    }
  }
  if (idx < 0) return -1

  // Never insert a synthetic `user` recall message between a tool-calling assistant message and its
  // contiguous `tool` result messages (providers reject split tool-call / tool-result sequences).
  if (anchor.kind === "after-message") {
    while (idx + 1 < messages.length) {
      const next = messages[idx + 1]
      if (next === undefined || adapter.roleOf(next) !== "tool") break
      idx += 1
    }
  }
  return idx
}

// Returns the subset of pins whose anchor still exists in `messages`, so callers can prune pins
// lost to revert / compaction BEFORE filtering candidates and checking the session byte budget.
export function findActivePins<M, P extends AnchoredRecall>(
  messages: readonly M[],
  pins: readonly P[],
  adapter: MessageAdapter<M>,
): Set<P> {
  const active = new Set<P>()
  if (pins.length === 0) return active
  const { byRoleAndID } = buildLookup(messages, adapter, false)
  for (const pin of pins) {
    if (locateAnchor(messages, pin.anchor, byRoleAndID, adapter) >= 0) active.add(pin)
  }
  return active
}

// Re-applies pinned recall blocks onto `messages` IN PLACE at their chronological anchor positions.
// Modified messages are shallow-copied through `adapter.appendUserText` so caller-owned message
// objects are not mutated in place. Returns the set of pins whose anchor still exists.
export function applyPinnedRecalls<M, P extends AnchoredRecall>(
  messages: M[],
  pins: readonly P[],
  adapter: MessageAdapter<M>,
): Set<P> {
  const active = new Set<P>()
  if (pins.length === 0) return active

  const { byRoleAndID, texts } = buildLookup(messages, adapter, true)
  const userPartsByIndex = new Map<number, P[]>()
  const afterByIndex = new Map<number, P[]>()

  for (const pin of pins) {
    const idx = locateAnchor(messages, pin.anchor, byRoleAndID, adapter)
    if (idx < 0) continue
    active.add(pin)
    if (texts.has(pin.text)) continue
    const bucket = pin.anchor.kind === "user-part" ? userPartsByIndex : afterByIndex
    const list = bucket.get(idx)
    if (list) list.push(pin)
    else bucket.set(idx, [pin])
  }

  if (userPartsByIndex.size === 0 && afterByIndex.size === 0) return active

  const rebuilt: M[] = []
  let seq = 0
  for (let i = 0; i < messages.length; i++) {
    const original = messages[i]
    if (original === undefined) continue

    const userPins = userPartsByIndex.get(i)
    if (userPins && userPins.length > 0) {
      let current: M = original
      for (const pin of userPins) current = adapter.appendUserText(current, pin.text, seq++)
      rebuilt.push(current)
    } else {
      rebuilt.push(original)
    }

    const afterPins = afterByIndex.get(i)
    if (afterPins && afterPins.length > 0) {
      for (const pin of afterPins) rebuilt.push(adapter.makeUserMessage(pin.text, seq++))
    }
  }

  replaceArrayInPlace(messages, rebuilt)
  return active
}
