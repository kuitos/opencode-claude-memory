// Pure helpers over the V1 SDK message shape passed to `experimental.chat.messages.transform`.
import { RECALLED_MEMORY_MARKER } from "../../prompt/systemPrompt.js"
import type { PinnedRecall } from "../../recall/RecallCoordinator.js"
import { extractSurfacedMemoryKeys } from "../../recall/turn.js"
import type { ChatMessage, MessagePart } from "./sdk.js"

export { extractSurfacedMemoryKeys }

export type TurnInfo = {
  sessionID?: string
  query?: string
  messageID?: string
  messageIndex?: number
}

// Where a recalled-memory block is pinned in V1's `ChatMessage[]` list.
// - `user-part`: appended as a synthetic TextPart on the triggering user message (Step 1).
// - `after-message`: inserted as a synthetic user message right after an assistant/tool step
//   when recall settled after Step 1, keeping earlier cached messages byte-identical.
export type V1RecallAnchor =
  | { kind: "user-part"; messageID?: string; fallbackIndex: number }
  | { kind: "after-message"; messageID?: string; fallbackIndex: number }

// Older runtimes and tests may hand over messages whose `info` lacks the full SDK shape; only the
// fields actually used are read, defensively.
export function roleOf(message: ChatMessage): string {
  return String((message.info as { role?: unknown } | undefined)?.role ?? "")
}

export function messageIDOf(message: ChatMessage): string | undefined {
  const id = (message.info as { id?: unknown } | undefined)?.id
  return typeof id === "string" && id.length > 0 ? id : undefined
}

function sessionIDOf(message: ChatMessage): string | undefined {
  const id = (message.info as { sessionID?: unknown } | undefined)?.sessionID
  return typeof id === "string" && id.length > 0 ? id : undefined
}

function partText(part: MessagePart): string | undefined {
  if (!part || typeof part !== "object") return undefined
  const text = (part as { text?: unknown }).text
  return typeof text === "string" ? text : undefined
}

function isSyntheticOrIgnoredPart(part: MessagePart): boolean {
  if (!part || typeof part !== "object") return false
  const p = part as { synthetic?: unknown; ignored?: unknown; text?: unknown }
  if (p.synthetic === true || p.ignored === true) return true
  return typeof p.text === "string" && p.text.includes(RECALLED_MEMORY_MARKER)
}

// Extracts only real user-authored text parts — synthetic reminders, subagent callbacks, ignored
// parts, compaction parts and plugin-injected recall blocks are skipped (matching Claude Code's
// `!m.isMeta` filter so synthetic turns do not re-trigger recall).
export function extractUserQuery(message: ChatMessage): string | undefined {
  if (!Array.isArray(message.parts)) return undefined
  const text = message.parts
    .filter((part) => (part as { type?: unknown }).type === "text" && !isSyntheticOrIgnoredPart(part))
    .map((part) => partText(part) ?? "")
    .filter(Boolean)
    .join("\n")
    .trim()
  return text || undefined
}

export function getLastUserQuery(messages: readonly ChatMessage[]): TurnInfo {
  let fallbackSessionID: string | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || roleOf(message) !== "user") continue

    const sessionID = sessionIDOf(message)
    if (fallbackSessionID === undefined && sessionID) fallbackSessionID = sessionID

    const query = extractUserQuery(message)
    if (query === undefined) continue

    return {
      query,
      sessionID,
      messageID: messageIDOf(message),
      messageIndex: i,
    }
  }
  return fallbackSessionID ? { sessionID: fallbackSessionID } : {}
}

// One user turn may drive several LLM calls (tool loops); they share a turn ID so recall runs once.
export function buildTurnID(sessionID: string, turn: TurnInfo): string {
  return `${sessionID}:${turn.messageID ?? `${turn.messageIndex ?? -1}:${turn.query ?? ""}`}`
}

export function collectSurfacedMemoryKeys(messages: readonly ChatMessage[]): Set<string> {
  const keys = new Set<string>()
  for (const message of messages) {
    const role = roleOf(message)
    if ((role !== "system" && role !== "user") || !Array.isArray(message.parts)) continue
    for (const part of message.parts) {
      const text = partText(part)
      if (!text) continue
      // Legacy system prompts carried `## Recalled Memories`; current message injections carry
      // `RECALLED_MEMORY_MARKER`. Ordinary user messages mentioning the heading are ignored.
      if (role === "user" && !text.includes(RECALLED_MEMORY_MARKER)) continue
      for (const key of extractSurfacedMemoryKeys(text)) keys.add(key)
    }
  }
  return keys
}

// Tools that completed without error since the previous real user turn boundary — matches Claude
// Code's `collectRecentSuccessfulTools()`. Any tool that errored in that window is excluded so its
// troubleshooting/gotcha memories stay eligible for recall.
export function extractRecentTools(messages: readonly ChatMessage[]): string[] {
  const lastRealUser = getLastUserQuery(messages).messageIndex
  let windowStart = 0
  for (let i = (lastRealUser ?? messages.length) - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && roleOf(message) === "user" && extractUserQuery(message) !== undefined) {
      windowStart = i + 1
      break
    }
  }

  const succeeded = new Set<string>()
  const failed = new Set<string>()
  for (let i = windowStart; i < messages.length; i++) {
    const message = messages[i]
    if (!message || !Array.isArray(message.parts)) continue
    for (const part of message.parts) {
      if (!part || typeof part !== "object") continue
      const p = part as { type?: string; tool?: string; state?: { status?: string } }
      if (p.type !== "tool" || !p.tool) continue
      if (p.state?.status === "completed") succeeded.add(p.tool)
      else if (p.state?.status === "error") failed.add(p.tool)
    }
  }
  return [...succeeded].filter((tool) => !failed.has(tool))
}

