/**
 * Read-only git inspection for the diff-review panel. Runs `git` in a chat's
 * workspace directory to collect the uncommitted working-tree diff vs HEAD,
 * plus untracked files, and parses the unified-diff output into a structured
 * shape the client can render as an expandable, color-coded review. The same
 * parser serves the history section, which lists the branch's recent commits
 * and the diff each one introduced.
 *
 * All operations are read-only: no index or working-tree state is mutated.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { CommitInfo, CommitLogResponse, DiffFile, DiffHunk, DiffLine, DiffResponse } from "../shared/protocol.ts";

const run = promisify(execFile);

/** The well-known empty-tree object — used as the diff base before the first commit. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Previewable image extensions → MIME type. */
const IMAGE_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml"
};

/** MIME type for a path's extension, or undefined if it isn't a previewable image. */
function imageMime(p: string): string | undefined {
    return IMAGE_MIME[path.extname(p).toLowerCase()];
}

/** True when the path is a previewable image type. */
export function isImagePath(p: string): boolean {
    return imageMime(p) !== undefined;
}

/** Run a git command in `dir`, returning stdout (empty string on failure). */
async function git(dir: string, args: string[]): Promise<string> {
    try {
        const { stdout } = await run("git", args, {
            cwd: dir,
            maxBuffer: 64 * 1024 * 1024
        });
        return stdout;
    } catch {
        // `git diff` exits non-zero only on real errors here (not on "differences
        // found", which is exit 0 without --exit-code), so treat as no output.
        return "";
    }
}

/** Run a git command in `dir`, returning stdout as a Buffer (null on failure). */
async function gitBuffer(dir: string, args: string[]): Promise<Buffer | null> {
    try {
        const { stdout } = await run("git", args, {
            cwd: dir,
            maxBuffer: 64 * 1024 * 1024,
            encoding: "buffer"
        });
        return stdout as Buffer;
    } catch {
        return null;
    }
}

/** The diff base: HEAD if a commit exists, else the empty tree (fresh repo). */
async function diffBase(dir: string): Promise<string> {
    const head = await git(dir, ["rev-parse", "--verify", "HEAD"]);
    return head.trim() ? "HEAD" : EMPTY_TREE;
}

/** True when `dir` sits inside a git working tree. */
async function isWorkTree(dir: string): Promise<boolean> {
    return (await git(dir, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
}

/**
 * Read one side of an image file for preview. `new` is the working-tree file on
 * disk; `old` is its content at the diff base (via `git show`). Returns null for
 * non-image paths, paths escaping the workspace, or missing content — the caller
 * turns that into a 404. Read-only.
 */
export async function readImageBlob(
    dir: string,
    rel: string,
    side: "old" | "new"
): Promise<{ data: Buffer; contentType: string } | null> {
    const contentType = imageMime(rel);
    if (!contentType) {
        return null; // refuse anything that isn't a known image type
    }
    // Path-traversal guard: the resolved path must stay inside the workspace.
    const root = path.resolve(dir);
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) {
        return null;
    }

    if (side === "new") {
        try {
            return { data: fs.readFileSync(abs), contentType };
        } catch {
            return null; // deleted or unreadable
        }
    }

    const data = await gitBuffer(dir, ["show", `${await diffBase(dir)}:${rel}`]);
    return data ? { data, contentType } : null;
}

/** Collect the uncommitted diff of `dir` vs HEAD, including untracked files. */
export async function getWorkspaceDiff(dir: string): Promise<DiffResponse> {
    if (!await isWorkTree(dir)) {
        return { isRepo: false, files: [] };
    }

    const diffText = await git(dir, ["diff", "--no-color", await diffBase(dir)]);
    const files = parseUnifiedDiff(diffText);

    // Untracked files aren't in `git diff`; read them from disk as pure additions.
    const untracked = await git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const rel of untracked.split("\0").filter(Boolean)) {
        files.push(untrackedFile(dir, rel));
    }

    // Flag image files so the client renders a preview instead of a text diff.
    for (const f of files) {
        f.image = isImagePath(f.path);
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    return { isRepo: true, files };
}

/** Build a DiffFile for an untracked path by reading its content as all-additions. */
function untrackedFile(dir: string, rel: string): DiffFile {
    const abs = path.join(dir, rel);
    let hunks: DiffHunk[] = [];
    let additions = 0;
    let binary = false;
    try {
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) {
            binary = true;
        } else if (buf.length > 0) {
            const text = buf.toString("utf8");
            const rawLines = text.split("\n");
            // A trailing newline yields a final empty element that isn't a line.
            if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
                rawLines.pop();
            }
            additions = rawLines.length;
            hunks = [{
                header: `@@ -0,0 +1,${additions} @@`,
                lines: rawLines.map((content): DiffLine => ({ kind: "add", content }))
            }];
        }
    } catch {
        // File vanished between listing and reading — show it empty.
    }
    return { path: rel, status: "untracked", additions, deletions: 0, binary, hunks };
}

// ---- Commit history --------------------------------------------------------

/** How many commits the history section lists by default. */
const COMMIT_LOG_LIMIT = 25;

/**
 * Separators for `git log --format`. Commit messages are arbitrary text, so the
 * fields are delimited by control characters that cannot occur in one rather
 * than by newlines or a printable string.
 */
const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";

