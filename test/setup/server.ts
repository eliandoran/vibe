/**
 * Per-file sandbox for the node-side suites.
 *
 * `server/config.ts` reads argv/env once at import time, so everything here has
 * to happen in the module body — setup files are evaluated before the test file
 * (and therefore before the modules it imports) is loaded.
 *
 * Each test file gets its own data dir, workspace and HOME, so suites can't see
 * each other's chats, sessions or credentials — and, importantly, can never
 * touch the repo's real `data/` directory or the live vibe instance's ports.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll } from "vitest";

// `config.ts` treats argv[2] as the workspace path. Under vitest that slot
// holds a CLI argument ("run", "--coverage", …), so drop everything past the
// script name and let the env vars below decide.
process.argv = process.argv.slice(0, 2);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-test-"));

/** A fresh directory inside this file's sandbox. */
export function sandboxDir(name: string = randomUUID()): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

export const TEST_DATA_DIR = sandboxDir("data");
export const TEST_WORKSPACE_DIR = sandboxDir("workspace");
export const TEST_HOME_DIR = sandboxDir("home");

process.env.VIBE_DATA_DIR = TEST_DATA_DIR;
process.env.VIBE_WORKSPACE = TEST_WORKSPACE_DIR;
process.env.HOME = TEST_HOME_DIR;
process.env.USERPROFILE = TEST_HOME_DIR;

// A fixed API port keeps the agent's system-prompt note deterministic; it is
// never bound (the app is driven through supertest).
process.env.VIBE_PORT = "39000";

// Preview proxies *do* bind real ports, and one suite deliberately fills its
// whole 50-port scan window. Derive the window from the worker id, so two
// suites (each a worker at a time under `isolate: true`) never fight over one —
// and place it above 61000, *outside* the kernel's ephemeral port range
// (`/proc/sys/net/ipv4/ip_local_port_range`, 32768-60999 by default). A window
// inside that range is not actually exclusive to this suite: any unrelated
// process on the machine asking for an ephemeral port (a browser, an IDE, …)
// can be handed one of "our" ports at any moment, which is exactly what caused
// sporadic EADDRINUSE failures here. Ports past the ephemeral range are only
// ever bound by something that asked for them explicitly, as we do.
const worker = Number(process.env.VITEST_WORKER_ID ?? 1);
process.env.VIBE_PREVIEW_PORT = String(61_000 + worker * 100);

// Dev-server env fallbacks and credentials must come from the test, never from
// the developer's shell.
delete process.env.VIBE_DEV_COMMAND;
delete process.env.VIBE_DEV_PORT;
delete process.env.VIBE_DEV_AUTOSTART;
delete process.env.VIBE_CLAUDE_PATH;
delete process.env.ANTHROPIC_API_KEY;

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});
