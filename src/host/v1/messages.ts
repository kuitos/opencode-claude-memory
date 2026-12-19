// Pure helpers over the V1 SDK message shape passed to `experimental.chat.messages.transform`.
import { isRecalledReminderText, type MessageAdapter } from "../../recall/messages.js"
import { extractSurfacedMemoryKeys } from "../../recall/turn.js"
import type { ChatMessage, MessagePart } from "./sdk.js"

export { extractSurfacedMemoryKeys }

export type TurnInfo = {
  sessionID?: string
  query?: string
  messageID?: string
  messageIndex?: number
}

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

export function isInjectedRecallPart(part: MessagePart): boolean {
  const text = partText(part)
  return text !== undefined && isRecalledReminderText(text)
}

function isSyntheticOrIgnoredPart(part: MessagePart): boolean {
  if (!part || typeof part !== "object") return false
  const p = part as { synthetic?: unknown; ignored?: unknown }
  if (p.synthetic === true || p.ignored === true) return true
  return isInjectedRecallPart(part)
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
      // Legacy system prompts carried `## Recalled Memories`; current message injections use the
      // strict `<system-reminder>` recall envelope. Ordinary user messages are ignored.
      if (role === "user" && !isRecalledReminderText(text)) continue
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

export function createV1MessageAdapter(sessionID: string): MessageAdapter<ChatMessage> {
  return {
    roleOf,
    idOf: messageIDOf,
    textsOf(message) {
      if (!Array.isArray(message.parts)) return []
      const texts: string[] = []
      for (const part of message.parts) {
        const text = partText(part)
        if (text !== undefined) texts.push(text)
      }
      return texts
    },
    appendUserText(message, text, seq) {
      const msgID = messageIDOf(message) ?? `idx-${seq}`
      return {
        ...message,
        parts: [
          ...(Array.isArray(message.parts) ? message.parts : []),
          makeSyntheticRecallPart(text, sessionID, msgID, `${seq}`),
        ],
      }
    },
    makeUserMessage(text, seq) {
      return makeSyntheticRecallMessage(text, sessionID, `${seq}`)
    },
  }
}
