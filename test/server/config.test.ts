import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sandboxDir } from "../setup/server.ts";

type Config = typeof import("../../server/config.ts");

/** Env keys config.ts reads; every test starts from a known-empty slate. */
const CONFIG_ENV = [
    "VIBE_WORKSPACE",
    "VIBE_DATA_DIR",
    "VIBE_PORT",
    "VIBE_PREVIEW_PORT",
    "VIBE_DEV_COMMAND",
    "VIBE_DEV_PORT",
    "VIBE_DEV_AUTOSTART"
] as const;

const savedEnv = new Map<string, string | undefined>();
const savedArgv = process.argv;

/**
 * config.ts reads argv/env once at import time, so each case has to set the
 * inputs and then re-import the module through a reset registry.
 */
async function loadConfig(env: Partial<Record<(typeof CONFIG_ENV)[number], string>>, workspaceArg?: string): Promise<Config> {
    for (const key of CONFIG_ENV) {
        const value = env[key];
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
    process.argv = workspaceArg === undefined ? savedArgv.slice(0, 2) : [...savedArgv.slice(0, 2), workspaceArg];
    vi.resetModules();
    return await import("../../server/config.ts");
}

beforeEach(() => {
    savedEnv.clear();
    for (const key of CONFIG_ENV) {
        savedEnv.set(key, process.env[key]);
    }
});

afterEach(() => {
    for (const [key, value] of savedEnv) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
    process.argv = savedArgv;
    vi.resetModules();
});

describe("WORKSPACE_DIR", () => {
    it("prefers the first CLI argument over the environment", async () => {
        const dir = sandboxDir();
        const config = await loadConfig({ VIBE_WORKSPACE: "/env/workspace" }, dir);
        expect(config.WORKSPACE_DIR).toBe(dir);
    });

    it("falls back to VIBE_WORKSPACE when no argument is given", async () => {
        const dir = sandboxDir();
        const config = await loadConfig({ VIBE_WORKSPACE: dir });
        expect(config.WORKSPACE_DIR).toBe(dir);
    });

    it("falls back to the current working directory when neither is set", async () => {
        const config = await loadConfig({});
        expect(config.WORKSPACE_DIR).toBe(process.cwd());
    });

    it("resolves a relative path against the current working directory", async () => {
        const config = await loadConfig({}, "some/relative/repo");
        expect(config.WORKSPACE_DIR).toBe(path.resolve(process.cwd(), "some/relative/repo"));
    });
});

describe("DATA_DIR", () => {
    it("uses VIBE_DATA_DIR when set", async () => {
        const dir = sandboxDir();
        const config = await loadConfig({ VIBE_DATA_DIR: dir });
        expect(config.DATA_DIR).toBe(dir);
    });

    it("defaults to the project's own data directory", async () => {
        const config = await loadConfig({});
        // CLIENT_DIST_DIR is <projectRoot>/client/dist, so this pins DATA_DIR to
        // <projectRoot>/data without hard-coding the checkout location.
        const projectRoot = path.dirname(path.dirname(config.CLIENT_DIST_DIR));
        expect(config.DATA_DIR).toBe(path.join(projectRoot, "data"));
    });
});

describe("PORT and PREVIEW_PORT", () => {
    it("reads both ports from the environment", async () => {
        const config = await loadConfig({ VIBE_PORT: "40100", VIBE_PREVIEW_PORT: "40500" });
        expect(config.PORT).toBe(40100);
        expect(config.PREVIEW_PORT).toBe(40500);
    });

    it("derives the preview port as PORT + 2 when unset", async () => {
        const config = await loadConfig({ VIBE_PORT: "40100" });
        expect(config.PREVIEW_PORT).toBe(40102);
    });

    it("defaults to 3300 and 3302 when neither is set", async () => {
        const config = await loadConfig({});
        expect(config.PORT).toBe(3300);
        expect(config.PREVIEW_PORT).toBe(3302);
    });
});

describe("CLIENT_DIST_DIR", () => {
    it("points at the built client inside the project", async () => {
        const config = await loadConfig({});
        expect(config.CLIENT_DIST_DIR.endsWith(path.join("client", "dist"))).toBe(true);
    });
});

describe("dev-server env fallbacks", () => {
    it("exposes the configured command and port", async () => {
        const config = await loadConfig({ VIBE_DEV_COMMAND: "npm run dev", VIBE_DEV_PORT: "40200" });
        expect(config.DEV_COMMAND).toBe("npm run dev");
        expect(config.DEV_PORT).toBe(40200);
    });

    it("leaves the command and port undefined when unset", async () => {
        const config = await loadConfig({});
        expect(config.DEV_COMMAND).toBeUndefined();
        expect(config.DEV_PORT).toBeUndefined();
    });

    it("autostarts by default", async () => {
        const config = await loadConfig({});
        expect(config.DEV_AUTOSTART).toBe(true);
    });

    it("autostarts for any value other than \"0\"", async () => {
        const config = await loadConfig({ VIBE_DEV_AUTOSTART: "1" });
        expect(config.DEV_AUTOSTART).toBe(true);
    });

    it("does not autostart when VIBE_DEV_AUTOSTART is \"0\"", async () => {
        const config = await loadConfig({ VIBE_DEV_AUTOSTART: "0" });
        expect(config.DEV_AUTOSTART).toBe(false);
    });
});

describe("ensureDataDirs", () => {
    it("creates the chats and devservers directories under DATA_DIR", async () => {
        const dir = path.join(sandboxDir(), "nested", "data");
        const config = await loadConfig({ VIBE_DATA_DIR: dir });
        config.ensureDataDirs();
        expect(fs.existsSync(path.join(dir, "chats"))).toBe(true);
        expect(fs.existsSync(path.join(dir, "devservers"))).toBe(true);
    });

    it("is a no-op when the directories already exist", async () => {
        const dir = sandboxDir();
        const config = await loadConfig({ VIBE_DATA_DIR: dir });
        config.ensureDataDirs();
        fs.writeFileSync(path.join(dir, "chats", "keep.json"), "{}");
        config.ensureDataDirs();
        expect(fs.existsSync(path.join(dir, "chats", "keep.json"))).toBe(true);
    });
});
