/**
 * The repository registry: which repos chats may work in. The server's default
 * workspace (WORKSPACE_DIR) is always first; additional repos are persisted in
 * DATA_DIR/repos.json and can be added via `POST /api/repos`. This is the seam
 * that grows the single-workspace deployment into a multi-repository one — the
 * worktree machinery works identically against any registered repo.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FsEntry, FsListing, RepoInfo } from "../shared/protocol.ts";
import { DATA_DIR, WORKSPACE_DIR } from "./config.ts";
import { assertGitRepo } from "./worktrees.ts";

const reposFile = () => path.join(DATA_DIR, "repos.json");

/** The persisted extra repo paths (absolute), excluding the default workspace. */
function loadExtras(): string[] {
    try {
        const raw = JSON.parse(fs.readFileSync(reposFile(), "utf8")) as unknown;
        if (!Array.isArray(raw)) {
            return [];
        }
        return raw.filter((p): p is string => typeof p === "string").map(p => path.resolve(p));
    } catch {
        return [];
    }
}

/**
 * Cheap sync health check: a repo checkout has a `.git` directory (or a `.git`
 * file, if the checkout is itself a worktree). Catches moved/deleted repos
 * without paying for a `git` subprocess on every registry read.
 */
function looksLikeRepo(p: string): boolean {
    return fs.existsSync(path.join(p, ".git"));
}

/** All registered repos, default workspace first, flagged when unhealthy. */
export function listRepos(): RepoInfo[] {
    const extras = loadExtras().filter(p => p !== WORKSPACE_DIR);
    const entry = (p: string, isDefault: boolean): RepoInfo => ({
        path: p,
        name: path.basename(p),
        ...(isDefault ? { isDefault: true } : {}),
        ...(looksLikeRepo(p) ? {} : { missing: true })
    });
    return [entry(WORKSPACE_DIR, true), ...extras.map(p => entry(p, false))];
}

/** True when `repo` resolves to a registered repository. */
export function isKnownRepo(repo: string): boolean {
    const abs = path.resolve(repo);
    return listRepos().some(r => r.path === abs);
}

/** Validate and persist a new repo path; returns the updated registry. */
export async function addRepo(repo: string): Promise<RepoInfo[]> {
    const abs = path.resolve(repo);
    await assertGitRepo(abs);
    if (!isKnownRepo(abs)) {
        fs.writeFileSync(reposFile(), JSON.stringify([...loadExtras(), abs], null, 2));
    }
    return listRepos();
}

/**
 * Deregister a repo; returns the updated registry. Only the registry entry is
 * removed — the repository itself (and any chats already working in it, which
 * keep their stored workspace path) is untouched.
 */
export function removeRepo(repo: string): RepoInfo[] {
    const abs = path.resolve(repo);
    if (abs === WORKSPACE_DIR) {
        throw new Error("The default workspace repository cannot be removed.");
    }
    const extras = loadExtras();
    const next = extras.filter(p => p !== abs);
    if (next.length === extras.length) {
        throw new Error(`Not a registered repository: ${abs}`);
    }
    fs.writeFileSync(reposFile(), JSON.stringify(next, null, 2));
    return listRepos();
}

/**
 * One directory level of the server's filesystem, for the repo-picker dialog:
 * subdirectories only, hidden entries skipped, git repos flagged. Defaults to
 * the machine user's home directory. Throws on unreadable paths (missing,
 * permission denied) — the route maps that to a 400.
 */
export function browseDirectory(target?: string): FsListing {
    const dir = path.resolve(target?.trim() || os.homedir());
    const entries: FsEntry[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) {
            continue;
        }
        let isDirectory = entry.isDirectory();
        if (entry.isSymbolicLink()) {
            try {
                isDirectory = fs.statSync(path.join(dir, entry.name)).isDirectory();
            } catch {
                continue; // dangling symlink
            }
        }
        if (!isDirectory) {
            continue;
        }
        const full = path.join(dir, entry.name);
        entries.push({ name: entry.name, path: full, isRepo: looksLikeRepo(full) });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const parent = path.dirname(dir);
    return {
        path: dir,
        ...(parent !== dir ? { parent } : {}),
        isRepo: looksLikeRepo(dir),
        entries
    };
}
