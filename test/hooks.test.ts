import { describe, expect, test } from "bun:test"
import {
  detectIgnoreMemory,
  detectResumeMemory,
  isAutoMemoryPart,
  stripAutoMemoryParts,
} from "../src/host/v1/ignore.js"
import {
  buildTurnID,
  collectSurfacedMemoryKeys,
  extractRecentTools,
  extractSurfacedMemoryKeys,
  extractUserQuery,
  getLastUserQuery,
} from "../src/host/v1/messages.js"
import { AUTO_MEMORY_MARKER, RECALLED_MEMORY_MARKER } from "../src/prompt/systemPrompt.js"
import { message, textPart, toolPart, userMessage } from "./helpers/index.js"

describe("messages helpers", () => {
  test("extractUserQuery joins text parts and ignores synthetic, ignored, and exact recall envelopes", () => {
    const recallEnvelope = `<system-reminder>\n${RECALLED_MEMORY_MARKER}\n## Recalled Memories\n\n### A (user)\nbody\n</system-reminder>`
    const msg = message("user", [
      textPart("first"),
      toolPart("grep"),
      { ...textPart("synthetic reminder"), synthetic: true } as never,
      { ...textPart("ignored text"), ignored: true } as never,
      textPart(recallEnvelope),
      textPart(`What does ${RECALLED_MEMORY_MARKER} mean?`),
      textPart("second"),
    ])
    expect(extractUserQuery(msg)).toBe(`first\nWhat does ${RECALLED_MEMORY_MARKER} mean?\nsecond`)
    expect(extractUserQuery(message("user", []))).toBeUndefined()
  })

  test("getLastUserQuery skips purely synthetic user messages while retaining sessionID fallback", () => {
    const syntheticUser = message("user", [{ ...textPart("Subagent completed."), synthetic: true } as never], {
      sessionID: "ses_1",
      id: "m4",
    })
    const messages = [
      userMessage("older", "ses_1", { id: "m1" }),
      message("assistant", [textPart("reply")], { sessionID: "ses_1" }),
      userMessage("newest", "ses_1", { id: "m3" }),
      message("assistant", [textPart("streaming")], { sessionID: "ses_1" }),
      syntheticUser,
    ]
    expect(getLastUserQuery(messages)).toEqual({
      query: "newest",
      sessionID: "ses_1",
      messageID: "m3",
      messageIndex: 2,
    })
    expect(getLastUserQuery([syntheticUser])).toEqual({ sessionID: "ses_1" })
    expect(getLastUserQuery([])).toEqual({})
  })

  test("buildTurnID prefers the message id and falls back to index + query", () => {
    expect(buildTurnID("s", { messageID: "m1", messageIndex: 3, query: "q" })).toBe("s:m1")
    expect(buildTurnID("s", { messageIndex: 3, query: "q" })).toBe("s:3:q")
    expect(buildTurnID("s", {})).toBe("s:-1:")
  })

  test("extractSurfacedMemoryKeys parses recalled headers only after the heading", () => {
    const text =
      "### Not Recalled (user)\n## Recalled Memories\n\n### Testing Approach (feedback)\nbody\n### Freeze (project)\n"
    expect([...extractSurfacedMemoryKeys(text)]).toEqual(["Testing Approach|feedback", "Freeze|project"])
    expect(extractSurfacedMemoryKeys("no section").size).toBe(0)
  })

  test("collectSurfacedMemoryKeys reads system prompts and exact recall envelopes on user messages only", () => {
    const recalled = "## Recalled Memories\n\n### A (user)\n"
    const marked = `<system-reminder>\n${RECALLED_MEMORY_MARKER}\n## Recalled Memories\n\n### B (feedback)\nbody\n</system-reminder>`
    const quotedMarker = `Explain ${RECALLED_MEMORY_MARKER}\n## Recalled Memories\n\n### C (user)\n`
    const messages = [
      message("system", [textPart(recalled)]),
      message("user", [textPart(recalled)]),
      message("user", [textPart(quotedMarker)]),
      message("user", [textPart(marked)]),
    ]
    expect([...collectSurfacedMemoryKeys(messages)]).toEqual(["A|user", "B|feedback"])
  })

  test("extractRecentTools scopes to tools since the previous real user turn and excludes errored tools", () => {
    const messages = [
      message("assistant", [toolPart("grep"), toolPart("read", "error"), toolPart("bash", "running")]),
      message("assistant", [toolPart("edit"), toolPart("grep")]),
    ]
    expect(extractRecentTools(messages)).toEqual(["grep", "edit"])

    // A tool from an earlier turn or one that succeeded then errored in the same window is excluded.
    const multiTurn = [
      userMessage("turn 1", "ses_1", { id: "u1" }),
      message("assistant", [toolPart("old_tool")], { sessionID: "ses_1" }),
      userMessage("turn 2", "ses_1", { id: "u2" }),
      message("assistant", [toolPart("grep"), toolPart("bash"), toolPart("bash", "error")], { sessionID: "ses_1" }),
      userMessage("turn 3", "ses_1", { id: "u3" }),
    ]
    expect(extractRecentTools(multiTurn)).toEqual(["grep"])
  })
})

