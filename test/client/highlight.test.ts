import { describe, expect, it, vi } from "vitest";

import hljs from "highlight.js";

import { highlightLine, languageForPath } from "../../client/src/highlight.ts";

describe("languageForPath", () => {
    it("maps known extensions, case-insensitively", () => {
        expect(languageForPath("client/src/app.tsx")).toBe("typescript");
        expect(languageForPath("/repo/server/index.TS")).toBe("typescript");
        expect(languageForPath("style.scss")).toBe("scss");
        expect(languageForPath("index.html")).toBe("xml");
        expect(languageForPath("config.toml")).toBe("ini");
    });

    it("maps extension-less basenames by name", () => {
        expect(languageForPath("Dockerfile")).toBe("dockerfile");
        expect(languageForPath("/repo/Makefile")).toBe("makefile");
        expect(languageForPath("/repo/.gitignore")).toBe("bash");
        expect(languageForPath(".env")).toBe("bash");
    });

    it("returns null for an unknown extension", () => {
        expect(languageForPath("notes.xyz")).toBeNull();
    });

    it("returns null for a path with no dot at all", () => {
        expect(languageForPath("/repo/LICENSE")).toBeNull();
    });

    it("returns null for a dotfile whose only dot starts the name", () => {
        expect(languageForPath("/repo/.npmrc")).toBeNull();
    });

    it("returns null when highlight.js has no grammar registered for the mapped language", () => {
        vi.spyOn(hljs, "getLanguage").mockReturnValue(undefined);
        expect(languageForPath("main.rs")).toBeNull();
    });

    it("returns an empty-basename path as no language", () => {
        expect(languageForPath("")).toBeNull();
    });

    it("treats a path ending in a slash as having no basename", () => {
        expect(languageForPath("src/")).toBeNull();
    });
});

describe("highlightLine", () => {
    it("highlights a line in a known language", () => {
        const html = highlightLine("const a = 1;", "typescript");
        expect(html).toContain("hljs-keyword");
        expect(html).toContain("const");
    });

    it("escapes html metacharacters when the language is unknown", () => {
        expect(highlightLine('<div a="&b">', null)).toBe('&lt;div a="&amp;b"&gt;');
    });

    it("falls back to escaped text when highlighting throws", () => {
        vi.spyOn(hljs, "highlight").mockImplementation(() => {
            throw new Error("unknown language");
        });
        expect(highlightLine("<a> & <b>", "typescript")).toBe("&lt;a&gt; &amp; &lt;b&gt;");
    });

    it("sanitizes anything the grammar emits", () => {
        vi.spyOn(hljs, "highlight").mockReturnValue({ value: '<span onerror="alert(1)">x</span><script>y</script>' } as never);
        const html = highlightLine("x", "typescript");
        expect(html).not.toContain("onerror");
        expect(html).not.toContain("<script");
    });
});
