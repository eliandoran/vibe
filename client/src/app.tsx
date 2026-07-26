import { useCallback, useEffect, useRef, useState } from "preact/hooks";

import type { ChatSummary, ContentBlock, ModelOption, StoredChat, StoredMessage, ToolCallBlock } from "../../shared/protocol.ts";
import { messageText } from "../../shared/protocol.ts";
import { applyChunk, newAssistantMessage } from "../../shared/assembly.ts";
import { createChat, fetchChat, fetchChats, fetchModels, fetchWorkspace, removeChat, streamTurn, updateChat } from "./api.ts";
import { renderMarkdown } from "./markdown.ts";

function getInitialTheme(): "light" | "dark" {
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

export function App() {
    const [theme, setTheme] = useState<"light" | "dark">(getInitialTheme);
    const [workspace, setWorkspace] = useState("");
    const [models, setModels] = useState<ModelOption[]>([]);
    const [chats, setChats] = useState<ChatSummary[]>([]);
    const [chat, setChat] = useState<StoredChat | null>(null);
    const [pendingModel, setPendingModel] = useState<string | undefined>(undefined);
    const [input, setInput] = useState("");
    const [streaming, setStreaming] = useState(false);
    // The in-flight assistant message lives in a ref (mutated per chunk); the
    // tick counter forces a re-render after each mutation.
    const liveMessage = useRef<StoredMessage | null>(null);
    const [, setTick] = useState(0);
    const bump = () => setTick(t => t + 1);
    const abortRef = useRef<AbortController | null>(null);
    const scrollRef = useRef<HTMLDivElement>(null);

    const refreshChats = useCallback(async () => {
        setChats((await fetchChats()).chats);
    }, []);

    useEffect(() => {
        fetchWorkspace().then(w => setWorkspace(w.path)).catch(() => {});
        fetchModels().then(m => setModels(m.models)).catch(() => {});
        refreshChats().catch(() => {});
    }, [refreshChats]);

    // Keep the timeline pinned to the bottom while streaming (unless the user scrolled up).
    useEffect(() => {
        const el = scrollRef.current;
        if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
            el.scrollTop = el.scrollHeight;
        }
    });

    const openChat = useCallback(async (id: string) => {
        if (streaming) {
            return;
        }
        setChat(await fetchChat(id));
    }, [streaming]);

    const newChat = useCallback(() => {
        if (!streaming) {
            setChat(null);
        }
    }, [streaming]);

    const deleteChatById = useCallback(async (id: string) => {
        await removeChat(id);
        if (chat?.id === id) {
            setChat(null);
        }
        await refreshChats();
    }, [chat, refreshChats]);

    const stop = useCallback(() => abortRef.current?.abort(), []);

    const send = useCallback(async () => {
        const text = input.trim();
        if (!text || streaming) {
            return;
        }

        // Lazily create the chat on first send.
        let current = chat;
        if (!current) {
            current = await createChat(pendingModel);
            setChat(current);
        }

        const userMessage: StoredMessage = { role: "user", content: text };
        const priorMessages = [...current.messages, userMessage];
        const wireMessages = priorMessages.map(m => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content : messageText(m.content)
        }));

        const assistant = newAssistantMessage();
        liveMessage.current = assistant;
        setChat({ ...current, messages: priorMessages });
        setInput("");
        setStreaming(true);

        const abort = new AbortController();
        abortRef.current = abort;

        // The server persists the turn (user + assistant) as it streams, so
        // there is nothing to save here — just settle local state and resync
        // the chat list to pick up the server-set title and ordering.
        const finalize = async () => {
            liveMessage.current = null;
            setStreaming(false);
            abortRef.current = null;
            const blocks = assistant.content as ContentBlock[];
            if (blocks.length === 0 && !assistant.error) {
                blocks.push({ type: "text", content: "*(stopped before any output)*" });
            }
            const title = current.title === "New chat" ? text.slice(0, 60) : current.title;
            setChat({ ...current, title, messages: [...priorMessages, assistant] });
            await refreshChats().catch(() => {});
        };

        try {
            await streamTurn(wireMessages, current.id, current.model, chunk => {
                applyChunk(assistant, chunk);
                bump();
            }, abort.signal);
            await finalize();
        } catch (e) {
            if (!(e instanceof DOMException && e.name === "AbortError")) {
                assistant.error = e instanceof Error ? e.message : String(e);
            }
            await finalize();
        }
    }, [chat, input, streaming, refreshChats, pendingModel]);

    const onInputKeyDown = useCallback((e: KeyboardEvent) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            send();
        }
    }, [send]);

    const toggleTheme = useCallback(() => {
        const next = theme === "light" ? "dark" : "light";
        document.documentElement.setAttribute("data-theme", next);
        localStorage.setItem("theme", next);
        setTheme(next);
    }, [theme]);

    const setModel = useCallback((model: string) => {
        if (!chat) {
            setPendingModel(model);
            return;
        }
        setChat({ ...chat, model });
        updateChat(chat.id, { model }).catch(() => {});
    }, [chat]);

    const messages = chat
        ? (liveMessage.current ? [...chat.messages, liveMessage.current] : chat.messages)
        : [];
    const defaultModel = models.find(m => m.isDefault)?.id ?? models[0]?.id;

    return (
        <div class="layout">
            <aside class="sidebar">
                <button class="new-chat" onClick={newChat} disabled={streaming}>+ New chat</button>
                <div class="chat-list">
                    {chats.map(c => (
                        <ChatListItem key={c.id} chat={c} active={c.id === chat?.id}
                            onOpen={() => openChat(c.id)} onDelete={() => deleteChatById(c.id)} />
                    ))}
                </div>
                <div class="workspace" title={workspace}>📁 {workspace}</div>
            </aside>
            <main class="main">
                <header class="topbar">
                    <span class="chat-title">{chat?.title ?? "New chat"}</span>
                    <div class="topbar-actions">
                        <select class="model-picker" disabled={streaming}
                            value={chat?.model ?? pendingModel ?? defaultModel}
                            onChange={e => setModel((e.target as HTMLSelectElement).value)}>
                            {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                        </select>
                        <button class="theme-toggle" title="Toggle theme" onClick={toggleTheme}>
                            {theme === "light" ? "🌙" : "☀️"}
                        </button>
                    </div>
                </header>
                <div class="timeline" ref={scrollRef}>
                    {messages.length === 0 && (
                        <div class="empty">
                            <h1>🌀 vibe</h1>
                            <p>Chat with Claude Code about the workspace repo. It can read, edit, run — no questions asked.</p>
                        </div>
                    )}
                    {messages.map((m, i) => <MessageView key={i} message={m} />)}
                </div>
                <footer class="input-bar">
                    <textarea
                        value={input}
                        placeholder="Describe what to build or ask about the repo… (Enter to send, Shift+Enter for a new line)"
                        onInput={e => setInput((e.target as HTMLTextAreaElement).value)}
                        onKeyDown={onInputKeyDown}
                        rows={Math.min(8, Math.max(2, input.split("\n").length))}
                    />
                    {streaming
                        ? <button class="stop" onClick={stop}>■ Stop</button>
                        : <button class="send" onClick={send} disabled={!input.trim()}>Send</button>}
                </footer>
            </main>
        </div>
    );
}