describe("ignore helpers", () => {
  test("detects ignore-memory requests", () => {
    for (const query of [
      "Ignore memory and answer from fresh context only.",
      "please don't use the memory here",
      "Do not use your memory",
      "answer without memory",
      "skip memory for this one",
      "memory should be ignored",
    ]) {
      expect(detectIgnoreMemory(query)).toBe(true)
    }
    expect(detectIgnoreMemory("what do you remember about databases?")).toBe(false)
    expect(detectIgnoreMemory(undefined)).toBe(false)
  })

  test("detects resume-memory requests", () => {
    for (const query of ["use memory again", "ok, enable the memory", "turn memory back on", "stop ignoring memory"]) {
      expect(detectResumeMemory(query)).toBe(true)
    }
    expect(detectResumeMemory("what should I use for memory profiling?")).toBe(false)
  })

  test("recognises the plugin's own system segment by its marker, not by heading text", () => {
    expect(isAutoMemoryPart(textPart(`${AUTO_MEMORY_MARKER}\n# Auto Memory\n...`))).toBe(true)
    expect(isAutoMemoryPart(textPart("# Auto Memory\n(some other plugin)"))).toBe(false)
    expect(isAutoMemoryPart(toolPart("grep"))).toBe(false)
  })

  test("stripAutoMemoryParts removes system segments and exact recall envelopes while preserving user prose quoting markers", () => {
    const recallEnvelope = `<system-reminder>\n${RECALLED_MEMORY_MARKER}\n## Recalled Memories\n\n### A (user)\nbody\n</system-reminder>`
    const messages = [
      message("system", [textPart(`${AUTO_MEMORY_MARKER}\n# Auto Memory`)]),
      message("system", [textPart("other system"), textPart(`${AUTO_MEMORY_MARKER}\n# Auto Memory`)]),
      message("user", [textPart("hi"), textPart(recallEnvelope)]),
      message("user", [textPart(`Explain ${RECALLED_MEMORY_MARKER} and ${AUTO_MEMORY_MARKER}`)]),
      message("user", [textPart(recallEnvelope)]),
    ]
    const stripped = stripAutoMemoryParts(messages)
    expect(stripped).toHaveLength(3)
    expect(stripped[0]?.parts).toHaveLength(1)
    expect(stripped[1]?.parts).toHaveLength(1)
    expect((stripped[1]?.parts[0] as { text?: string } | undefined)?.text).toBe("hi")
    expect((stripped[2]?.parts[0] as { text?: string } | undefined)?.text).toBe(
      `Explain ${RECALLED_MEMORY_MARKER} and ${AUTO_MEMORY_MARKER}`,
    )
  })
})
