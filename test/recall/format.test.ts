import { afterEach, describe, expect, test } from "bun:test"
import {
  formatRecalledMemories,
  type RecalledMemory,
  recallSelectedMemories,
  truncateMemoryContent,
} from "../../src/recall/format.js"
import { cleanupTempDirs, makeStore, seedMemory, writeRawMemory } from "../helpers/index.js"

afterEach(cleanupTempDirs)

describe("recallSelectedMemories", () => {
  test("returns [] for empty selections", () => {
    const store = makeStore()
    expect(recallSelectedMemories(store.scan(), [])).toEqual([])
  })

  test("materialises selected filenames in selector order with bodies and ages", () => {
    const store = makeStore()
    writeRawMemory(
      store.memoryDir,
      "old.md",
      "---\nname: Old Memory\ndescription: Old one\ntype: user\n---\n\nOld content\n",
      new Date("2024-01-01"),
    )
    writeRawMemory(
      store.memoryDir,
      "new.md",
      "---\nname: New Memory\ndescription: New one\ntype: feedback\n---\n\nNew content\n",
      new Date(Date.now() - 3 * 86_400_000),
    )

    const result = recallSelectedMemories(store.scan(), ["old.md", "new.md"])
    expect(result.map((m) => m.fileName)).toEqual(["old.md", "new.md"])
    expect(result[0]).toMatchObject({ name: "Old Memory", type: "user", content: "Old content" })
    expect(result[0]?.ageInDays).toBeGreaterThan(300)
    expect(result[1]?.ageInDays).toBe(3)
  })

  test("filters missing, duplicate, and already surfaced selections", () => {
    const store = makeStore()
    seedMemory(store, { fileName: "surfaced", name: "Already Shown", type: "user" })
    seedMemory(store, { fileName: "fresh", name: "Fresh", type: "feedback" })

    const result = recallSelectedMemories(
      store.scan(),
      ["missing.md", "surfaced.md", "fresh.md", "fresh.md"],
      new Set(["Already Shown|user"]),
    )
    expect(result.map((m) => m.fileName)).toEqual(["fresh.md"])
  })

  test("caps the number of recalled memories", () => {
    const store = makeStore()
    for (let i = 0; i < 10; i++) seedMemory(store, { fileName: `mem_${i}`, name: `Memory ${i}` })
    const selected = Array.from({ length: 10 }, (_, i) => `mem_${i}.md`)
    expect(recallSelectedMemories(store.scan(), selected)).toHaveLength(5)
    expect(
      recallSelectedMemories(store.scan(), selected, new Set(), { maxMemories: 2 }).map((m) => m.fileName),
    ).toEqual(["mem_0.md", "mem_1.md"])
  })

  test("uses the file name and default type when frontmatter is absent", () => {
    const store = makeStore()
    writeRawMemory(store.memoryDir, "plain_note.md", "Just plain text, no frontmatter\n")
    const result = recallSelectedMemories(store.scan(), ["plain_note.md"])
    expect(result[0]).toMatchObject({ name: "plain_note", type: "user", content: "Just plain text, no frontmatter" })
  })

  test("recalls nested memories by their relative path", () => {
    const store = makeStore()
    seedMemory(store, { fileName: "team/conventions", name: "Conventions", content: "Use PRs" })
    const result = recallSelectedMemories(store.scan(), ["team/conventions.md"])
    expect(result[0]).toMatchObject({ fileName: "team/conventions.md", content: "Use PRs" })
  })

  test("appends a truncation notice when a recalled memory exceeds line or byte limits", () => {
    const store = makeStore()
    const longBody = Array.from({ length: 250 }, (_, i) => `line ${i}`).join("\n")
    seedMemory(store, { fileName: "long_note", name: "Long Note", content: longBody })
    const result = recallSelectedMemories(store.scan(), ["long_note.md"])
    expect(result[0]?.content).toContain("This memory file was truncated (first 200 lines)")
    expect(result[0]?.content).toContain("memory_read")

    // Single oversized CJK paragraph still surfaces a UTF-8-safe preview before the notice.
    seedMemory(store, { fileName: "wide_cjk", name: "Wide CJK", content: "汉".repeat(1500) })
    const wide = recallSelectedMemories(store.scan(), ["wide_cjk.md"])
    const wideContent = wide[0]?.content ?? ""
    expect(wideContent.startsWith("汉".repeat(1365))).toBe(true)
    expect(wideContent).toContain("This memory file was truncated (4096 byte limit)")
    expect(wideContent).toContain("wide_cjk.md")
  })
})

