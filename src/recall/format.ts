import { RECALLED_MEMORIES_HEADING, RECALLED_MEMORY_MARKER } from "../prompt/systemPrompt.js"
import { type MemoryHeader, readMemoryBody, surfaceKey } from "../store/scan.js"

export type RecalledMemory = {
  fileName: string
  filePath: string
  name: string
  type: string
  description: string
  content: string
  ageInDays: number
}

const MAX_MEMORY_LINES = 200
const MAX_MEMORY_BYTES = 4096
// Cumulative byte budget for recalled memories within one session / compaction epoch, matching
// Claude Code's RELEVANT_MEMORIES_CONFIG.MAX_SESSION_BYTES (60 KB).
export const MAX_SESSION_RECALL_BYTES = 60 * 1024

const encoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length
}

export function memoryAgeDays(mtimeMs: number, now: number = Date.now()): number {
  return Math.max(0, Math.floor((now - mtimeMs) / (1000 * 60 * 60 * 24)))
}

export function formatMemoryFreshnessText(ageInDays: number): string {
  if (ageInDays <= 1) return ""
  return `This memory is ${ageInDays} days old. Memories are point-in-time observations, not live state — claims about code behavior or file:line citations may be outdated. Verify against current code before asserting as fact.`
}

function truncateWithMeta(content: string): { text: string; truncatedBy: "bytes" | "lines" | undefined } {
  const allLines = content.split("\n")
  const truncatedByLines = allLines.length > MAX_MEMORY_LINES
  const maxLines = truncatedByLines ? allLines.slice(0, MAX_MEMORY_LINES) : allLines
  const lineTruncated = maxLines.join("\n")
  if (encoder.encode(lineTruncated).length <= MAX_MEMORY_BYTES) {
    return { text: lineTruncated, truncatedBy: truncatedByLines ? "lines" : undefined }
  }

  const kept: string[] = []
  let usedBytes = 0

  for (const line of maxLines) {
    const candidate = kept.length === 0 ? line : `\n${line}`
    const candidateBytes = encoder.encode(candidate).length
    if (usedBytes + candidateBytes > MAX_MEMORY_BYTES) break
    kept.push(line)
    usedBytes += candidateBytes
  }

  return { text: kept.join("\n"), truncatedBy: "bytes" }
}

export function truncateMemoryContent(content: string): string {
  return truncateWithMeta(content).text
}

function truncateMemoryContentWithNotice(content: string, fileName: string): string {
  const { text, truncatedBy } = truncateWithMeta(content)
  if (!truncatedBy) return text
  const reason = truncatedBy === "bytes" ? `${MAX_MEMORY_BYTES} byte limit` : `first ${MAX_MEMORY_LINES} lines`
  return `${text}\n\n> This memory file was truncated (${reason}). Use the memory_read tool to view the complete file (${fileName}).`
}

function recalledMemoryFromHeader(header: MemoryHeader, content: string, now: number): RecalledMemory {
  return {
    fileName: header.filename,
    filePath: header.filePath,
    name: header.name,
    type: header.type,
    description: header.description,
    content: truncateMemoryContentWithNotice(content, header.filename),
    ageInDays: memoryAgeDays(header.mtimeMs, now),
  }
}

export type RecallSelectionOptions = {
  maxMemories?: number
  now?: number
}

export function recallSelectedMemories(
  headers: readonly MemoryHeader[],
  selectedFilenames: readonly string[],
  alreadySurfaced: ReadonlySet<string> = new Set(),
  options: RecallSelectionOptions = {},
): RecalledMemory[] {
  if (selectedFilenames.length === 0) return []

  const maxMemories = options.maxMemories ?? 5
  const now = options.now ?? Date.now()
  const byFilename = new Map(headers.map((header) => [header.filename, header]))
  const recalled: RecalledMemory[] = []
  const seen = new Set<string>()

  for (const filename of selectedFilenames) {
    if (seen.has(filename)) continue
    seen.add(filename)

    const header = byFilename.get(filename)
    if (!header || alreadySurfaced.has(header.filename) || alreadySurfaced.has(surfaceKey(header))) continue

    recalled.push(recalledMemoryFromHeader(header, readMemoryBody(header.filePath), now))
    if (recalled.length >= maxMemories) break
  }

  return recalled
}

function formatAgeWarning(ageInDays: number): string {
  const freshness = formatMemoryFreshnessText(ageInDays)
  return freshness ? `\n> ${freshness}\n` : ""
}

export function formatRecalledMemories(memories: readonly RecalledMemory[]): string {
  if (memories.length === 0) return ""

  const sections = memories.map((memory) => {
    const ageWarning = formatAgeWarning(memory.ageInDays)
    return `### ${memory.name} (${memory.type})${ageWarning}\n${memory.content}`
  })
  return [
    RECALLED_MEMORIES_HEADING,
    "",
    "The following memories were automatically selected as relevant to this conversation. They may be outdated — verify against current state before relying on them.",
    "",
    sections.join("\n\n"),
  ].join("\n")
}

// Wraps recalled memories as a self-contained `<system-reminder>` message block. Callers compute
// this once when a recall batch lands and pin the exact string so prompt-cache bytes stay stable
// across subsequent turns (even across midnight when `ageInDays` would otherwise change).
export function formatRecalledReminder(memories: readonly RecalledMemory[]): string {
  const body = formatRecalledMemories(memories)
  if (!body) return ""
  return `<system-reminder>\n${RECALLED_MEMORY_MARKER}\n${body}\n</system-reminder>`
}
