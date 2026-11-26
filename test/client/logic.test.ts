import { beforeEach, describe, expect, it, vi } from "vitest";

import {
    EFFORT_LABELS,
    STATUS_BADGE,
    basename,
    chatIdFromHash,
    chatRepo,
    devStatusTitle,
    getInitialTheme,
    groupChats,
    loadCollapsed,
    previewToolResult,
    pushChatHash,
    relativeTime,
    relativizePath,
    replaceChatHash,
    resetText,
    toggleCollapsed,
    toolSummary,
    usageLabel,
    usageLevel,
    workspaceRequestFrom
} from "../../client/src/logic.ts";
import type { ChatSummary, DevServerStatus, RepoInfo, ToolCallBlock, UsageLimit } from "../../shared/protocol.ts";

/** A chat summary with only the fields the sidebar logic reads. */
function chat(id: string, workspace?: ChatSummary["workspace"]): ChatSummary {
    return { id, title: `Chat ${id}`, updatedAt: "2026-07-26T00:00:00.000Z", ...(workspace ? { workspace } : {}) };
}

function repo(path: string, extra: Partial<RepoInfo> = {}): RepoInfo {
    return { path, name: basename(path), ...extra };
}

function limit(partial: Partial<UsageLimit> = {}): UsageLimit {
    return { group: "session", percent: 0, severity: "normal", isActive: false, ...partial };
}

describe("constants", () => {
    it("labels every effort level and diff status", () => {
        expect(EFFORT_LABELS.xhigh).toBe("Extra high");
        expect(STATUS_BADGE.untracked).toBe("U");
    });
});

describe("getInitialTheme", () => {
    beforeEach(() => {
        document.documentElement.removeAttribute("data-theme");
    });

    it("reads the light theme the pre-paint script applied", () => {
        document.documentElement.setAttribute("data-theme", "light");
        expect(getInitialTheme()).toBe("light");
    });

    it("defaults to dark when the attribute is missing or unrecognized", () => {
        expect(getInitialTheme()).toBe("dark");
        document.documentElement.setAttribute("data-theme", "solarized");
        expect(getInitialTheme()).toBe("dark");
    });
});

describe("chatRepo", () => {
    it("prefers a worktree chat's base repo", () => {
        const workspace = { kind: "worktree", path: "/wt/a", repo: "/repos/one" } as const;
        expect(chatRepo(chat("a", workspace), "/default")).toBe("/repos/one");
    });

    it("falls back to the workspace path for a shared-repo chat", () => {
        expect(chatRepo(chat("a", { kind: "shared", path: "/repos/two" }), "/default")).toBe("/repos/two");
    });

    it("falls back to the default workspace when the chat has none", () => {
        expect(chatRepo(chat("a"), "/default")).toBe("/default");
    });
});

describe("groupChats", () => {
    it("orders groups by the registry and keeps multiple chats per repo", () => {
        const chats = [
            chat("1", { kind: "shared", path: "/repos/b" }),
            chat("2"),
            chat("3", { kind: "worktree", path: "/wt/x", repo: "/repos/b" })
        ];
        const repos = [repo("/default", { isDefault: true }), repo("/repos/b"), repo("/repos/unused")];
        expect(groupChats(chats, repos, "/default")).toEqual([
            { repo: "/default", name: "default", chats: [chats[1]] },
            { repo: "/repos/b", name: "b", chats: [chats[0], chats[2]] }
        ]);
    });

    it("keeps chats of deregistered repos reachable, last, named by basename", () => {
        const chats = [
            chat("1", { kind: "shared", path: "/gone/old-repo" }),
            chat("2", { kind: "shared", path: "/repos/a" })
        ];
        const groups = groupChats(chats, [repo("/repos/a")], "/default");
        expect(groups).toEqual([
            { repo: "/repos/a", name: "a", chats: [chats[1]] },
            { repo: "/gone/old-repo", name: "old-repo", chats: [chats[0]] }
        ]);
    });

    it("returns nothing for an empty chat list", () => {
        expect(groupChats([], [repo("/repos/a")], "/default")).toEqual([]);
    });
});

