// Pure helpers over V2 `session.hook("context")` messages (`@opencode/ai` Message shape, structurally
// typed so no runtime SDK import is needed).
import { isRecalledReminderText, type MessageAdapter } from "../../recall/messages.js"
import { deriveIgnoredFromQueries } from "../../recall/turn.js"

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
  metadata?: unknown
}

export type V2UserTurn = {
  id: string
  query: string
  index: number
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

function isSyntheticMessage(message: V2ContextMessage): boolean {
  const meta = message.metadata
  return Boolean(meta && typeof meta === "object" && (meta as { synthetic?: unknown }).synthetic === true)
}

function isRecallPart(part: V2ContentPart): boolean {
  return part.type === "text" && typeof part.text === "string" && isRecalledReminderText(part.text)
}

function extractRealUserText(message: V2ContextMessage): string | undefined {
  if (roleOf(message) !== "user" || isSyntheticMessage(message)) return undefined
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

// Locates the latest genuine user turn in `event.messages` that was admitted via
// `session.hook("prompt")` (skipping `session.synthetic` and `metadata.synthetic` turns).
export function getLastV2UserTurn(
  messages: readonly V2ContextMessage[],
  matchPrompt: (id: string | undefined, text: string) => string | undefined,
): V2UserTurn | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || roleOf(message) !== "user") continue
    const query = extractRealUserText(message)
    if (query === undefined) continue
    const matchedID = matchPrompt(idOf(message), query)
    if (matchedID !== undefined) return { id: matchedID, query, index: i }
  }
  return undefined
}

// Replays real user messages to rebuild the session's ignore-memory preference (e.g. after a
// process restart mid-conversation).
export function deriveV2IgnoredFromHistory(messages: readonly V2ContextMessage[]): boolean {
  return deriveIgnoredFromQueries(
    messages.filter((message) => roleOf(message) === "user").map((message) => extractRealUserText(message)),
  )
}

// Tools that completed without error since the previous real user turn boundary — matches Claude
// Code's `collectRecentSuccessfulTools()`. Runs inside `session.hook("context")` when the current
// user turn is already in `messages`, so scanning between the previous real user message and the
// end covers exactly the just-finished turn.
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

export const V2_MESSAGE_ADAPTER: MessageAdapter<V2ContextMessage> = {
  roleOf,
  idOf,
  textsOf(message) {
    const texts: string[] = []
    for (const part of contentParts(message)) {
      if (part.type === "text" && typeof part.text === "string") texts.push(part.text)
    }
    return texts
  },
  fingerprintOf: fingerprintMessage,
  appendUserText(message, text) {
    return {
      ...message,
      content: [...contentParts(message), { type: "text", text }],
    }
  },
  makeUserMessage(text) {
    return { role: "user", content: [{ type: "text", text }] }
  },
}
