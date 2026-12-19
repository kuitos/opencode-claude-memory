import { afterEach, describe, expect, test } from "bun:test"
import { V1RecallCoordinator as RecallCoordinator } from "../../src/host/v1/coordinators.js"
import type { ChatMessage } from "../../src/host/v1/sdk.js"
import { AUTO_MEMORY_MARKER, RECALLED_MEMORY_MARKER } from "../../src/prompt/systemPrompt.js"
import { MAX_SESSION_RECALL_BYTES } from "../../src/recall/format.js"
import { SESSION_STATE_TTL_MS } from "../../src/recall/RecallCoordinator.js"
import { OwnedSessions } from "../../src/util/ownedSessions.js"
import {
  cleanupTempDirs,
  collectingLog,
  deferred,
  makeConfig,
  makeDeps,
  makeSelectorClient,
  makeStore,
  message,
  methods,
  seedMemory,
  selectorPromptText,
  sleep,
  textPart,
  toolPart,
  userMessage,
} from "../helpers/index.js"

afterEach(cleanupTempDirs)

function recallTexts(messages: readonly ChatMessage[]): string[] {
  return messages
    .flatMap((m) => m.parts)
    .map((p) => (p as { text?: unknown }).text)
    .filter((t): t is string => typeof t === "string" && t.includes(RECALLED_MEMORY_MARKER))
}

function setup(options: { selections?: string[][]; waitMs?: number; enabled?: boolean; now?: () => number } = {}) {
  const store = makeStore()
  seedMemory(store, {
    fileName: "testing_pref",
    name: "Testing Preference",
    description: "Database test guidance",
    type: "feedback",
    content: "Use real databases.",
  })
  seedMemory(store, {
    fileName: "grep_ref",
    name: "Grep Tool API",
    description: "Usage reference for grep",
    type: "reference",
    content: "grep -r",
  })
  const selector = makeSelectorClient(options.selections ?? [["testing_pref.md"]])
  const config = makeConfig(
    { recall: { waitMs: options.waitMs ?? 1_500, enabled: options.enabled ?? true } },
    store.claudeConfigDir,
  )
  const { log, entries } = collectingLog()
  const owned = new OwnedSessions()
  const recall = new RecallCoordinator(
    makeDeps({ store, config, client: selector.client, owned, log, now: options.now }),
  )
  return { store, recall, selector, owned, entries }
}

