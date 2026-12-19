// V1 hook payloads → coordinator calls. The coordinators themselves are host-independent; these
// subclasses only translate V1 events and the V1 message list.
import { ExtractionCoordinator } from "../../extraction/ExtractionCoordinator.js"
import { RecallCoordinator } from "../../recall/RecallCoordinator.js"
import { deriveIgnoredFromHistory, detectIgnoreMemory, stripAutoMemoryParts } from "./ignore.js"
import {
  applyV1PinnedRecalls,
  buildTurnID,
  collectSurfacedMemoryKeys,
  extractRecentTools,
  getLastUserQuery,
  latestCompactionSummaryID,
  resolveV1TailAnchor,
  type V1RecallAnchor,
} from "./messages.js"
import type { ChatMessage, PluginEvent } from "./sdk.js"

export class V1RecallCoordinator extends RecallCoordinator {
  // Latest compaction summary assistant message ID seen per session, so compaction refreshes the
  // frozen MEMORY.md snapshot and recall pins even if `session.compacted` was not observed.
  private readonly compactionIDs = new Map<string, string>()

  // `experimental.chat.messages.transform`: derive the turn state, start the selector prefetch,
  // and inject pinned/newly settled recalled memories into `messages` (never `system`) so prior
  // cached turns stay byte-identical.
  async onMessagesTransform(output: { messages: ChatMessage[] }): Promise<void> {
    const turn = getLastUserQuery(output.messages)
    const { sessionID } = turn
    if (!sessionID) {
      if (detectIgnoreMemory(turn.query)) output.messages = stripAutoMemoryParts(output.messages)
      return
    }
    if (this.deps.owned.has(sessionID)) return

    const summaryID = latestCompactionSummaryID(output.messages) ?? ""
    const previousSummaryID = this.compactionIDs.get(sessionID)
    if (previousSummaryID === undefined) {
      this.compactionIDs.set(sessionID, summaryID)
    } else if (summaryID !== "" && previousSummaryID !== summaryID) {
      this.compactionIDs.set(sessionID, summaryID)
      this.onCompacted(sessionID)
    }

    const messages = output.messages
    const { ignored } =
      turn.query !== undefined
        ? this.onTurn({
            sessionID,
            turnID: buildTurnID(sessionID, turn),
            query: turn.query,
            ignoredInHistory: () => deriveIgnoredFromHistory(messages),
            surfaced: () => collectSurfacedMemoryKeys(messages),
            recentTools: () => extractRecentTools(messages),
          })
        : { ignored: this.syncIgnoredFromHistory(sessionID, () => deriveIgnoredFromHistory(messages)) }

    if (ignored) {
      output.messages = stripAutoMemoryParts(output.messages)
      return
    }

    const tailAnchor = resolveV1TailAnchor(output.messages)
    const newlyRecalled = await this.takeRecalled(sessionID)
    if (newlyRecalled.length > 0 && tailAnchor) {
      this.pinRecalled(sessionID, tailAnchor, newlyRecalled)
    }

    const pins = this.getPinnedRecalls<V1RecallAnchor>(sessionID)
    if (pins.length === 0) return
    const applied = applyV1PinnedRecalls(output.messages, pins, sessionID)
    output.messages = applied.messages
    if (applied.active.size < pins.length) {
      this.prunePinnedRecalls(sessionID, (pin) => applied.active.has(pin as never))
    }
  }

  onEvent(event: PluginEvent): void {
    if (event.type === "session.deleted") {
      this.compactionIDs.delete(event.properties.info.id)
      this.forget(event.properties.info.id)
    } else if (event.type === "session.compacted") {
      this.onCompacted(event.properties.sessionID)
    }
  }
}

export class V1ExtractionCoordinator extends ExtractionCoordinator {
  onEvent(event: PluginEvent): void {
    if (event.type === "session.idle") this.onSessionIdle(event.properties.sessionID)
    else if (event.type === "session.deleted") this.onSessionDeleted(event.properties.info.id)
    else if (event.type === "session.status")
      this.onSessionStatus(event.properties.sessionID, event.properties.status.type)
  }
}
