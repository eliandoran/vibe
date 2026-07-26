/** Runtime configuration: workspace repo, data dir, port. */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The repository the agent works on. First CLI argument, then VIBE_WORKSPACE,
 * then the current working directory. Resolved to an absolute path — the agent
 * subprocess cwd must not move with the server's own cwd.
 */
export const WORKSPACE_DIR = path.resolve(process.argv[2] ?? process.env.VIBE_WORKSPACE ?? process.cwd());

/** Where chats and session mappings are persisted. */
export const DATA_DIR = path.resolve(process.env.VIBE_DATA_DIR ?? path.join(projectRoot, "data"));

export const PORT = Number(process.env.VIBE_PORT ?? 3300);

/** Directory the built client is served from. */
export const CLIENT_DIST_DIR = path.join(projectRoot, "client", "dist");

export function ensureDataDirs(): void {
    fs.mkdirSync(path.join(DATA_DIR, "chats"), { recursive: true });
}
