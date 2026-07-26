/**
 * chatId → Claude Code session mapping, persisted to disk so agent sessions
 * survive server restarts (Claude Code keeps its side under ~/.claude keyed by
 * cwd). Adapted from Trilium's in-memory map in `claude_agent.ts` — persistence
 * is safe here because there is no multi-device sync to confuse.
 */

import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "./config.ts";

export interface SessionEntry {
    sessionId: string;
    /** Hash of the transcript as it stood when the session last responded. */
    transcriptHash: string;
}

/** Bound the mapping so it can't grow forever. */
const MAX_TRACKED_SESSIONS = 500;

const sessionsFile = () => path.join(DATA_DIR, "sessions.json");

let sessions: Map<string, SessionEntry> | undefined;

function load(): Map<string, SessionEntry> {
    if (!sessions) {
        sessions = new Map();
        try {
            const raw = JSON.parse(fs.readFileSync(sessionsFile(), "utf8")) as Record<string, SessionEntry>;
            for (const [chatId, entry] of Object.entries(raw)) {
                sessions.set(chatId, entry);
            }
        } catch {
            // Missing or corrupt file — start fresh; every chat reseeds from its transcript.
        }
    }
    return sessions;
}

function persist(map: Map<string, SessionEntry>): void {
    try {
        fs.writeFileSync(sessionsFile(), JSON.stringify(Object.fromEntries(map), null, 2));
    } catch (err) {
        console.error("[vibe] failed to persist session mappings:", err);
    }
}

export function getSession(chatId: string): SessionEntry | undefined {
    return load().get(chatId);
}

export function rememberSession(chatId: string, entry: SessionEntry): void {
    const map = load();
    // Refresh insertion order so the oldest mapping is evicted first.
    map.delete(chatId);
    map.set(chatId, entry);
    if (map.size > MAX_TRACKED_SESSIONS) {
        for (const oldest of map.keys()) {
            map.delete(oldest);
            break;
        }
    }
    persist(map);
}

export function forgetSession(chatId: string): void {
    const map = load();
    if (map.delete(chatId)) {
        persist(map);
    }
}
