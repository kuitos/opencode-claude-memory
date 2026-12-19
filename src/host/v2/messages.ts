// Pure helpers over V2 `session.hook("context")` messages (`@opencode/ai` Message shape, structurally
// typed so no runtime SDK import is needed).
import { RECALLED_MEMORY_MARKER } from "../../prompt/systemPrompt.js"
import type { PinnedRecall } from "../../recall/RecallCoordinator.js"
import { deriveIgnoredFromQueries, extractSurfacedMemoryKeys } from "../../recall/turn.js"

export type V2ContentPart = {
  type?: unknown
  text?: unknown
  id?: unknown
  name?: unknown
  result?: { type?: unknown }
}

export type V2ContextMessage = {
  id?: unknown
  role?: unknown
  content?: unknown
}

export type V2RecallAnchor = {
  kind: "user-part" | "after-message"
  messageID?: string
  index: number
  role: string
  fingerprint: string
}

function roleOf(message: V2ContextMessage): string {
  return typeof message.role === "string" ? message.role : ""
}

function idOf(message: V2ContextMessage): string | undefined {
  return typeof message.id === "string" && message.id.length > 0 ? message.id : undefined
}

function contentParts(message: V2ContextMessage): V2ContentPart[] {
  return Array.isArray(message.content) ? (message.content as V2ContentPart[]) : []
}

function isRecallPart(part: V2ContentPart): boolean {
  return part.type === "text" && typeof part.text === "string" && part.text.includes(RECALLED_MEMORY_MARKER)
}

function extractRealUserText(message: V2ContextMessage): string | undefined {
  if (roleOf(message) !== "user") return undefined
  const text = contentParts(message)
    .filter((part) => part.type === "text" && typeof part.text === "string" && !isRecallPart(part))
    .map((part) => part.text as string)
    .join("\n")
    .trim()
  return text || undefined
}

function fingerprintMessage(message: V2ContextMessage): string {
  const parts = contentParts(message)
  const bits: string[] = [roleOf(message)]
  for (const part of parts) {
    if (isRecallPart(part)) continue
    if (part.type === "text" && typeof part.text === "string") {
      bits.push(`t:${part.text.slice(0, 64)}`)
    } else if (part.type === "tool-call" && typeof part.id === "string") {
      bits.push(`c:${part.id}`)
    } else if (part.type === "tool-result" && typeof part.id === "string") {
      bits.push(`r:${part.id}`)
    }
    if (bits.length >= 4) break
  }
  return bits.join("|")
}

// Replays real user messages to rebuild the session's ignore-memory preference (e.g. after a
// process restart mid-conversation).
export function deriveV2IgnoredFromHistory(messages: readonly V2ContextMessage[]): boolean {
  return deriveIgnoredFromQueries(
    messages.filter((message) => roleOf(message) === "user").map((message) => extractRealUserText(message)),
  )
}

export function collectV2SurfacedMemoryKeys(messages: readonly V2ContextMessage[]): Set<string> {
  const keys = new Set<string>()
  for (const message of messages) {
    if (roleOf(message) !== "user") continue
    for (const part of contentParts(message)) {
      if (!isRecallPart(part)) continue
      for (const key of extractSurfacedMemoryKeys(part.text as string)) keys.add(key)
    }
  }
  return keys
}

// Tools that completed without error since the previous real user turn boundary — matches Claude
// Code's `collectRecentSuccessfulTools()`. Any tool that errored in that window is excluded.
export function extractV2RecentTools(messages: readonly V2ContextMessage[]): string[] {
  let lastRealUser = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && extractRealUserText(message) !== undefined) {
      lastRealUser = i
      break
    }
  }

  let windowStart = 0
  const searchEnd = lastRealUser >= 0 ? lastRealUser - 1 : messages.length - 1
  for (let i = searchEnd; i >= 0; i--) {
    const message = messages[i]
    if (message && extractRealUserText(message) !== undefined) {
      windowStart = i + 1
      break
    }
  }

  const callIdToName = new Map<string, string>()
  const resultByCallId = new Map<string, boolean>()

  for (let i = windowStart; i < messages.length; i++) {
    const message = messages[i]
    if (!message) continue
    const role = roleOf(message)
    for (const part of contentParts(message)) {
      if (
        role === "assistant" &&
        part.type === "tool-call" &&
        typeof part.id === "string" &&
        typeof part.name === "string"
      ) {
        callIdToName.set(part.id, part.name)
      } else if (role === "tool" && part.type === "tool-result" && typeof part.id === "string") {
        resultByCallId.set(part.id, part.result?.type === "error")
      }
    }
  }

  const succeeded = new Set<string>()
  const failed = new Set<string>()
  for (const [id, name] of callIdToName) {
    const errored = resultByCallId.get(id)
    if (errored === undefined) continue
    if (errored) failed.add(name)
    else succeeded.add(name)
  }
  return [...succeeded].filter((tool) => !failed.has(tool))
}