describe("truncateMemoryContent", () => {
  test("caps lines and bytes, snapping normal multi-line content to a line boundary", () => {
    const manyLines = Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n")
    expect(truncateMemoryContent(manyLines).split("\n")).toHaveLength(200)
    const wide = Array.from({ length: 10 }, () => "x".repeat(1000)).join("\n")
    const truncatedWide = truncateMemoryContent(wide)
    expect(new TextEncoder().encode(truncatedWide).length).toBeLessThanOrEqual(4096)
    expect(truncatedWide.split("\n")).toHaveLength(4)
  })

  test("keeps a UTF-8 and surrogate-pair-safe prefix for oversized single lines and short heading + long paragraph", () => {
    const encoder = new TextEncoder()
    expect(truncateMemoryContent("a".repeat(5000))).toBe("a".repeat(4096))

    // 3-byte CJK: 1365 * 3 = 4095 bytes
    const cjk = truncateMemoryContent("汉".repeat(1500))
    expect(cjk).toBe("汉".repeat(1365))
    expect(encoder.encode(cjk).length).toBe(4095)

    // 4-byte emoji (UTF-16 surrogate pair) straddling the 4096-byte boundary
    const mixed = truncateMemoryContent(`${"a".repeat(4093)}🚀`)
    expect(mixed).toBe("a".repeat(4093))
    expect(mixed.isWellFormed()).toBe(true)

    // Short heading + oversized paragraph falls back to byte prefix instead of dropping >99% of budget
    const headingAndParagraph = truncateMemoryContent(`# Heading\n\n${"汉".repeat(1500)}`)
    expect(headingAndParagraph).toBe(`# Heading\n\n${"汉".repeat(1361)}`)
    expect(encoder.encode(headingAndParagraph).length).toBe(4094)

    // Exact LF/CRLF boundaries leave no dangling trailing `\r`
    expect(truncateMemoryContent(`line1\r\n${"a".repeat(4088)}\r\nline3`)).toBe(`line1\r\n${"a".repeat(4088)}`)
    expect(truncateMemoryContent(`${"a".repeat(2500)}\r\n${"b".repeat(2000)}`)).toBe("a".repeat(2500))
  })
})

describe("formatRecalledMemories", () => {
  const memory = (over: Partial<RecalledMemory>): RecalledMemory => ({
    fileName: "test.md",
    filePath: "/tmp/memory/test.md",
    name: "Test Memory",
    type: "user",
    description: "A test",
    content: "Hello world",
    ageInDays: 0,
    ...over,
  })

  test("returns empty string for no memories", () => {
    expect(formatRecalledMemories([])).toBe("")
  })

  test("formats headers, bodies and age warnings", () => {
    const result = formatRecalledMemories([
      memory({}),
      memory({ name: "Old", type: "project", content: "Old content", ageInDays: 5 }),
    ])
    expect(result).toContain("## Recalled Memories")
    expect(result).toContain("automatically selected as relevant")
    expect(result).toContain("### Test Memory (user)\nHello world")
    expect(result).toContain("### Old (project)")
    expect(result).toContain("5 days old")
    expect(result).toContain("point-in-time observations")
    expect(formatRecalledMemories([memory({ ageInDays: 1 })])).not.toContain("days old")
  })
})