function ChatListItem({ chat, active, onOpen, onDelete }: {
    chat: ChatSummary;
    active: boolean;
    onOpen: () => void;
    onDelete: () => void;
}) {
    return (
        <div class={`chat-item ${active ? "active" : ""}`} onClick={onOpen}>
            <span class="chat-item-title">{chat.title}</span>
            <button class="chat-item-delete" title="Delete chat"
                onClick={e => { e.stopPropagation(); onDelete(); }}>×</button>
        </div>
    );
}

function MessageView({ message }: { message: StoredMessage }) {
    if (message.role === "user") {
        return <div class="message user">{typeof message.content === "string" ? message.content : messageText(message.content)}</div>;
    }
    const blocks: ContentBlock[] = typeof message.content === "string"
        ? [{ type: "text", content: message.content }]
        : message.content;
    return (
        <div class="message assistant">
            {blocks.map((block, i) => {
                switch (block.type) {
                    case "text":
                        return <div key={i} class="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(block.content) }} />;
                    case "thinking":
                        return (
                            <details key={i} class="thinking">
                                <summary>Thinking…</summary>
                                <div class="thinking-body">{block.content}</div>
                            </details>
                        );
                    case "tool_call":
                        return <ToolCallCard key={i} call={block} />;
                }
            })}
            {message.error && <div class="error-banner">⚠ {message.error}</div>}
            {message.usage && (
                <div class="usage">
                    {message.usage.model} · {message.usage.promptTokens.toLocaleString()} in / {message.usage.completionTokens.toLocaleString()} out
                </div>
            )}
        </div>
    );
}

/** How much of a tool result to show before truncating the preview. */
const RESULT_PREVIEW_LIMIT = 4000;

function ToolCallCard({ call }: { call: ToolCallBlock }) {
    const summary = toolSummary(call);
    const running = call.result === undefined;
    const result = call.result !== undefined && call.result.length > RESULT_PREVIEW_LIMIT
        ? `${call.result.slice(0, RESULT_PREVIEW_LIMIT)}\n… (${call.result.length.toLocaleString()} chars total)`
        : call.result;
    return (
        <details class={`tool-call ${call.isError ? "tool-error" : ""}`}>
            <summary>
                <span class={`tool-status ${running ? "running" : call.isError ? "failed" : "ok"}`} />
                <span class="tool-name">{call.toolName}</span>
                {summary && <span class="tool-summary">{summary}</span>}
            </summary>
            <div class="tool-detail">
                {call.inputJson && <pre class="tool-input">{call.inputJson}</pre>}
                {result !== undefined && <pre class="tool-result">{result || "(empty result)"}</pre>}
            </div>
        </details>
    );
}

/** A one-line human summary of a tool call (file path, command, pattern…). */
function toolSummary(call: ToolCallBlock): string {
    try {
        const input = JSON.parse(call.inputJson) as Record<string, unknown>;
        for (const key of ["file_path", "command", "pattern", "path", "query", "description", "prompt", "url"]) {
            const value = input[key];
            if (typeof value === "string" && value) {
                return value.length > 80 ? `${value.slice(0, 80)}…` : value;
            }
        }
    } catch {
        // Input still streaming or not JSON — no summary yet.
    }
    return "";
}
