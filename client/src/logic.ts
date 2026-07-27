/**
 * The client's business logic, kept out of `app.tsx` so it can be reasoned
 * about (and tested) without rendering anything: sidebar grouping, the
 * workspace-picker encoding, hash routing, and the formatting rules behind the
 * usage meter, commit list and tool-call cards.
 *
 * Everything here is a pure function of its arguments plus browser globals
 * (`localStorage`, `location`) — no component state, no network.
 */

import type { ChatSummary, DevServerStatus, DiffFile, EffortLevel, RepoInfo, ToolCallBlock, UsageLimit, WorkspaceRequest } from "../../shared/protocol.ts";

/** Display labels for the reasoning-effort picker, same levels as Claude Code. */
export const EFFORT_LABELS: Record<EffortLevel, string> = {
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra high",
    max: "Max"
};

/** Status → single-letter badge in the diff panel. */
export const STATUS_BADGE: Record<DiffFile["status"], string> = {
    added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "U"
};

/** The theme the document already carries (set by the pre-paint inline script). */
export function getInitialTheme(): "light" | "dark" {
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

// ---- Sidebar grouping ------------------------------------------------------

/**
 * The repository a chat belongs to: a worktree chat's base repo, a shared
 * chat's own repo, or the default workspace when it has no workspace at all.
 * This is the sidebar's grouping key.
 */
export function chatRepo(chat: ChatSummary, defaultRepo: string): string {
    return chat.workspace?.repo ?? chat.workspace?.path ?? defaultRepo;
}

export interface ChatGroup {
    repo: string;
    name: string;
    chats: ChatSummary[];
}

/**
 * Bucket chats by repository, ordered to match the registry (so the sidebar
 * and the new-chat picker agree), with chats of deregistered or vanished
 * repos last — they must stay reachable, not disappear.
 */
export function groupChats(chats: ChatSummary[], repos: RepoInfo[], defaultRepo: string): ChatGroup[] {
    const byRepo = new Map<string, ChatSummary[]>();
    for (const chat of chats) {
        const key = chatRepo(chat, defaultRepo);
        const bucket = byRepo.get(key);
        if (bucket) {
            bucket.push(chat);
        } else {
            byRepo.set(key, [chat]);
        }
    }
    const groups: ChatGroup[] = [];
    for (const repo of repos) {
        const bucket = byRepo.get(repo.path);
        if (bucket) {
            groups.push({ repo: repo.path, name: repo.name, chats: bucket });
            byRepo.delete(repo.path);
        }
    }
    for (const [repo, bucket] of byRepo) {
        groups.push({ repo, name: basename(repo), chats: bucket });
    }
    return groups;
}

/** Collapsed sidebar groups, persisted so the layout survives a reload. */
const COLLAPSED_KEY = "collapsedRepoGroups";

export function loadCollapsed(): Set<string> {
    try {
        const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as unknown;
        return new Set(Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : []);
    } catch {
        return new Set();
    }
}

/** Flip one group's collapsed state, persisting the new set. */
export function toggleCollapsed(previous: Set<string>, repo: string): Set<string> {
    const next = new Set(previous);
    if (!next.delete(repo)) {
        next.add(repo);
    }
    try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
        // private mode / quota — collapsing still works for this session
    }
    return next;
}

/**
 * The new-chat workspace picker's value: `sh:<repoPath>` (work directly in the
 * repo) or `wt:<repoPath>` (spin up a dedicated worktree). Decoded to the wire
 * shape on chat creation; the default repo's `sh:` choice maps to "no
 * workspace" — the classic shared-workspace chat.
 */
export function workspaceRequestFrom(choice: string | undefined, repos: RepoInfo[]): WorkspaceRequest | undefined {
    if (!choice) {
        return undefined;
    }
    const sep = choice.indexOf(":");
    const kind = choice.slice(0, sep);
    const repo = choice.slice(sep + 1);
    if (kind === "wt") {
        return { kind: "worktree", repo };
    }
    return repo === repos.find(r => r.isDefault)?.path ? undefined : { kind: "shared", repo };
}

// ---- Hash routing ----------------------------------------------------------
// The open conversation is reflected in the URL hash (#/c/<id>) so a refresh
// reopens the same chat and back/forward navigate between visited chats.

