// V1 hook payloads → coordinator calls. The coordinators themselves are host-independent; these
// subclasses only translate V1 events and the V1 message list.
import { ExtractionCoordinator } from "../../extraction/ExtractionCoordinator.js"
import { applyPinnedRecalls, findActivePins, replaceArrayInPlace, resolveTailAnchor } from "../../recall/messages.js"
import { RecallCoordinator } from "../../recall/RecallCoordinator.js"
import { deriveIgnoredFromHistory, detectIgnoreMemory, stripAutoMemoryParts } from "./ignore.js"
import {
  buildTurnID,
  collectSurfacedMemoryKeys,
  createV1MessageAdapter,
  extractRecentTools,
  getLastUserQuery,
} from "./messages.js"
import type { ChatMessage, PluginEvent } from "./sdk.js"

export class V1RecallCoordinator extends RecallCoordinator {
  // Sessions currently running the V1 compaction summarizer (`experimental.session.compacting`
  // fires immediately before compaction's `experimental.chat.messages.transform`). Consumed
  // once-per-compaction so compaction summaries never trigger recall or absorb recall reminders.
  private readonly compacting = new Set<string>()

  onSessionCompacting(sessionID: string): void {
    if (!sessionID || this.deps.owned.has(sessionID)) return
    this.compacting.add(sessionID)
  }

  // `experimental.chat.messages.transform`: derive the turn state, start the selector prefetch,
  // and inject pinned/newly settled recalled memories into `output.messages` IN PLACE (OpenCode V1
  // discards wrapper property reassignments and reads the original array reference).
  async onMessagesTransform(output: { messages: ChatMessage[] }): Promise<void> {
    const turn = getLastUserQuery(output.messages)
    const { sessionID } = turn
    if (!sessionID) {
      if (detectIgnoreMemory(turn.query)) {
        replaceArrayInPlace(output.messages, stripAutoMemoryParts(output.messages))
      }
      return
    }
    if (this.deps.owned.has(sessionID)) return
    if (this.compacting.delete(sessionID)) return

    const adapter = createV1MessageAdapter(sessionID)

    // Prune anchors lost to revert/compaction BEFORE filtering candidates and checking the 60 KB
    // session budget in `onTurn`.
    const existingPins = this.getPinnedRecalls(sessionID)
    if (existingPins.length > 0) {
      const active = findActivePins(output.messages, existingPins, adapter)
      if (active.size < existingPins.length) {
        this.prunePinnedRecalls(sessionID, (pin) => active.has(pin))
      }
    }

    const messages = output.messages
    const ignored =
      turn.query !== undefined
        ? this.onTurn({
            sessionID,
            turnID: buildTurnID(sessionID, turn),
            query: turn.query,
            ignoredInHistory: () => deriveIgnoredFromHistory(messages),
            surfaced: () => collectSurfacedMemoryKeys(messages),
            recentTools: () => extractRecentTools(messages),
          }).ignored
        : this.isIgnored(sessionID) || deriveIgnoredFromHistory(messages)

    if (ignored) {
      replaceArrayInPlace(output.messages, stripAutoMemoryParts(output.messages))
      return
    }

    await this.consumeAndPin(sessionID, resolveTailAnchor(output.messages, adapter))

    const pins = this.getPinnedRecalls(sessionID)
    if (pins.length === 0) return
    const active = applyPinnedRecalls(output.messages, pins, adapter)
    if (active.size < pins.length) {
      this.prunePinnedRecalls(sessionID, (pin) => active.has(pin))
    }
  }

  onEvent(event: PluginEvent): void {
    if (event.type === "session.deleted") {
      this.compacting.delete(event.properties.info.id)
      this.forget(event.properties.info.id)
    } else if (event.type === "session.compacted") {
      this.compacting.delete(event.properties.sessionID)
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
