import fs from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { addRepo, browseDirectory, isKnownRepo, listRepos, removeRepo } from "../../server/repos.ts";
import { initRepo } from "../helpers/git.ts";
import { TEST_DATA_DIR, TEST_HOME_DIR, TEST_WORKSPACE_DIR, sandboxDir } from "../setup/server.ts";

const REPOS_FILE = path.join(TEST_DATA_DIR, "repos.json");

/** Overwrite the persisted registry with arbitrary content. */
function writeRegistry(content: unknown): void {
    fs.writeFileSync(REPOS_FILE, typeof content === "string" ? content : JSON.stringify(content));
}

const readRegistry = (): unknown => JSON.parse(fs.readFileSync(REPOS_FILE, "utf8"));

beforeEach(() => {
    fs.rmSync(REPOS_FILE, { force: true });
});

describe("listRepos", () => {
    it("always lists the default workspace first, even with no registry file", () => {
        expect(listRepos()).toEqual([{
            path: TEST_WORKSPACE_DIR,
            name: path.basename(TEST_WORKSPACE_DIR),
            isDefault: true,
            // The sandbox workspace is a plain directory, not a checkout.
            missing: true
        }]);
    });

    it("appends the persisted extras in order", async () => {
        const first = await initRepo(sandboxDir("extra-first"));
        const second = await initRepo(sandboxDir("extra-second"));
        writeRegistry([first, second]);

        expect(listRepos().map(r => r.path)).toEqual([TEST_WORKSPACE_DIR, first, second]);
        expect(listRepos()[1]).toEqual({ path: first, name: "extra-first" });
    });

    it("resolves relative entries and drops a duplicate of the default workspace", async () => {
        const extra = await initRepo(sandboxDir("extra-rel"));
        writeRegistry([TEST_WORKSPACE_DIR, path.relative(process.cwd(), extra)]);

        expect(listRepos().map(r => r.path)).toEqual([TEST_WORKSPACE_DIR, extra]);
    });

    it("flags a registered repo whose .git has disappeared", async () => {
        const extra = await initRepo(sandboxDir("extra-vanishing"));
        writeRegistry([extra]);
        fs.rmSync(path.join(extra, ".git"), { recursive: true });

        expect(listRepos()[1]).toMatchObject({ path: extra, missing: true });
    });

    it("ignores an unreadable, corrupt or non-array registry", () => {
        expect(listRepos()).toHaveLength(1); // no file at all
        writeRegistry("{ not json");
        expect(listRepos()).toHaveLength(1);
        writeRegistry({ paths: ["/tmp"] });
        expect(listRepos()).toHaveLength(1);
    });

    it("filters out entries that are not strings", async () => {
        const extra = await initRepo(sandboxDir("extra-mixed"));
        writeRegistry([42, null, extra]);

        expect(listRepos().map(r => r.path)).toEqual([TEST_WORKSPACE_DIR, extra]);
    });
});

describe("isKnownRepo", () => {
    it("recognises the default workspace and registered extras", async () => {
        const extra = await initRepo(sandboxDir("known-extra"));
        writeRegistry([extra]);

        expect(isKnownRepo(TEST_WORKSPACE_DIR)).toBe(true);
        expect(isKnownRepo(path.relative(process.cwd(), extra))).toBe(true);
        expect(isKnownRepo(sandboxDir("stranger"))).toBe(false);
    });
});

describe("addRepo", () => {
    it("persists a new repository and returns the updated registry", async () => {
        const extra = await initRepo(sandboxDir("added"));

        const repos = await addRepo(extra);
        expect(repos.map(r => r.path)).toEqual([TEST_WORKSPACE_DIR, extra]);
        expect(readRegistry()).toEqual([extra]);
    });

    it("does not write the registry again for an already-known repository", async () => {
        const extra = await initRepo(sandboxDir("added-twice"));
        await addRepo(extra);
        const before = fs.readFileSync(REPOS_FILE, "utf8");

        expect((await addRepo(extra)).map(r => r.path)).toEqual([TEST_WORKSPACE_DIR, extra]);
        expect(fs.readFileSync(REPOS_FILE, "utf8")).toBe(before);
    });

    it("rejects a path that is not a git repository", async () => {
        const plain = sandboxDir("not-a-repo");
        await expect(addRepo(plain)).rejects.toThrow(`Not a git repository: ${plain}`);
        expect(fs.existsSync(REPOS_FILE)).toBe(false);
    });
});

describe("removeRepo", () => {
    it("deregisters an extra repository without touching it on disk", async () => {
        const extra = await initRepo(sandboxDir("removable"));
        const other = await initRepo(sandboxDir("kept"));
        writeRegistry([extra, other]);

        expect(removeRepo(extra).map(r => r.path)).toEqual([TEST_WORKSPACE_DIR, other]);
        expect(readRegistry()).toEqual([other]);
        expect(fs.existsSync(path.join(extra, ".git"))).toBe(true);
    });

    it("refuses to remove the default workspace", () => {
        expect(() => removeRepo(TEST_WORKSPACE_DIR)).toThrow(/default workspace repository cannot be removed/);
    });

    it("refuses to remove a repository that is not registered", () => {
        const stranger = sandboxDir("unregistered");
        expect(() => removeRepo(stranger)).toThrow(`Not a registered repository: ${stranger}`);
    });
});

describe("browseDirectory", () => {
    /** A directory holding every entry kind the browser has to decide about. */
    function browsable(): string {
        const dir = sandboxDir();
        fs.mkdirSync(path.join(dir, "alpha"));
        fs.mkdirSync(path.join(dir, "beta", ".git"), { recursive: true });
        fs.mkdirSync(path.join(dir, ".hidden"));
        fs.writeFileSync(path.join(dir, "plain.txt"), "file\n");
        fs.symlinkSync(path.join(dir, "alpha"), path.join(dir, "linked"));
        fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "dangling"));
        return dir;
    }

    it("lists subdirectories only, flagging git repositories", () => {
        const dir = browsable();

        const listing = browseDirectory(dir);
        expect(listing).toEqual({
            path: dir,
            parent: path.dirname(dir),
            isRepo: false,
            entries: [
                { name: "alpha", path: path.join(dir, "alpha"), isRepo: false },
                { name: "beta", path: path.join(dir, "beta"), isRepo: true },
                // Symlinks are followed; the dangling one and the plain file are
                // skipped, as are hidden entries.
                { name: "linked", path: path.join(dir, "linked"), isRepo: false }
            ]
        });
    });

    it("flags the listed directory itself when it is a repository", async () => {
        const repo = await initRepo(sandboxDir("browsed-repo"));
        expect(browseDirectory(repo).isRepo).toBe(true);
    });

    it("defaults to the home directory when no path is given", () => {
        fs.mkdirSync(path.join(TEST_HOME_DIR, "projects"), { recursive: true });

        for (const listing of [browseDirectory(), browseDirectory("   ")]) {
            expect(listing.path).toBe(TEST_HOME_DIR);
            expect(listing.entries.map(e => e.name)).toContain("projects");
        }
    });

    it("omits the parent at the filesystem root", () => {
        const listing = browseDirectory("/");
        expect(listing.path).toBe("/");
        expect(listing.parent).toBeUndefined();
    });

    it("throws for a directory that cannot be read", () => {
        expect(() => browseDirectory(path.join(sandboxDir(), "absent"))).toThrow(/ENOENT/);
    });
});
