/** Per-line syntax highlighting for the diff view, backed by highlight.js. */

import DOMPurify from "dompurify";
import hljs from "highlight.js";

/** Map a file extension (or basename) to a highlight.js language name. */
const EXT_LANG: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    mts: "typescript",
    cts: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    json: "json",
    css: "css",
    scss: "scss",
    less: "less",
    html: "xml",
    htm: "xml",
    xml: "xml",
    svg: "xml",
    vue: "xml",
    md: "markdown",
    markdown: "markdown",
    py: "python",
    rb: "ruby",
    go: "go",
    rs: "rust",
    java: "java",
    kt: "kotlin",
    c: "c",
    h: "c",
    cpp: "cpp",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    cs: "csharp",
    php: "php",
    swift: "swift",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    fish: "bash",
    sql: "sql",
    yml: "yaml",
    yaml: "yaml",
    toml: "ini",
    ini: "ini",
    dockerfile: "dockerfile",
    makefile: "makefile",
};

/** Basenames with no extension that still map to a language. */
const NAME_LANG: Record<string, string> = {
    dockerfile: "dockerfile",
    makefile: "makefile",
    ".gitignore": "bash",
    ".env": "bash",
};

/** Determine the highlight.js language for a file path, or null if unknown. */
export function languageForPath(path: string): string | null {
    const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
    if (NAME_LANG[base]) return NAME_LANG[base];
    const dot = base.lastIndexOf(".");
    if (dot <= 0) return null;
    const ext = base.slice(dot + 1);
    const lang = EXT_LANG[ext];
    return lang && hljs.getLanguage(lang) ? lang : null;
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/**
 * Highlight a single diff line to sanitized HTML. Each line is highlighted
 * independently, so multi-line constructs (block comments, template literals)
 * won't carry context across lines — an accepted tradeoff for diff rendering.
 * Falls back to escaped plain text when the language is unknown.
 */
export function highlightLine(content: string, lang: string | null): string {
    if (!lang) return escapeHtml(content);
    try {
        const { value } = hljs.highlight(content, { language: lang, ignoreIllegals: true });
        return DOMPurify.sanitize(value);
    } catch {
        return escapeHtml(content);
    }
}