describe("loadCollapsed", () => {
    it("returns an empty set when nothing was persisted", () => {
        expect(loadCollapsed()).toEqual(new Set());
    });

    it("restores a persisted array of repo paths", () => {
        localStorage.setItem("collapsedRepoGroups", JSON.stringify(["/repos/a", "/repos/b"]));
        expect(loadCollapsed()).toEqual(new Set(["/repos/a", "/repos/b"]));
    });

    it("drops non-string entries", () => {
        localStorage.setItem("collapsedRepoGroups", JSON.stringify(["/repos/a", 7, null]));
        expect(loadCollapsed()).toEqual(new Set(["/repos/a"]));
    });

    it("ignores a stored value that is not an array", () => {
        localStorage.setItem("collapsedRepoGroups", JSON.stringify({ "/repos/a": true }));
        expect(loadCollapsed()).toEqual(new Set());
    });

    it("ignores malformed JSON", () => {
        localStorage.setItem("collapsedRepoGroups", "{not json");
        expect(loadCollapsed()).toEqual(new Set());
    });
});

describe("toggleCollapsed", () => {
    it("collapses a group and persists it", () => {
        expect(toggleCollapsed(new Set(), "/repos/a")).toEqual(new Set(["/repos/a"]));
        expect(localStorage.getItem("collapsedRepoGroups")).toBe(JSON.stringify(["/repos/a"]));
    });

    it("expands an already collapsed group without touching the others", () => {
        const next = toggleCollapsed(new Set(["/repos/a", "/repos/b"]), "/repos/a");
        expect(next).toEqual(new Set(["/repos/b"]));
        expect(localStorage.getItem("collapsedRepoGroups")).toBe(JSON.stringify(["/repos/b"]));
    });

    it("does not mutate the previous set", () => {
        const previous = new Set<string>();
        toggleCollapsed(previous, "/repos/a");
        expect(previous).toEqual(new Set());
    });

    it("still returns the new set when persistence fails", () => {
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("QuotaExceededError");
        });
        expect(toggleCollapsed(new Set(), "/repos/a")).toEqual(new Set(["/repos/a"]));
    });
});

describe("workspaceRequestFrom", () => {
    const repos = [repo("/default", { isDefault: true }), repo("/repos/a")];

    it("returns nothing when no choice was made", () => {
        expect(workspaceRequestFrom(undefined, repos)).toBeUndefined();
        expect(workspaceRequestFrom("", repos)).toBeUndefined();
    });

    it("decodes a worktree choice", () => {
        expect(workspaceRequestFrom("wt:/repos/a", repos)).toEqual({ kind: "worktree", repo: "/repos/a" });
    });

    it("decodes a shared choice for a non-default repo", () => {
        expect(workspaceRequestFrom("sh:/repos/a", repos)).toEqual({ kind: "shared", repo: "/repos/a" });
    });

    it("maps the default repo's shared choice to no workspace at all", () => {
        expect(workspaceRequestFrom("sh:/default", repos)).toBeUndefined();
    });

    it("treats a shared choice as explicit when no repo is marked default", () => {
        expect(workspaceRequestFrom("sh:/repos/a", [repo("/repos/a")])).toEqual({ kind: "shared", repo: "/repos/a" });
    });
});

describe("hash routing", () => {
    it("reads the chat id out of the hash, decoded", () => {
        history.replaceState(null, "", "#/c/chat%2Fone%20two");
        expect(chatIdFromHash()).toBe("chat/one two");
    });

    it("returns null for the blank state and for foreign hashes", () => {
        expect(chatIdFromHash()).toBeNull();
        history.replaceState(null, "", "#/");
        expect(chatIdFromHash()).toBeNull();
        history.replaceState(null, "", "#/settings");
        expect(chatIdFromHash()).toBeNull();
    });

    it("pushes an encoded chat hash", () => {
        pushChatHash("chat/one two");
        expect(location.hash).toBe("#/c/chat%2Fone%20two");
    });

    it("pushes the blank state", () => {
        history.replaceState(null, "", "#/c/a");
        pushChatHash(null);
        expect(location.hash).toBe("#/");
    });

    it("does not re-push the hash already shown", () => {
        history.replaceState(null, "", "#/c/a");
        const before = history.length;
        pushChatHash("a");
        expect(location.hash).toBe("#/c/a");
        expect(history.length).toBe(before);
    });

    it("replaces the hash without a history entry", () => {
        const replaceState = vi.spyOn(history, "replaceState");
        replaceChatHash("a b");
        expect(replaceState).toHaveBeenCalledWith(null, "", "#/c/a%20b");
        replaceChatHash(null);
        expect(replaceState).toHaveBeenLastCalledWith(null, "", "#/");
    });

    it("skips the replace when the hash already matches", () => {
        history.replaceState(null, "", "#/c/a");
        const replaceState = vi.spyOn(history, "replaceState");
        replaceChatHash("a");
        expect(replaceState).not.toHaveBeenCalled();
    });
});