// Removes any plugin-injected recall parts from `messages` in place (used when memory is ignored).
export function stripV2RecallParts(messages: V2ContextMessage[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || roleOf(message) !== "user" || !Array.isArray(message.content)) continue
    const parts = contentParts(message)
    const filtered = parts.filter((part) => !isRecallPart(part))
    if (filtered.length === parts.length) continue
    if (filtered.length === 0) {
      messages.splice(i, 1)
    } else {
      messages[i] = { ...message, content: filtered }
    }
  }
}

export function resolveV2TailAnchor(messages: readonly V2ContextMessage[]): V2RecallAnchor | undefined {
  if (messages.length === 0) return undefined
  const index = messages.length - 1
  const tail = messages[index]
  if (!tail) return undefined
  const role = roleOf(tail)
  return {
    kind: role === "user" ? "user-part" : "after-message",
    messageID: idOf(tail),
    index,
    role,
    fingerprint: fingerprintMessage(tail),
  }
}

function locateV2Anchor(messages: readonly V2ContextMessage[], anchor: V2RecallAnchor): number {
  if (anchor.messageID) {
    const idx = messages.findIndex((m) => idOf(m) === anchor.messageID)
    return idx >= 0 ? idx : -1
  }
  const candidate = messages[anchor.index]
  if (!candidate) return -1
  if (roleOf(candidate) !== anchor.role) return -1
  if (fingerprintMessage(candidate) !== anchor.fingerprint) return -1
  return anchor.index
}

function hasTextContent(messages: readonly V2ContextMessage[], text: string): boolean {
  for (const message of messages) {
    for (const part of contentParts(message)) {
      if (part.type === "text" && part.text === text) return true
    }
  }
  return false
}

// Re-applies pinned recall blocks onto `event.messages` in place at their chronological anchor
// positions. Replaces modified user message entries with shallow copies so original `content`
// arrays are not mutated in place. Returns the set of pins whose anchor still exists.
export function applyV2PinnedRecalls(
  messages: V2ContextMessage[],
  pins: readonly PinnedRecall<V2RecallAnchor>[],
): Set<PinnedRecall<V2RecallAnchor>> {
  const active = new Set<PinnedRecall<V2RecallAnchor>>()
  if (pins.length === 0) return active

  const userPartsByIndex = new Map<number, PinnedRecall<V2RecallAnchor>[]>()
  const afterByIndex = new Map<number, PinnedRecall<V2RecallAnchor>[]>()

  for (const pin of pins) {
    const idx = locateV2Anchor(messages, pin.anchor)
    if (idx < 0) continue
    active.add(pin)
    if (hasTextContent(messages, pin.text)) continue
    const bucket = pin.anchor.kind === "user-part" ? userPartsByIndex : afterByIndex
    const list = bucket.get(idx)
    if (list) list.push(pin)
    else bucket.set(idx, [pin])
  }

  if (userPartsByIndex.size === 0 && afterByIndex.size === 0) return active

  const rebuilt: V2ContextMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    const original = messages[i]
    if (!original) continue
    const userPins = userPartsByIndex.get(i)
    if (userPins && userPins.length > 0) {
      rebuilt.push({
        ...original,
        content: [...contentParts(original), ...userPins.map((pin) => ({ type: "text", text: pin.text }))],
      })
    } else {
      rebuilt.push(original)
    }

    const afterPins = afterByIndex.get(i)
    if (afterPins && afterPins.length > 0) {
      for (const pin of afterPins) {
        rebuilt.push({ role: "user", content: [{ type: "text", text: pin.text }] })
      }
    }
  }

  messages.splice(0, messages.length, ...rebuilt)
  return active
}
