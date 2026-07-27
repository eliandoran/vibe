import { describe, expect, it } from "vitest";

import { renderMarkdown } from "../../client/src/markdown.ts";

describe("renderMarkdown", () => {
    it("renders basic markdown", () => {
        expect(renderMarkdown("# Title")).toContain("<h1>Title</h1>");
        expect(renderMarkdown("**bold** and `code`")).toContain("<strong>bold</strong>");
    });

    it("renders an empty document as an empty string", () => {
        expect(renderMarkdown("")).toBe("");
    });

    it("turns a single newline into a line break", () => {
        expect(renderMarkdown("one\ntwo")).toContain("<br>");
    });

    it("renders GFM tables, strikethrough and task lists", () => {
        const html = renderMarkdown("| a | b |\n| - | - |\n| 1 | 2 |");
        expect(html).toContain("<table>");
        expect(html).toContain("<th>a</th>");
        expect(renderMarkdown("~~gone~~")).toContain("<del>gone</del>");
        expect(renderMarkdown("- [x] done")).toContain("checkbox");
    });

    it("renders fenced code blocks with the language class", () => {
        expect(renderMarkdown("```ts\nconst a = 1;\n```")).toContain('class="language-ts"');
    });

    it("strips script tags", () => {
        const html = renderMarkdown("hello <script>alert(1)</script>");
        expect(html).not.toContain("<script");
        expect(html).not.toContain("alert(1)");
    });

    it("strips event-handler attributes", () => {
        const html = renderMarkdown('<img src="x" onerror="alert(1)">');
        expect(html).not.toContain("onerror");
        expect(html).toContain("<img");
    });

    it("escapes raw html inside code spans rather than executing it", () => {
        expect(renderMarkdown("`<script>`")).toContain("&lt;script&gt;");
    });
});