describe("usageLevel", () => {
    it("is critical past 90% or on a critical severity", () => {
        expect(usageLevel(limit({ percent: 90 }))).toBe("crit");
        expect(usageLevel(limit({ percent: 10, severity: "blocked" }))).toBe("crit");
        expect(usageLevel(limit({ percent: 10, severity: "exceeded" }))).toBe("crit");
    });

    it("warns past 75% or on a warning severity", () => {
        expect(usageLevel(limit({ percent: 75 }))).toBe("warn");
        expect(usageLevel(limit({ percent: 10, severity: "high" }))).toBe("warn");
    });

    it("is ok below the thresholds with a normal severity", () => {
        expect(usageLevel(limit({ percent: 74.9, severity: "normal" }))).toBe("ok");
    });
});

describe("usageLabel", () => {
    it("shortens the session bucket", () => {
        expect(usageLabel(limit({ group: "session" }))).toBe("5h");
    });

    it("names the weekly bucket, scoped or not", () => {
        expect(usageLabel(limit({ group: "weekly" }))).toBe("Weekly");
        expect(usageLabel(limit({ group: "weekly", scopeLabel: "Fable" }))).toBe("Wk · Fable");
    });

    it("capitalizes any other bucket, scoped or not", () => {
        expect(usageLabel(limit({ group: "monthly" }))).toBe("Monthly");
        expect(usageLabel(limit({ group: "monthly", scopeLabel: "Opus" }))).toBe("Monthly · Opus");
    });
});

describe("resetText", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-26T12:00:00.000Z"));
    });

    it("returns nothing without a reset time", () => {
        expect(resetText()).toBeUndefined();
    });

    it("returns nothing for an unparseable date", () => {
        expect(resetText("whenever")).toBeUndefined();
    });

    it("reports a reset already due", () => {
        expect(resetText("2026-07-26T11:00:00.000Z")).toBe("resets momentarily");
        expect(resetText("2026-07-26T12:00:00.000Z")).toBe("resets momentarily");
    });

    it("reports minutes under an hour", () => {
        expect(resetText("2026-07-26T12:30:00.000Z")).toBe("resets in 30m");
    });

    it("reports whole hours without a minute part", () => {
        expect(resetText("2026-07-26T14:00:00.000Z")).toBe("resets in 2h");
    });

    it("reports hours and minutes", () => {
        expect(resetText("2026-07-26T14:05:00.000Z")).toBe("resets in 2h 5m");
    });
});

describe("devStatusTitle", () => {
    const status = (extra: Partial<DevServerStatus>): DevServerStatus =>
        ({ workspace: "/repo", configured: true, state: "running", ...extra });

    it("states the bare status", () => {
        expect(devStatusTitle(status({ state: "stopped" }))).toBe("Dev server stopped");
    });

    it("appends the command and url when known", () => {
        expect(devStatusTitle(status({ command: "npm run dev", url: "http://localhost:5173" })))
            .toBe("Dev server running · npm run dev · http://localhost:5173");
    });
});

