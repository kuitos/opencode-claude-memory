import { truncateEntrypoint } from "../store/indexFile.js"
import type { MemoryStore } from "../store/MemoryStore.js"
import { ENTRYPOINT_NAME, MAX_ENTRYPOINT_LINES } from "../store/paths.js"
import {
  buildSearchingPastContextSection,
  FRONTMATTER_EXAMPLE,
  PERSISTENCE_SECTION,
  TRUSTING_RECALL,
  TYPES_SECTION,
  WHAT_NOT_TO_SAVE,
  WHEN_TO_ACCESS,
  WHEN_TO_ACCESS_READ_ONLY,
} from "./sections.js"

// First line of every system prompt segment this plugin injects. The messages transform uses it to
// find (and, on ignore-memory turns, strip) the plugin's own segment without guessing from headings.
export const AUTO_MEMORY_MARKER = "<!-- opencode-claude-memory -->"

// Marker inside `<system-reminder>` recall blocks injected into `messages` so ignore-memory
// stripping, deduplication and extraction guards can recognise plugin-injected recall parts.
export const RECALLED_MEMORY_MARKER = "<!-- opencode-claude-memory-recall -->"

export const RECALLED_MEMORIES_HEADING = "## Recalled Memories"

export type BuildMemorySystemPromptOptions = {
  includeIndex?: boolean
  // Frozen MEMORY.md snapshot for the current session / compaction epoch. When omitted, reads
  // `store.readIndex()` live.
  indexContent?: string
}

export function buildMemorySystemPrompt(
  store: Pick<MemoryStore, "memoryDir" | "projectDir" | "readIndex"> & { readOnly?: boolean },
  recalledMemoriesSection?: string,
  options: BuildMemorySystemPromptOptions = {},
): string {
  const includeIndex = options.includeIndex ?? true

  const howToSave = [
    "## How to save memories",
    "",
    "Saving a memory is a two-step process:",
    "",
    "**Step 1** — write the memory to its own file, named with a short kebab-case slug (e.g., `user-role.md`, `no-db-mocks-in-tests.md`), using this frontmatter format. `name` is that slug, normally the file name without `.md`:",
    "",
    ...FRONTMATTER_EXAMPLE,
    "",
    `**Step 2** — add a pointer to that file in \`${ENTRYPOINT_NAME}\`. \`${ENTRYPOINT_NAME}\` is an index, not a memory — each entry should be one line, under ~150 characters: \`- [Title](file.md) — one-line hook\`. It has no frontmatter. Never write memory content directly into \`${ENTRYPOINT_NAME}\`.`,
    "",
    `The \`memory_save\` tool does both steps in this format (pass \`title\` for the index line), so after it do not edit \`${ENTRYPOINT_NAME}\` yourself. If you ever edit \`${ENTRYPOINT_NAME}\` by hand, change only the line you mean to and never rewrite the whole file: other lines may have been written by the user.`,
    "",
    `- \`${ENTRYPOINT_NAME}\` is always loaded into your conversation context — lines after ${MAX_ENTRYPOINT_LINES} will be truncated, so keep the index concise`,
    "- Keep the name, description, and type fields in memory files up-to-date with the content",
    "- Organize memory semantically by topic, not chronologically",
    "- Update memories that turn out to be outdated or wrong, recording what you found; delete one only when the user asks you to forget it or when a corrected or merged memory replaces it",
    "- Do not write duplicate memories. First check if there is an existing memory you can update before writing a new one.",
  ].join("\n")

  // Read-only (config `readOnly`): how to read the memory, nothing about writing it.
  const readOnlyLines = [
    AUTO_MEMORY_MARKER,
    "# Auto Memory",
    "",
    `You have a persistent, file-based memory system at \`${store.memoryDir}\`, shared with Claude Code. In this session it is read-only: never create, edit or delete anything in that directory, even when the user asks you to remember or forget something — tell them memory is read-only here instead.`,
    "",
    WHEN_TO_ACCESS_READ_ONLY,
    "",
    TRUSTING_RECALL,
    "",
    ...buildSearchingPastContextSection(store.memoryDir, store.projectDir),
  ]

  const lines: string[] = store.readOnly
    ? readOnlyLines
    : [
        AUTO_MEMORY_MARKER,
        "# Auto Memory",
        "",
        `You have a persistent, file-based memory system at \`${store.memoryDir}\`. This directory already exists — write to it directly (do not run mkdir or check for its existence).`,
        "",
        "You should build up this memory system over time so that future conversations can have a complete picture of who the user is, how they'd like to collaborate with you, what behaviors to avoid or repeat, and the context behind the work the user gives you.",
        "",
        "If the user explicitly asks you to remember something, save it immediately as whichever type fits best. If they ask you to forget something, find and remove the relevant entry.",
        "",
        TYPES_SECTION,
        WHAT_NOT_TO_SAVE,
        "",
        howToSave,
        "",
        WHEN_TO_ACCESS,
        "",
        TRUSTING_RECALL,
        "",
        PERSISTENCE_SECTION,
        "",
        ...buildSearchingPastContextSection(store.memoryDir, store.projectDir),
      ]

  if (includeIndex) {
    const indexContent = options.indexContent ?? store.readIndex()
    if (indexContent.trim()) {
      const { content: truncated } = truncateEntrypoint(indexContent)
      lines.push(`## ${ENTRYPOINT_NAME}`, "", truncated)
    } else {
      lines.push(
        `## ${ENTRYPOINT_NAME}`,
        "",
        store.readOnly
          ? `${ENTRYPOINT_NAME} is currently empty.`
          : `Your ${ENTRYPOINT_NAME} is currently empty. When you save new memories, they will appear here.`,
      )
    }
  }

  if (recalledMemoriesSection?.trim()) {
    lines.push("", recalledMemoriesSection)
  }

  return lines.join("\n")
}