export function chatIdFromHash(): string | null {
    const m = location.hash.match(/^#\/c\/(.+)$/);
    return m ? decodeURIComponent(m[1]) : null;
}

/** Navigate to a chat (or the blank state), recording a history entry. */
export function pushChatHash(id: string | null): void {
    const target = id ? `#/c/${encodeURIComponent(id)}` : "#/";
    if (location.hash !== target) {
        location.hash = target;
    }
}

/** Align the URL with state already applied locally, without a history entry. */
export function replaceChatHash(id: string | null): void {
    const target = id ? `#/c/${encodeURIComponent(id)}` : "#/";
    if (location.hash !== target) {
        history.replaceState(null, "", target);
    }
}

// ---- Usage meter -----------------------------------------------------------

/** Severity bucket driving the bar's color. */
export function usageLevel(limit: UsageLimit): "ok" | "warn" | "crit" {
    return limit.percent >= 90 || /crit|exceed|block/i.test(limit.severity) ? "crit"
        : limit.percent >= 75 || /warn|high/i.test(limit.severity) ? "warn"
            : "ok";
}

export function usageLabel(l: UsageLimit): string {
    if (l.group === "session") return "5h";
    if (l.group === "weekly") return l.scopeLabel ? `Wk · ${l.scopeLabel}` : "Weekly";
    const base = l.group.charAt(0).toUpperCase() + l.group.slice(1);
    return l.scopeLabel ? `${base} · ${l.scopeLabel}` : base;
}

/** "resets in 2h 5m" from an ISO timestamp, or undefined when unknown/past. */
export function resetText(resetsAt?: string): string | undefined {
    if (!resetsAt) return undefined;
    const ms = new Date(resetsAt).getTime() - Date.now();
    if (!Number.isFinite(ms)) return undefined;
    if (ms <= 0) return "resets momentarily";
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `resets in ${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `resets in ${h}h ${m}m` : `resets in ${h}h`;
}

// ---- Dev server / commits --------------------------------------------------

export function devStatusTitle(status: DevServerStatus): string {
    const parts = [`Dev server ${status.state}`];
    if (status.command) {
        parts.push(`· ${status.command}`);
    }
    if (status.url) {
        parts.push(`· ${status.url}`);
    }
    return parts.join(" ");
}

/**
 * Coarse "2 hours ago" for a commit date; falls back to the date itself.
 *
 * `locale` defaults to the browser's, which is what the UI wants — it is a
 * parameter only so callers (tests) can pin the wording.
 */
export function relativeTime(iso: string, locale?: string): string {
    const then = Date.parse(iso);
    if (Number.isNaN(then)) {
        return iso;
    }
    const format = (value: number, unit: Intl.RelativeTimeFormatUnit) =>
        new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(Math.round(value), unit);

    // Each entry is the unit and how many of it make up the next one up.
    const units: [Intl.RelativeTimeFormatUnit, number][] = [
        ["second", 60], ["minute", 60], ["hour", 24], ["day", 7], ["week", 4.35], ["month", 12]
    ];
    let value = Math.round((then - Date.now()) / 1000);
    for (const [unit, size] of units) {
        if (Math.abs(value) < size) {
            return format(value, unit);
        }
        value /= size;
    }
    // Anything that outgrew every unit above is measured in years.
    return format(value, "year");
}

// ---- Tool-call cards -------------------------------------------------------

/** Last path segment, for compact workspace labels. */
export function basename(p: string): string {
    const parts = p.replace(/\/$/, "").split("/");
    return parts[parts.length - 1] || p;
}

/** Strip the workspace root prefix so paths display relative to the repo. */
export function relativizePath(value: string, workspaceRoot: string): string {
    const root = workspaceRoot.replace(/\/$/, "");
    if (value === root) return ".";
    if (value.startsWith(`${root}/`)) return value.slice(root.length + 1);
    return value;
}

/** A one-line human summary of a tool call (file path, command, pattern…). */
export function toolSummary(call: ToolCallBlock, workspaceRoot: string): string {
    try {
        const input = JSON.parse(call.inputJson) as Record<string, unknown>;
        for (const key of ["file_path", "command", "pattern", "path", "query", "description", "prompt", "url"]) {
            const raw = input[key];
            if (typeof raw === "string" && raw) {
                const value = (key === "file_path" || key === "path") && workspaceRoot
                    ? relativizePath(raw, workspaceRoot)
                    : raw;
                return value.length > 80 ? `${value.slice(0, 80)}…` : value;
            }
        }
    } catch {
        // Input still streaming or not JSON — no summary yet.
    }
    return "";
}

/** How much of a tool result the card shows before truncating. */
const RESULT_PREVIEW_LIMIT = 4000;

/** Clip an oversized tool result, noting the full size. Undefined = still running. */
export function previewToolResult(result: string | undefined): string | undefined {
    if (result === undefined || result.length <= RESULT_PREVIEW_LIMIT) {
        return result;
    }
    return `${result.slice(0, RESULT_PREVIEW_LIMIT)}\n… (${result.length.toLocaleString()} chars total)`;
}