describe("relativeTime", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-26T12:00:00.000Z"));
    });

    const minute = 60_000;
    const hour = 60 * minute;
    const day = 24 * hour;

    // The wording is `Intl`'s, so pin the locale — otherwise these assertions
    // depend on the machine's, and the suite fails outside an English one.
    const since = (ms: number) => relativeTime(new Date(Date.now() - ms).toISOString(), "en-US");

    it("returns the input unchanged when it is not a date", () => {
        expect(relativeTime("not a date")).toBe("not a date");
    });

    it("formats seconds", () => {
        expect(since(30_000)).toBe("30 seconds ago");
    });

    it("formats minutes", () => {
        expect(since(5 * minute)).toBe("5 minutes ago");
    });

    it("formats hours", () => {
        expect(since(3 * hour)).toBe("3 hours ago");
    });

    it("formats days", () => {
        expect(since(3 * day)).toBe("3 days ago");
    });

    it("formats weeks", () => {
        expect(since(14 * day)).toBe("2 weeks ago");
    });

    it("formats months", () => {
        expect(since(60 * day)).toBe("2 months ago");
    });

    it("formats years", () => {
        expect(since(800 * day)).toBe("2 years ago");
    });

    it("formats a future date", () => {
        expect(since(-5 * minute)).toBe("in 5 minutes");
    });

    it("keeps counting in years past the largest unit", () => {
        expect(since(30 * 365 * day)).toBe("30 years ago");
    });

    it("uses the browser's locale when none is given", () => {
        // No locale argument: `Intl` picks the environment's, so assert the
        // shape rather than English wording.
        expect(relativeTime(new Date(Date.now() - 3 * hour).toISOString())).toContain("3");
    });
});

describe("basename", () => {
    it("returns the last path segment", () => {
        expect(basename("/repos/vibe")).toBe("vibe");
    });

    it("ignores a trailing slash", () => {
        expect(basename("/repos/vibe/")).toBe("vibe");
    });

    it("returns the path itself when there is no segment left", () => {
        expect(basename("/")).toBe("/");
        expect(basename("")).toBe("");
    });
});

describe("relativizePath", () => {
    it("renders the workspace root itself as a dot", () => {
        expect(relativizePath("/repo", "/repo")).toBe(".");
        expect(relativizePath("/repo", "/repo/")).toBe(".");
    });

    it("strips the root prefix", () => {
        expect(relativizePath("/repo/src/app.tsx", "/repo")).toBe("src/app.tsx");
    });

    it("leaves paths outside the workspace alone", () => {
        expect(relativizePath("/other/file.ts", "/repo")).toBe("/other/file.ts");
    });
});

describe("toolSummary", () => {
    const call = (inputJson: string): ToolCallBlock =>
        ({ type: "tool_call", toolCallId: "t1", toolName: "Read", inputJson });

    it("relativizes file paths against the workspace root", () => {
        expect(toolSummary(call(JSON.stringify({ file_path: "/repo/src/a.ts" })), "/repo")).toBe("src/a.ts");
        expect(toolSummary(call(JSON.stringify({ path: "/repo/src" })), "/repo")).toBe("src");
    });

    it("leaves file paths absolute when there is no workspace root", () => {
        expect(toolSummary(call(JSON.stringify({ file_path: "/repo/src/a.ts" })), "")).toBe("/repo/src/a.ts");
    });

    it("uses the first populated key in priority order", () => {
        const input = { command: "ls -la", pattern: "TODO" };
        expect(toolSummary(call(JSON.stringify(input)), "/repo")).toBe("ls -la");
    });

    it("skips keys that are absent, empty or not strings", () => {
        const input = { command: "", pattern: 42, query: "needle" };
        expect(toolSummary(call(JSON.stringify(input)), "/repo")).toBe("needle");
    });

    it("truncates a long summary", () => {
        const url = `https://example.com/${"x".repeat(100)}`;
        expect(toolSummary(call(JSON.stringify({ url })), "/repo")).toBe(`${url.slice(0, 80)}…`);
    });

    it("has no summary when no known key carries text", () => {
        expect(toolSummary(call(JSON.stringify({ limit: 20 })), "/repo")).toBe("");
    });

    it("has no summary while the input is still streaming", () => {
        expect(toolSummary(call('{"file_path": "/repo/sr'), "/repo")).toBe("");
    });
});

describe("previewToolResult", () => {
    it("passes through a still-running call", () => {
        expect(previewToolResult(undefined)).toBeUndefined();
    });

    it("passes through a result within the limit", () => {
        expect(previewToolResult("ok")).toBe("ok");
    });

    it("clips an oversized result and notes the full size", () => {
        const result = "y".repeat(4100);
        expect(previewToolResult(result)).toBe(`${"y".repeat(4000)}\n… (${(4100).toLocaleString()} chars total)`);
    });
});