// Detects the latest compaction summary message in V1 (`role: "assistant"`, `summary: true`), so
// compaction is still noticed even if a `session.compacted` event was missed.
export function latestCompactionSummaryID(messages: readonly ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || roleOf(message) !== "assistant") continue
    const info = message.info as { summary?: unknown; id?: unknown } | undefined
    if (info?.summary === true && typeof info.id === "string") return info.id
  }
  return undefined
}

export function resolveV1TailAnchor(messages: readonly ChatMessage[]): V1RecallAnchor | undefined {
  if (messages.length === 0) return undefined
  const index = messages.length - 1
  const tail = messages[index]
  if (!tail) return undefined
  const messageID = messageIDOf(tail)
  return roleOf(tail) === "user"
    ? { kind: "user-part", messageID, fallbackIndex: index }
    : { kind: "after-message", messageID, fallbackIndex: index }
}

function locateV1Anchor(messages: readonly ChatMessage[], anchor: V1RecallAnchor): number {
  if (anchor.messageID) {
    const idx = messages.findIndex((m) => messageIDOf(m) === anchor.messageID)
    if (idx >= 0) return idx
    return -1
  }
  const candidate = messages[anchor.fallbackIndex]
  if (!candidate) return -1
  if (anchor.kind === "user-part" && roleOf(candidate) !== "user") return -1
  return anchor.fallbackIndex
}

function makeSyntheticRecallPart(text: string, sessionID: string, messageID: string, suffix: string): MessagePart {
  return {
    id: `ocm-recall-part-${suffix}`,
    sessionID,
    messageID,
    type: "text",
    text,
    synthetic: true,
  } as unknown as MessagePart
}

function makeSyntheticRecallMessage(text: string, sessionID: string, suffix: string): ChatMessage {
  const messageID = `ocm-recall-msg-${suffix}`
  return {
    info: {
      id: messageID,
      sessionID,
      role: "user",
      time: { created: 0 },
    },
    parts: [makeSyntheticRecallPart(text, sessionID, messageID, suffix)],
  } as unknown as ChatMessage
}

function hasTextPart(messages: readonly ChatMessage[], text: string): boolean {
  for (const message of messages) {
    if (!Array.isArray(message.parts)) continue
    for (const part of message.parts) {
      if (partText(part) === text) return true
    }
  }
  return false
}

// Re-applies pinned recall blocks at their chronological anchor positions without mutating
// caller-owned message objects in place. Returns the updated message list and the set of pins
// whose anchor still exists (anchors lost to compaction/revert are pruned by the caller).
export function applyV1PinnedRecalls(
  messages: readonly ChatMessage[],
  pins: readonly PinnedRecall<V1RecallAnchor>[],
  sessionID: string,
): { messages: ChatMessage[]; active: Set<PinnedRecall<V1RecallAnchor>> } {
  const active = new Set<PinnedRecall<V1RecallAnchor>>()
  if (pins.length === 0) return { messages: [...messages], active }

  const userPartsByIndex = new Map<number, PinnedRecall<V1RecallAnchor>[]>()
  const afterByIndex = new Map<number, PinnedRecall<V1RecallAnchor>[]>()

  for (const pin of pins) {
    const idx = locateV1Anchor(messages, pin.anchor)
    if (idx < 0) continue
    active.add(pin)
    if (hasTextPart(messages, pin.text)) continue
    const bucket = pin.anchor.kind === "user-part" ? userPartsByIndex : afterByIndex
    const list = bucket.get(idx)
    if (list) list.push(pin)
    else bucket.set(idx, [pin])
  }

  if (userPartsByIndex.size === 0 && afterByIndex.size === 0) {
    return { messages: [...messages], active }
  }

  const out: ChatMessage[] = []
  let seq = 0
  for (let i = 0; i < messages.length; i++) {
    const original = messages[i]
    if (!original) continue
    const userPins = userPartsByIndex.get(i)
    if (userPins && userPins.length > 0) {
      const msgID = messageIDOf(original) ?? `idx-${i}`
      const extra = userPins.map((pin) => makeSyntheticRecallPart(pin.text, sessionID, msgID, `${i}-${seq++}`))
      out.push({
        ...original,
        parts: [...(Array.isArray(original.parts) ? original.parts : []), ...extra],
      })
    } else {
      out.push(original)
    }

    const afterPins = afterByIndex.get(i)
    if (afterPins && afterPins.length > 0) {
      for (const pin of afterPins) {
        out.push(makeSyntheticRecallMessage(pin.text, sessionID, `${i}-${seq++}`))
      }
    }
  }

  return { messages: out, active }
}