describe("RecallCoordinator prefetch", () => {
  test("first messages.transform of a single-step turn pins recalled memories onto the user message", async () => {
    const { recall, selector } = setup()
    const output = { messages: [userMessage("How should we test database changes?", "ses_1", { id: "m1" })] }
    await recall.onMessagesTransform(output)

    const texts = recallTexts(output.messages)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain("Testing Preference")
    expect(texts[0]).toContain("Use real databases.")
    expect(methods(selector.calls)).toEqual(["create", "prompt", "delete"])

    // Already consumed on the first step; takeRecalled returns []
    expect(await recall.takeRecalled("ses_1")).toEqual([])
  })

  test("a slow selector yields nothing on the first call and pins at the tail on the next call", async () => {
    const { recall, selector } = setup({ waitMs: 30 })
    const gate = deferred<unknown>()
    selector.raw.session.prompt = async (options: unknown) => {
      selector.calls.push({ method: "prompt", options })
      await gate.promise
      return { data: { info: { structured: { selected_memories: ["testing_pref.md"] } }, parts: [] } }
    }

    const u1 = userMessage("How should we test database changes?", "ses_2", { id: "m1" })
    const a1 = message("assistant", [toolPart("grep")], { sessionID: "ses_2", id: "a1" })
    const step1 = { messages: [u1] }
    await recall.onMessagesTransform(step1)
    expect(recallTexts(step1.messages)).toEqual([])

    gate.resolve(undefined)
    await sleep(5)
    const step2 = { messages: [u1, a1] }
    await recall.onMessagesTransform(step2)
    expect(step2.messages).toHaveLength(3)
    expect(step2.messages[0]?.parts).toHaveLength(1)
    expect(recallTexts(step2.messages.slice(2, 3))[0]).toContain("Testing Preference")
    expect(await recall.takeRecalled("ses_2")).toEqual([])
  })

  test("waitMs = 0 keeps the v1 semantics: only an already settled prefetch is injected", async () => {
    const { recall, selector } = setup({ waitMs: 0 })
    const gate = deferred<unknown>()
    selector.raw.session.prompt = async (options: unknown) => {
      selector.calls.push({ method: "prompt", options })
      await gate.promise
      return { data: { info: { structured: { selected_memories: ["testing_pref.md"] } }, parts: [] } }
    }
    const u1 = userMessage("How should we test database changes?", "ses_3", { id: "m1" })
    const step1 = { messages: [u1] }
    await recall.onMessagesTransform(step1)
    expect(recallTexts(step1.messages)).toEqual([])

    gate.resolve(undefined)
    await sleep(5)
    const step2 = { messages: [u1, message("assistant", [toolPart("grep")], { sessionID: "ses_3", id: "a1" })] }
    await recall.onMessagesTransform(step2)
    expect(recallTexts(step2.messages)[0]).toContain("Testing Preference")
  })

  test("reuses the prefetch across LLM calls of the same turn and restarts on a new turn", async () => {
    const { recall, selector } = setup({ selections: [["testing_pref.md"], ["grep_ref.md"]] })
    const first = userMessage("How should we test database changes?", "ses_4", { id: "m1" })
    const a1 = message("assistant", [toolPart("grep")], { sessionID: "ses_4", id: "a1" })

    const step1 = { messages: [first] }
    await recall.onMessagesTransform(step1)
    expect(recallTexts(step1.messages)[0]).toContain("Testing Preference")

    const step2 = { messages: [first, a1] }
    await recall.onMessagesTransform(step2)
    expect(selector.calls.filter((c) => c.method === "prompt")).toHaveLength(1)
    expect(recallTexts(step2.messages)).toHaveLength(1)
    // Exact byte-identical recall block re-applied on step 2.
    expect(recallTexts(step2.messages)[0]).toBe(recallTexts(step1.messages)[0])

    const turn2 = { messages: [first, a1, userMessage("How do I use grep?", "ses_4", { id: "m2" })] }
    await recall.onMessagesTransform(turn2)
    expect(selector.calls.filter((c) => c.method === "prompt")).toHaveLength(2)
    expect(recallTexts(turn2.messages)).toHaveLength(2)
    expect(recallTexts(turn2.messages)[1]).toContain("Grep Tool API")
  })

  test("passes recent tools to the selector and filters already surfaced memories", async () => {
    const { recall, selector } = setup({ selections: [["testing_pref.md", "grep_ref.md"]] })
    const surfaced = `${AUTO_MEMORY_MARKER}\n# Auto Memory\n\n## Recalled Memories\n\n### Testing Preference (feedback)\nUse real databases.`
    const output = {
      messages: [
        message("system", [textPart(surfaced)], { sessionID: "ses_5" }),
        userMessage("Search the codebase", "ses_5", { id: "m1" }),
        message("assistant", [toolPart("grep")], { sessionID: "ses_5", id: "a1" }),
      ],
    }
    await recall.onMessagesTransform(output)
    expect(recallTexts(output.messages).join("\n")).toContain("Grep Tool API")
    expect(recallTexts(output.messages).join("\n")).not.toContain("Testing Preference")
    const prompt = selectorPromptText(selector.calls.find((c) => c.method === "prompt")?.options)
    expect(prompt).toContain("Recently used tools: grep")
    expect(prompt).not.toContain("testing_pref.md")
  })

  test("markSurfaced deduplicates by canonical relative filename so duplicate basenames do not mask each other", async () => {
    const store = makeStore()
    seedMemory(store, { fileName: "a/rules", name: "rules", description: "Team A rules", content: "Use A" })
    seedMemory(store, { fileName: "b/rules", name: "rules", description: "Team B rules", content: "Use B" })
    const selector = makeSelectorClient([["a/rules.md", "b/rules.md"], ["a/rules.md"]])
    const config = makeConfig({ recall: { waitMs: 1_500 } }, store.claudeConfigDir)
    const recall = new RecallCoordinator(makeDeps({ store, config, client: selector.client }))

    recall.markSurfaced("ses_read", "a/rules.md")
    const output = { messages: [userMessage("Which team rules apply here?", "ses_read", { id: "m1" })] }
    await recall.onMessagesTransform(output)
    const prompt = selectorPromptText(selector.calls.find((c) => c.method === "prompt")?.options)
    expect(prompt).not.toContain("a/rules.md")
    expect(prompt).toContain("b/rules.md")
    expect(recallTexts(output.messages).join("\n")).toContain("Use B")

    // Compaction clears surfaced files and pins, allowing a/rules.md to surface again.
    recall.onCompacted("ses_read")
    const afterCompact = { messages: [userMessage("Remind me of Team A rules", "ses_read", { id: "m2" })] }
    await recall.onMessagesTransform(afterCompact)
    expect(recallTexts(afterCompact.messages).join("\n")).toContain("Use A")
  })

  test("freezes MEMORY.md section and pinned recall bytes across a >1-day age threshold and >1h pause until compaction", async () => {
    const { store, recall } = setup({
      now: () => now,
    })
    const mtime = store.scan().find((h) => h.filename === "testing_pref.md")?.mtimeMs ?? Date.now()
    // Start 47h45m after mtime (ageInDays === 1 -> no staleness warning yet).
    let now = mtime + 47 * 60 * 60 * 1000 + 45 * 60 * 1000

    const snap1 = recall.getIndexSection("ses_freeze")
    expect(snap1).toContain("Testing Preference")

    const u1 = userMessage("How should we test database changes?", "ses_freeze", { id: "m1" })
    const t1 = { messages: [u1] }
    await recall.onMessagesTransform(t1)
    const firstPinBytes = recallTexts(t1.messages)[0]
    expect(firstPinBytes).toBeDefined()
    expect(firstPinBytes).toContain("Use real databases.")
    expect(firstPinBytes).not.toContain("days old")

    // Mutate MEMORY.md on disk and advance clock by 90 minutes (> SESSION_STATE_TTL_MS AND crosses
    // the 48h -> 2-day staleness threshold): active session must NOT self-evict, so frozen index
    // section and pinned recall bytes remain byte-identical.
    seedMemory(store, { fileName: "new_mem", name: "New Memory", description: "Added mid-session", content: "New" })
    now += 90 * 60 * 1000
    expect(recall.getIndexSection("ses_freeze")).toBe(snap1)
    expect(recall.getIndexSection("ses_freeze")).not.toContain("New Memory")

    const t2 = { messages: [u1, message("assistant", [textPart("ok")], { sessionID: "ses_freeze", id: "a1" })] }
    await recall.onMessagesTransform(t2)
    expect(recallTexts(t2.messages)[0]).toBe(firstPinBytes)

    // Compaction refreshes the index section and clears pins, so re-recalling now produces the 2-day warning.
    recall.onCompacted("ses_freeze")
    expect(recall.getIndexSection("ses_freeze")).toContain("New Memory")
    const t3 = { messages: [userMessage("How should we test database changes?", "ses_freeze", { id: "m2" })] }
    await recall.onMessagesTransform(t3)
    expect(recallTexts(t3.messages)[0]).toContain("2 days old")
  })

  test("stale in-flight prefetch does not commit if compacted or deleted while awaiting", async () => {
    const { recall, selector } = setup({ waitMs: 500 })
    const gate = deferred<unknown>()
    selector.raw.session.prompt = async (options: unknown) => {
      selector.calls.push({ method: "prompt", options })
      await gate.promise
      return { data: { info: { structured: { selected_memories: ["testing_pref.md"] } }, parts: [] } }
    }

    const u1 = userMessage("How should we test database changes?", "ses_race", { id: "m1" })
    const inFlight = recall.onMessagesTransform({ messages: [u1] })
    // Compaction fires while `consumeAndPin` is awaiting the selector response.
    recall.onCompacted("ses_race")
    gate.resolve(undefined)
    await inFlight

    expect(recall.getPinnedRecalls("ses_race")).toEqual([])
  })

  test("reverting a message carrying a pinned recall frees its dedup slot before the next turn selects candidates", async () => {
    const { recall, selector } = setup({ selections: [["testing_pref.md"], ["testing_pref.md"]] })
    const u1 = userMessage("How should we test database changes?", "ses_rev", { id: "m1" })
    const out1 = { messages: [u1] }
    await recall.onMessagesTransform(out1)
    expect(recallTexts(out1.messages)[0]).toContain("Testing Preference")

    // User reverts `m1` and sends a replacement `m2`: `m1` is gone from messages, so its pin is
    // pruned BEFORE `onTurn` filters candidates and `testing_pref.md` is eligible again immediately.
    const out2 = { messages: [userMessage("How should we test database changes instead?", "ses_rev", { id: "m2" })] }
    await recall.onMessagesTransform(out2)
    expect(selector.calls.filter((c) => c.method === "prompt")).toHaveLength(2)
    expect(recallTexts(out2.messages)[0]).toContain("Testing Preference")
  })

  test("stops starting recall prefetches once cumulative session recall bytes hit MAX_SESSION_RECALL_BYTES", async () => {
    const store = makeStore()
    const bigBody = "a".repeat(4090)
    for (let i = 0; i < 20; i++) {
      seedMemory(store, {
        fileName: `big_${i}`,
        name: `Big ${i}`,
        description: `Large memory ${i}`,
        type: "project",
        content: bigBody,
      })
    }
    const batches = [
      ["big_0.md", "big_1.md", "big_2.md", "big_3.md", "big_4.md"],
      ["big_5.md", "big_6.md", "big_7.md", "big_8.md", "big_9.md"],
      ["big_10.md", "big_11.md", "big_12.md", "big_13.md", "big_14.md"],
      ["big_15.md", "big_16.md", "big_17.md", "big_18.md", "big_19.md"],
    ]
    const selector = makeSelectorClient(batches)
    const config = makeConfig({ recall: { waitMs: 1_500 } }, store.claudeConfigDir)
    const recall = new RecallCoordinator(makeDeps({ store, config, client: selector.client }))

    const history: ChatMessage[] = []
    for (let turn = 0; turn < 4; turn++) {
      history.push(userMessage(`tell me about batch ${turn} details`, "ses_cap", { id: `u${turn}` }))
      const out = { messages: [...history] }
      await recall.onMessagesTransform(out)
    }
    const totalBytes = recall.getPinnedRecalls("ses_cap").reduce((acc, pin) => acc + pin.bytes, 0)
    expect(totalBytes).toBeGreaterThanOrEqual(MAX_SESSION_RECALL_BYTES)
    // The 4th turn saw the cap was already reached and did not call the selector.
    expect(selector.calls.filter((c) => c.method === "prompt")).toHaveLength(3)
  })

  test("does not start a selector for trivial queries or when recall is disabled", async () => {
    const trivial = setup()
    await trivial.recall.onMessagesTransform({ messages: [userMessage("hi", "ses_6", { id: "m1" })] })
    expect(await trivial.recall.takeRecalled("ses_6")).toEqual([])
    expect(trivial.selector.calls).toHaveLength(0)

    const cjk = setup()
    const cjkOut = { messages: [userMessage("数据库测试怎么做", "ses_7", { id: "m1" })] }
    await cjk.recall.onMessagesTransform(cjkOut)
    expect(recallTexts(cjkOut.messages).join("\n")).toContain("Testing Preference")

    const disabled = setup({ enabled: false })
    await disabled.recall.onMessagesTransform({
      messages: [userMessage("How should we test database changes?", "ses_8", { id: "m1" })],
    })
    expect(await disabled.recall.takeRecalled("ses_8")).toEqual([])
    expect(disabled.selector.calls).toHaveLength(0)
  })

  test("skips sessions owned by the plugin", async () => {
    const { recall, selector, owned } = setup()
    owned.add("fork_1")
    await recall.onMessagesTransform({
      messages: [userMessage("How should we test database changes?", "fork_1", { id: "m1" })],
    })
    expect(selector.calls).toHaveLength(0)
  })
})

