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

/**
 * Port of the dev-server preview proxy (see preview.ts). PORT + 2 by default:
 * +1 is taken by the self-hosting dev instance's API (.vibe.json), and a fixed
 * offset keeps a prod + dev pair collision-free (3300/3302 vs 3301/3303).
 */
export const PREVIEW_PORT = Number(process.env.VIBE_PREVIEW_PORT ?? PORT + 2);

/** Directory the built client is served from. */
export const CLIENT_DIST_DIR = path.join(projectRoot, "client", "dist");

/**
 * Fallback dev-server settings for workspaces without a `.vibe.json` — see
 * `resolveDevServerConfig` in devserver.ts for the resolution order. These are
 * env vars (server-global), so they only make sense for the single-workspace
 * deployment; per-workspace config belongs in the workspace's `.vibe.json`.
 */
export const DEV_COMMAND = process.env.VIBE_DEV_COMMAND;
export const DEV_PORT = process.env.VIBE_DEV_PORT ? Number(process.env.VIBE_DEV_PORT) : undefined;
export const DEV_AUTOSTART = process.env.VIBE_DEV_AUTOSTART !== "0";

export function ensureDataDirs(): void {
    fs.mkdirSync(path.join(DATA_DIR, "chats"), { recursive: true });
    fs.mkdirSync(path.join(DATA_DIR, "devservers"), { recursive: true });
}
