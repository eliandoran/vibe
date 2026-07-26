/** Markdown → sanitized HTML for assistant messages. */

import DOMPurify from "dompurify";
import { marked } from "marked";

marked.setOptions({
    gfm: true,
    breaks: true
});

export function renderMarkdown(text: string): string {
    const html = marked.parse(text, { async: false });
    return DOMPurify.sanitize(html);
}
