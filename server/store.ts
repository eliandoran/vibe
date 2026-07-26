/** JSON-file chat persistence: one file per chat under DATA_DIR/chats. */

import fs from "node:fs";
import path from "node:path";

import type { ChatSummary, StoredChat } from "../shared/protocol.ts";
import { DATA_DIR } from "./config.ts";

const chatsDir = () => path.join(DATA_DIR, "chats");

/** Reject anything that isn't a plain generated id — chat ids become file names. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function chatFile(id: string): string {
    if (!ID_PATTERN.test(id)) {
        throw new Error(`Invalid chat id: ${JSON.stringify(id)}`);
    }
    return path.join(chatsDir(), `${id}.json`);
}

export function listChats(): ChatSummary[] {
    const summaries: ChatSummary[] = [];
    for (const file of fs.readdirSync(chatsDir())) {
        if (!file.endsWith(".json")) {
            continue;
        }
        try {
            const chat = JSON.parse(fs.readFileSync(path.join(chatsDir(), file), "utf8")) as StoredChat;
            summaries.push({
                id: chat.id,
                title: chat.title,
                updatedAt: chat.updatedAt,
                ...(chat.workspace ? { workspace: chat.workspace } : {})
            });
        } catch {
            console.error(`[vibe] skipping unreadable chat file: ${file}`);
        }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getChat(id: string): StoredChat | undefined {
    try {
        return JSON.parse(fs.readFileSync(chatFile(id), "utf8")) as StoredChat;
    } catch {
        return undefined;
    }
}

export function saveChat(chat: StoredChat): void {
    // Write-then-rename so a concurrent reader (listChats/getChat) never sees a
    // half-written file — turns are now persisted repeatedly while streaming.
    const target = chatFile(chat.id);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(chat, null, 2));
    fs.renameSync(tmp, target);
}

export function deleteChat(id: string): boolean {
    try {
        fs.unlinkSync(chatFile(id));
        return true;
    } catch {
        return false;
    }
}