/** Recent commits reachable from HEAD, newest first, plus the branch HEAD is on. */
export async function getCommitLog(dir: string, limit = COMMIT_LOG_LIMIT): Promise<CommitLogResponse> {
    if (!await isWorkTree(dir)) {
        return { isRepo: false, commits: [] };
    }

    // Empty on a detached HEAD — that's how we tell the two apart. It also
    // succeeds on a fresh repo with no commits, where `git log` returns nothing.
    const branch = (await git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();

    const format = ["%H", "%h", "%an", "%aI", "%s"].join(FIELD_SEP) + RECORD_SEP;
    const out = await git(dir, ["log", `--max-count=${limit}`, `--format=${format}`]);

    const commits: CommitInfo[] = [];
    for (const record of out.split(RECORD_SEP)) {
        // Each record but the first is preceded by the newline `git log` adds.
        const fields = record.replace(/^\r?\n/, "").split(FIELD_SEP);
        if (fields.length < 5) {
            continue; // trailing empty chunk after the last separator
        }
        const [hash, shortHash, author, date, ...subject] = fields;
        // The subject is last, so re-join in the (impossible in practice) case
        // that it contained the field separator itself.
        commits.push({ hash, shortHash, author, date, subject: subject.join(FIELD_SEP) });
    }

    return branch ? { isRepo: true, branch, commits } : { isRepo: true, detached: true, commits };
}

/**
 * The diff a single commit introduced, against its first parent (or the empty
 * tree for a root commit). Returns no files for an unknown revision.
 */
export async function getCommitDiff(dir: string, rev: string): Promise<DiffResponse> {
    if (!await isWorkTree(dir)) {
        return { isRepo: false, files: [] };
    }
    // Only accept a plain object id. The value reaches `git` as an argument, so
    // this keeps ref syntax (`HEAD@{…}`) and option-looking values (`--x`) out.
    if (!/^[0-9a-f]{4,40}$/.test(rev)) {
        return { isRepo: true, files: [] };
    }

    const commit = (await git(dir, ["rev-parse", "--verify", `${rev}^{commit}`])).trim();
    if (!commit) {
        return { isRepo: true, files: [] };
    }
    const parent = (await git(dir, ["rev-parse", "--verify", `${commit}^`])).trim() || EMPTY_TREE;

    const files = parseUnifiedDiff(await git(dir, ["diff", "--no-color", parent, commit]));
    // Deliberately no `image` flag: the blob route serves the working tree and
    // the diff base, neither of which is this commit, so an image change here
    // falls back to the plain "binary file" row rather than a wrong preview.
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { isRepo: true, files };
}

/** Parse `git diff` unified output into per-file structured diffs. */
function parseUnifiedDiff(text: string): DiffFile[] {
    const files: DiffFile[] = [];
    const lines = text.split("\n");
    let current: DiffFile | null = null;
    let hunk: DiffHunk | null = null;

    const pushHunk = () => {
        if (current && hunk) {
            current.hunks.push(hunk);
            hunk = null;
        }
    };

    for (const line of lines) {
        if (line.startsWith("diff --git ")) {
            pushHunk();
            if (current) {
                files.push(current);
            }
            const paths = parseDiffGitPaths(line);
            current = {
                path: paths.newPath,
                status: "modified",
                additions: 0,
                deletions: 0,
                binary: false,
                hunks: []
            };
            continue;
        }
        if (!current) {
            continue;
        }

        if (line.startsWith("new file mode")) {
            current.status = "added";
        } else if (line.startsWith("deleted file mode")) {
            current.status = "deleted";
        } else if (line.startsWith("rename from ")) {
            current.oldPath = line.slice("rename from ".length);
            current.status = "renamed";
        } else if (line.startsWith("rename to ")) {
            current.path = line.slice("rename to ".length);
            current.status = "renamed";
        } else if (line.startsWith("Binary files ")) {
            current.binary = true;
        } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
            // File path markers — the reliable paths already came from `diff --git`.
            pushHunk();
        } else if (line.startsWith("@@")) {
            pushHunk();
            hunk = { header: line, lines: [] };
        } else if (hunk) {
            if (line.startsWith("+")) {
                current.additions++;
                hunk.lines.push({ kind: "add", content: line.slice(1) });
            } else if (line.startsWith("-")) {
                current.deletions++;
                hunk.lines.push({ kind: "del", content: line.slice(1) });
            } else if (line.startsWith(" ")) {
                hunk.lines.push({ kind: "context", content: line.slice(1) });
            }
            // "\ No newline at end of file" and blank trailing lines are ignored.
        }
    }
    pushHunk();
    if (current) {
        files.push(current);
    }
    return files;
}

/**
 * Extract old/new paths from a `diff --git a/x b/y` line. Uses the b/ marker to
 * split so paths containing " b/" don't confuse the parse; falls back to the
 * a/ b/ prefixes stripped.
 */
function parseDiffGitPaths(line: string): { oldPath: string; newPath: string } {
    const body = line.slice("diff --git ".length);
    const marker = body.indexOf(" b/");
    if (marker !== -1) {
        const oldPath = body.slice(0, marker).replace(/^a\//, "");
        const newPath = body.slice(marker + 1).replace(/^b\//, "");
        return { oldPath, newPath };
    }
    return { oldPath: body, newPath: body };
}
