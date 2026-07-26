/**
 * Background turn runner — the piece that lets a turn outlive the request that
 * started it.
 *
 * Today a turn's lifetime is bounded by its SSE request: when the client
 * disconnects, the turn aborts. Here the loop that drives `runTurn` is owned by
 * an in-memory registry keyed by chatId instead of by the HTTP handler, so:
 *
 *   - closing the SSE socket merely *detaches* a viewer; generation keeps going
 *     and keeps persisting to disk;
 *   - a reopened page catches up by re-fetching the persisted chat (the client
 *     polls while `generating` is true) — no live re-attach needed;
 *   - stopping is now explicit (`stopTurn`) since a disconnect no longer aborts.
 *
 * The registry is process-local: a *server* restart loses in-flight turns (the
 * partial reply is still on disk, the agent subprocess is orphaned). Resuming a
 * turn across a server restart would need the SDK to re-attach mid-generation,
 * which it can't, so that is deliberately out of scope.
 */

import type { ChatMessage, EffortLevel, StoredChat, StoredMessage, StreamChunk } from "../shared/protocol.ts";
import { applyChunk, newAssistantMessage } from "../shared/assembly.ts";
import { runTurn } from "./agent.ts";
import { saveChat } from "./store.ts";

/** Persist the accumulating turn at most this often while streaming (ms). */
const SAVE_THROTTLE_MS = 750;

/** A live SSE viewer of a turn. `end` is called once when the turn finishes. */
interface Subscriber {
    write: (chunk: StreamChunk) => void;
    end: () => void;
}

interface ActiveTurn {
    readonly chatId: string;
    readonly abort: AbortController;
    /** Attach a viewer; returns an unsubscribe fn. Detaching does NOT stop the turn. */
    subscribe: (sub: Subscriber) => () => void;
    /** Suppress all further persistence — used when the chat is being deleted. */
    discard: () => void;
}

const active = new Map<string, ActiveTurn>();

/** True while a background turn is generating for this chat. */
export function isGenerating(chatId: string): boolean {
    return active.has(chatId);
}

/**
 * Signal a running turn to stop. Returns false if nothing was running. Pass
 * `discard` when the chat is being deleted, so the loop's final save can't
 * recreate the file after `deleteChat` removed it.
 */
export function stopTurn(chatId: string, discard = false): boolean {
    const turn = active.get(chatId);
    if (!turn) {
        return false;
    }
    if (discard) {
        turn.discard();
    }
    turn.abort.abort();
    return true;
}

/**
 * Begin a turn for `chat` in the background and register it. The user message
 * and title are appended and persisted *synchronously* before returning, so a
 * concurrent list/get immediately reflects the new turn. Chunks then stream to
 * any subscriber and fold into the persisted assistant message as they arrive.
 *
 * Caller must ensure no turn is already active for this chat (see `isGenerating`).
 */
export function startTurn(chat: StoredChat, messages: ChatMessage[], model: string | undefined, effort: EffortLevel | undefined): ActiveTurn {
    const lastMessage = messages[messages.length - 1];

    // Durable user message + title before the agent even starts.
    chat.messages.push({ role: "user", content: lastMessage.content });
    if (chat.title === "New chat") {
        chat.title = lastMessage.content.slice(0, 60);
    }
    const assistant: StoredMessage = newAssistantMessage();
    chat.messages.push(assistant);

    let lastSave = 0;
    let discarded = false;
    const persist = (force: boolean): void => {
        if (discarded) {
            return;
        }
        const now = Date.now();
        if (!force && now - lastSave < SAVE_THROTTLE_MS) {
            return;
        }
        lastSave = now;
        chat.updatedAt = new Date().toISOString();
        try {
            saveChat(chat);
        } catch (error) {
            console.error("[vibe] failed to persist chat:", error);
        }
    };

    const abort = new AbortController();
    const subscribers = new Set<Subscriber>();
    const turn: ActiveTurn = {
        chatId: chat.id,
        abort,
        subscribe(sub) {
            subscribers.add(sub);
            return () => subscribers.delete(sub);
        },
        discard() {
            discarded = true;
        }
    };
    active.set(chat.id, turn);
    persist(true);

    // Fire-and-forget: the loop owns the turn's lifetime, not the request.
    void (async () => {
        try {
            for await (const chunk of runTurn(messages, { chatId: chat.id, cwd: chat.workspace?.path, model, effort, signal: abort.signal })) {
                // A user-initiated stop surfaces as an abort error from the SDK;
                // don't show it as a failure — the partial reply already stands.
                if (chunk.type === "error" && abort.signal.aborted) {
                    continue;
                }
                applyChunk(assistant, chunk);
                persist(false);
                for (const sub of subscribers) {
                    try {
                        sub.write(chunk);
                    } catch {
                        subscribers.delete(sub);
                    }
                }
            }
        } catch (error) {
            // runTurn handles its own errors, but guard against anything escaping.
            console.error("[vibe] turn crashed:", error);
        } finally {
            active.delete(chat.id);
            // Match the client's placeholder so a reloaded chat renders identically.
            const blocks = assistant.content as StoredMessage["content"];
            if (Array.isArray(blocks) && blocks.length === 0 && !assistant.error) {
                blocks.push({ type: "text", content: "*(stopped before any output)*" });
            }
            persist(true);
            for (const sub of subscribers) {
                try {
                    sub.end();
                } catch {
                    // viewer already gone
                }
            }
            subscribers.clear();
        }
    })();

    return turn;
}