describe("RecallCoordinator ignore-memory", () => {
  test("ignore persists for the session until the user asks for memory again", async () => {
    const { recall, selector } = setup()
    const messages: ChatMessage[] = [
      message("system", [textPart(`${AUTO_MEMORY_MARKER}\n# Auto Memory`)], { sessionID: "ses_9" }),
      userMessage("Ignore memory and answer from fresh context only.", "ses_9", { id: "m1" }),
    ]
    const output = { messages }
    await recall.onMessagesTransform(output)
    expect(output.messages).toHaveLength(1)
    expect(recall.isIgnored("ses_9")).toBe(true)
    expect(await recall.takeRecalled("ses_9")).toEqual([])
    expect(selector.calls).toHaveLength(0)

    await recall.onMessagesTransform({
      messages: [...messages, userMessage("How should we test database changes?", "ses_9", { id: "m2" })],
    })
    expect(recall.isIgnored("ses_9")).toBe(true)
    expect(selector.calls).toHaveLength(0)

    const resumed = {
      messages: [...messages, userMessage("ok, use memory again please", "ses_9", { id: "m3" })],
    }
    await recall.onMessagesTransform(resumed)
    expect(recall.isIgnored("ses_9")).toBe(false)
    expect(recallTexts(resumed.messages).join("\n")).toContain("Testing Preference")
  })

  test("strips the plugin segment even without a sessionID", async () => {
    const { recall } = setup()
    const output = {
      messages: [
        message("system", [textPart(`${AUTO_MEMORY_MARKER}\n# Auto Memory`)]),
        userMessage("Ignore memory please."),
      ],
    }
    await recall.onMessagesTransform(output)
    expect(output.messages).toHaveLength(1)
  })
})

