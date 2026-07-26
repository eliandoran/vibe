/**
 * The repository registry: which repos chats may work in. The server's default
 * workspace (WORKSPACE_DIR) is always first; additional repos are persisted in
 * DATA_DIR/repos.json and can be added via `POST /api/repos`. This is the seam
 * that grows the single-workspace deployment into a multi-repository one — the
 * worktree machinery works identically against any registered repo.
 */

import fs from "node:fs";
import path from "node:path";

import type { RepoInfo } from "../shared/protocol.ts";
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

/** All registered repos, default workspace first. */
export function listRepos(): RepoInfo[] {
    const extras = loadExtras().filter(p => p !== WORKSPACE_DIR);
    return [
        { path: WORKSPACE_DIR, name: path.basename(WORKSPACE_DIR), isDefault: true },
        ...extras.map(p => ({ path: p, name: path.basename(p) }))
    ];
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