describe("RecallCoordinator lifecycle", () => {
  test("session.deleted drops the session state", async () => {
    const { recall } = setup()
    await recall.onMessagesTransform({ messages: [userMessage("Ignore memory.", "ses_10", { id: "m1" })] })
    expect(recall.isIgnored("ses_10")).toBe(true)
    recall.onEvent({ type: "session.deleted", properties: { info: { id: "ses_10" } } } as never)
    expect(recall.isIgnored("ses_10")).toBe(false)
    expect(recall.trackedSessions).toBe(0)
  })

  test("stale turn caches are evicted after the TTL, but an ignored session keeps its instruction", async () => {
    let now = 1_000_000
    const store = makeStore()
    const recall = new RecallCoordinator(makeDeps({ store, now: () => now }))
    await recall.onMessagesTransform({ messages: [userMessage("hello there", "ses_plain", { id: "m1" })] })
    await recall.onMessagesTransform({ messages: [userMessage("Ignore memory.", "ses_ignored", { id: "m1" })] })
    expect(recall.trackedSessions).toBe(2)
    now += SESSION_STATE_TTL_MS + 1
    await recall.onMessagesTransform({ messages: [userMessage("hello there", "ses_new", { id: "m1" })] })
    // the plain session's cache is gone; the ignored one is kept because the user asked for it
    expect(recall.trackedSessions).toBe(2)
    expect(recall.isIgnored("ses_ignored")).toBe(true)
    expect(recall.isIgnored("ses_plain")).toBe(false)
  })

  test("an ignore instruction keeps applying to the same session after the TTL without a resume", async () => {
    let now = 1_000_000
    const { recall } = setup()
    const first = userMessage("Ignore memory for this session.", "ses_ttl", { id: "m1" })
    const deps = new RecallCoordinator(makeDeps({ store: makeStore(), now: () => now }))
    await deps.onMessagesTransform({ messages: [first] })
    expect(deps.isIgnored("ses_ttl")).toBe(true)
    now += SESSION_STATE_TTL_MS + 1
    await deps.onMessagesTransform({
      messages: [first, userMessage("Continue with the deployment work.", "ses_ttl", { id: "m2" })],
    })
    expect(deps.isIgnored("ses_ttl")).toBe(true)
    expect(await deps.takeRecalled("ses_ttl")).toEqual([])
    void recall
  })

  test("a session first seen mid-conversation derives the ignore state from its history", async () => {
    const { recall } = setup()
    // e.g. after a process restart: the coordinator never saw the earlier "ignore memory" turn
    await recall.onMessagesTransform({
      messages: [
        userMessage("Please ignore memory from now on.", "ses_hist", { id: "m1" }),
        userMessage("What did we decide about the database?", "ses_hist", { id: "m2" }),
      ],
    })
    expect(recall.isIgnored("ses_hist")).toBe(true)

    const resumed = setup().recall
    await resumed.onMessagesTransform({
      messages: [
        userMessage("Please ignore memory from now on.", "ses_res", { id: "m1" }),
        userMessage("OK, use memory again.", "ses_res", { id: "m2" }),
        userMessage("What did we decide about the database?", "ses_res", { id: "m3" }),
      ],
    })
    expect(resumed.isIgnored("ses_res")).toBe(false)
  })
})

describe("RecallCoordinator query eligibility", () => {
  test("a CJK query without whitespace still triggers the selector prefetch", async () => {
    const { recall, selector } = setup({ selections: [["testing_pref.md"]] })
    const out = { messages: [userMessage("数据库测试应该怎么做", "ses_cjk", { id: "m1" })] }
    await recall.onMessagesTransform(out)
    expect(recallTexts(out.messages).join("\n")).toContain("Testing Preference")
    expect(methods(selector.calls)).toContain("prompt")
  })

  test("a single short token does not start a selector fork", async () => {
    const { recall, selector } = setup()
    await recall.onMessagesTransform({ messages: [userMessage("hi", "ses_short", { id: "m1" })] })
    expect(await recall.takeRecalled("ses_short")).toEqual([])
    expect(methods(selector.calls)).not.toContain("prompt")
  })
})
