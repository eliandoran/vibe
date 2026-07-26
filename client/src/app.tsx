import { useCallback, useEffect, useRef, useState } from "preact/hooks";

import type { ChatSummary, CommitInfo, CommitLogResponse, ContentBlock, DevServerStatus, DiffFile, DiffResponse, EffortLevel, FsListing, ModelOption, RepoInfo, StoredChat, StoredMessage, ToolCallBlock, UsageLimit, UsageResponse, WorkspaceRequest } from "../../shared/protocol.ts";
import { DEFAULT_EFFORT, EFFORT_LEVELS, messageText } from "../../shared/protocol.ts";
import { applyChunk, newAssistantMessage } from "../../shared/assembly.ts";
import { addRepo as apiAddRepo, createChat, diffBlobUrl, fetchChat, fetchChats, fetchCommitDiff, fetchCommits, fetchDevServer, fetchDevServerLogs, fetchDiff, fetchFs, fetchModels, fetchRepos, fetchUsage, fetchWorkspace, removeChat, removeRepo as apiRemoveRepo, restartDevServer, startDevServer, stopDevServer, stopTurn as apiStopTurn, streamTurn, updateChat } from "./api.ts";
import { renderMarkdown } from "./markdown.ts";
import { highlightLine, languageForPath } from "./highlight.ts";

function getInitialTheme(): "light" | "dark" {
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

/** How often a reopened, still-generating chat re-fetches persisted state. */
const POLL_INTERVAL_MS = 1000;

/** Display labels for the reasoning-effort picker, same levels as Claude Code. */
const EFFORT_LABELS: Record<EffortLevel, string> = {
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra high",
    max: "Max"
};

type PanelTab = "dev" | "preview" | "diff";

/**
 * The repository a chat belongs to: a worktree chat's base repo, a shared
 * chat's own repo, or the default workspace when it has no workspace at all.
 * This is the sidebar's grouping key.
 */
function chatRepo(chat: ChatSummary, defaultRepo: string): string {
    return chat.workspace?.repo ?? chat.workspace?.path ?? defaultRepo;
}

interface ChatGroup {
    repo: string;
    name: string;
    chats: ChatSummary[];
}

/**
 * Bucket chats by repository, ordered to match the registry (so the sidebar
 * and the new-chat picker agree), with chats of deregistered or vanished
 * repos last — they must stay reachable, not disappear.
 */
function groupChats(chats: ChatSummary[], repos: RepoInfo[], defaultRepo: string): ChatGroup[] {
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

function loadCollapsed(): Set<string> {
    try {
        const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as unknown;
        return new Set(Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : []);
    } catch {
        return new Set();
    }
}

/**
 * The new-chat workspace picker's value: `sh:<repoPath>` (work directly in the
 * repo) or `wt:<repoPath>` (spin up a dedicated worktree). Decoded to the wire
 * shape on chat creation; the default repo's `sh:` choice maps to "no
 * workspace" — the classic shared-workspace chat.
 */
function workspaceRequestFrom(choice: string | undefined, repos: RepoInfo[]): WorkspaceRequest | undefined {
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

// The open conversation is reflected in the URL hash (#/c/<id>) so a refresh
// reopens the same note and back/forward navigate between visited chats.
function chatIdFromHash(): string | null {
    const m = location.hash.match(/^#\/c\/(.+)$/);
    return m ? decodeURIComponent(m[1]) : null;
}

/** Navigate to a chat (or the blank state), recording a history entry. */
function pushChatHash(id: string | null) {
    const target = id ? `#/c/${encodeURIComponent(id)}` : "#/";
    if (location.hash !== target) {
        location.hash = target;
    }
}

/** Align the URL with state already applied locally, without a history entry. */
function replaceChatHash(id: string | null) {
    const target = id ? `#/c/${encodeURIComponent(id)}` : "#/";
    if (location.hash !== target) {
        history.replaceState(null, "", target);
    }
}

/** How often the sidebar usage meter refreshes (the server caches for ~60s). */
const USAGE_POLL_MS = 90_000;

/**
 * Sidebar-footer meter for Claude subscription usage — the same 5-hour / weekly
 * quota Claude Code's own `/usage` shows. Global, slow-moving account state, so
 * it lives with the workspace chip rather than in the per-chat chrome.
 */
function UsageMeter() {
    const [usage, setUsage] = useState<UsageResponse | null>(null);

    useEffect(() => {
        let alive = true;
        const load = () => fetchUsage().then(u => { if (alive) setUsage(u); }).catch(() => {});
        load();
        const timer = window.setInterval(load, USAGE_POLL_MS);
        return () => { alive = false; window.clearInterval(timer); };
    }, []);

    if (!usage) {
        return <div class="usage-meter usage-meter--empty">Usage…</div>;
    }
    if (usage.limits.length === 0) {
        return <div class="usage-meter usage-meter--empty" title={usage.error}>{usage.error ?? "Usage unavailable"}</div>;
    }
    return (
        <div class="usage-meter">
            {usage.limits.map((l, i) => <UsageBar key={i} limit={l} />)}
            {usage.stale && <div class="usage-stale" title={usage.error}>last known values</div>}
        </div>
    );
}

function UsageBar({ limit }: { limit: UsageLimit }) {
    const level = limit.percent >= 90 || /crit|exceed|block/i.test(limit.severity) ? "crit"
        : limit.percent >= 75 || /warn|high/i.test(limit.severity) ? "warn"
            : "ok";
    const reset = resetText(limit.resetsAt);
    const label = usageLabel(limit);
    return (
        <div class="usage-row" title={reset ? `${label} · ${reset}` : label}>
            <span class="usage-label">{label}</span>
            <span class="usage-track">
                <span class={`usage-fill usage-fill--${level}`} style={{ width: `${limit.percent}%` }} />
            </span>
            <span class="usage-pct">{limit.percent}%</span>
        </div>
    );
}

function usageLabel(l: UsageLimit): string {
    if (l.group === "session") return "5h";
    if (l.group === "weekly") return l.scopeLabel ? `Wk · ${l.scopeLabel}` : "Weekly";
    const base = l.group.charAt(0).toUpperCase() + l.group.slice(1);
    return l.scopeLabel ? `${base} · ${l.scopeLabel}` : base;
}

/** "resets in 2h 5m" from an ISO timestamp, or undefined when unknown/past. */
function resetText(resetsAt?: string): string | undefined {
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

export function App() {
    const [theme, setTheme] = useState<"light" | "dark">(getInitialTheme);
    const [workspace, setWorkspace] = useState("");
    const [models, setModels] = useState<ModelOption[]>([]);
    const [repos, setRepos] = useState<RepoInfo[]>([]);
    const [chats, setChats] = useState<ChatSummary[]>([]);
    const [chat, setChat] = useState<StoredChat | null>(null);
    const [pendingModel, setPendingModel] = useState<string | undefined>(undefined);
    const [pendingEffort, setPendingEffort] = useState<EffortLevel | undefined>(undefined);
    const [pendingWorkspace, setPendingWorkspace] = useState<string | undefined>(undefined);
    const [input, setInput] = useState("");
    // chatId whose turn this client is live-streaming over SSE, or null. Only
    // the viewed chat is ever streamed live; navigating away detaches (below).
    const [streamingChatId, setStreamingChatId] = useState<string | null>(null);
    // The in-flight assistant message lives in a ref (mutated per chunk); the
    // tick counter forces a re-render after each mutation.
    const liveMessage = useRef<StoredMessage | null>(null);
    const [, setTick] = useState(0);
    const bump = () => setTick(t => t + 1);
    const [sidebarOpen, setSidebarOpen] = useState(false);
    const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(loadCollapsed);
    // The right side panel: closed, or open on one of its tabs.
    const [panelOpen, setPanelOpen] = useState(false);
    const [panelTab, setPanelTab] = useState<PanelTab>("diff");
    const [diff, setDiff] = useState<DiffResponse | null>(null);
    const [commits, setCommits] = useState<CommitLogResponse | null>(null);
    const [diffLoading, setDiffLoading] = useState(false);
    const [devStatus, setDevStatus] = useState<DevServerStatus | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    // Set while aborting the SSE fetch to *detach* (switch away) rather than to
    // stop the turn — tells finalize() not to clobber the newly-opened chat.
    const detachingRef = useRef(false);
    const scrollRef = useRef<HTMLDivElement>(null);

    const refreshChats = useCallback(async () => {
        setChats((await fetchChats()).chats);
    }, []);

    const toggleGroup = useCallback((repo: string) => {
        setCollapsedGroups(prev => {
            const next = new Set(prev);
            if (!next.delete(repo)) {
                next.add(repo);
            }
            try {
                localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
            } catch {
                // private mode / quota — collapsing still works for this session
            }
            return next;
        });
    }, []);

    // Scoped to the viewed chat: uncommitted changes in its own workspace
    // (worktree or other repo), falling back to the shared workspace. The
    // branch's commit history loads alongside them so one refresh covers both.
    const loadDiff = useCallback(async () => {
        setDiffLoading(true);
        try {
            const [files, log] = await Promise.all([
                fetchDiff(chat?.id),
                fetchCommits(chat?.id).catch(() => null)
            ]);
            setDiff(files);
            setCommits(log);
        } catch {
            setDiff({ isRepo: true, files: [] });
        } finally {
            setDiffLoading(false);
        }
    }, [chat?.id]);

    const togglePanel = useCallback(() => {
        setPanelOpen(open => {
            if (!open && panelTab === "diff") {
                loadDiff().catch(() => {});
            }
            return !open;
        });
    }, [panelTab, loadDiff]);

    const selectTab = useCallback((tab: PanelTab) => {
        setPanelTab(tab);
        if (tab === "diff") {
            loadDiff().catch(() => {});
        }
    }, [loadDiff]);

    // Mobile bottom-nav: jump straight to a panel tab in one tap (no separate
    // "open panel" step), closing the chat-list drawer on the way.
    const showPanelTab = useCallback((tab: PanelTab) => {
        setSidebarOpen(false);
        setPanelOpen(true);
        selectTab(tab);
    }, [selectTab]);

    // Which destination the mobile bottom-nav highlights, derived from the same
    // sidebar/panel state the desktop layout uses — no extra source of truth.
    const showChat = useCallback(() => {
        setSidebarOpen(false);
        setPanelOpen(false);
    }, []);
    const mobileView = sidebarOpen ? "chats" : panelOpen ? panelTab : "chat";

    // Scoped to the viewed chat's workspace: a worktree chat sees (and starts)
    // its own dev server; the blank state sees the shared workspace's.
    const refreshDevStatus = useCallback(async () => {
        try {
            setDevStatus(await fetchDevServer(chat?.id));
        } catch {
            // Leave the last known status; the next poll will retry.
        }
    }, [chat?.id]);

    // Poll the dev-server status: slowly in the background (the toggle's status
    // dot), faster while its tab is showing or the process is between states.
    const devWatching = panelOpen && panelTab === "dev";
    useEffect(() => {
        refreshDevStatus().catch(() => {});
        const transitioning = devStatus?.state === "starting" || devStatus?.state === "stopping";
        const interval = devWatching || transitioning ? 2000 : 8000;
        const timer = window.setInterval(() => refreshDevStatus().catch(() => {}), interval);
        return () => window.clearInterval(timer);
    }, [devWatching, devStatus?.state, refreshDevStatus]);

    useEffect(() => {
        fetchWorkspace().then(w => setWorkspace(w.path)).catch(() => {});
        fetchModels().then(m => setModels(m.models)).catch(() => {});
        fetchRepos().then(r => setRepos(r.repos)).catch(() => {});
        refreshChats().catch(() => {});
    }, [refreshChats]);

    // Keep the timeline pinned to the bottom while streaming (unless the user scrolled up).
    useEffect(() => {
        const el = scrollRef.current;
        if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
            el.scrollTop = el.scrollHeight;
        }
    });

    // Jump to the bottom whenever we switch to viewing a different conversation —
    // the leftover scrollTop from the previous chat is meaningless for this one.
    useEffect(() => {
        const el = scrollRef.current;
        if (el) {
            el.scrollTop = el.scrollHeight;
        }
    }, [chat?.id]);

    // Catch up on a chat that is generating in the background (we're viewing it,
    // but it isn't the one streaming live here): poll persisted state until done.
    useEffect(() => {
        if (!chat || streamingChatId === chat.id || !chat.generating) {
            return;
        }
        const id = chat.id;
        let cancelled = false;
        let timer: number | undefined;
        const tick = async () => {
            try {
                const fresh = await fetchChat(id);
                if (cancelled) {
                    return;
                }
                setChat(prev => (prev && prev.id === id ? fresh : prev));
                refreshChats().catch(() => {});
                if (fresh.generating) {
                    timer = window.setTimeout(tick, POLL_INTERVAL_MS);
                }
            } catch {
                if (!cancelled) {
                    timer = window.setTimeout(tick, POLL_INTERVAL_MS);
                }
            }
        };
        timer = window.setTimeout(tick, POLL_INTERVAL_MS);
        return () => {
            cancelled = true;
            if (timer) {
                window.clearTimeout(timer);
            }
        };
    }, [chat?.id, chat?.generating, streamingChatId, refreshChats]);

    // Keep sidebar activity dots fresh for other chats while a live turn runs.
    useEffect(() => {
        if (streamingChatId === null) {
            return;
        }
        const timer = window.setInterval(() => refreshChats().catch(() => {}), 3000);
        return () => window.clearInterval(timer);
    }, [streamingChatId, refreshChats]);

    // Refresh the showing diff tab when a live turn ends — the agent has likely
    // just touched the working tree. Keyed on streamingChatId flipping to null.
    useEffect(() => {
        if (panelOpen && panelTab === "diff" && streamingChatId === null) {
            loadDiff().catch(() => {});
        }
    }, [streamingChatId, panelOpen, panelTab, loadDiff]);

    // Detach this client's live SSE stream without stopping the turn: the server
    // keeps generating and persisting; we catch up later by polling.
    const detachLiveStream = useCallback(() => {
        if (abortRef.current) {
            detachingRef.current = true;
            abortRef.current.abort();
        }
    }, []);

    // Navigation just moves the URL; the hash listener below loads the target.
    // Keeping the URL the source of truth means refresh and back/forward both
    // land on the right conversation for free.
    const openChat = useCallback((id: string) => {
        pushChatHash(id);
    }, []);

    const newChat = useCallback(() => {
        pushChatHash(null);
    }, []);

    // Reconcile the viewed chat with the URL hash — on mount (refresh restore)
    // and on every hashchange (sidebar clicks, back/forward). Read through refs
    // so a single listener registration always sees current values.
    const chatIdRef = useRef<string | null>(null);
    chatIdRef.current = chat?.id ?? null;
    const detachRef = useRef(detachLiveStream);
    detachRef.current = detachLiveStream;
    const applyHash = useCallback(async () => {
        const id = chatIdFromHash();
        if (id === chatIdRef.current) {
            return;
        }
        detachRef.current();
        if (!id) {
            setChat(null);
            return;
        }
        try {
            const loaded = await fetchChat(id);
            // The hash may have moved again while the fetch was in flight.
            if (chatIdFromHash() === id) {
                setChat(loaded);
            }
        } catch {
            // Unknown or deleted id: drop to the blank state and clean the URL.
            if (chatIdFromHash() === id) {
                setChat(null);
                replaceChatHash(null);
            }
        }
    }, []);

    useEffect(() => {
        applyHash().catch(() => {});
        const onHash = () => { applyHash().catch(() => {}); };
        window.addEventListener("hashchange", onHash);
        return () => window.removeEventListener("hashchange", onHash);
    }, [applyHash]);

    const deleteChatById = useCallback(async (id: string) => {
        if (id === streamingChatId) {
            detachLiveStream();
        }
        await removeChat(id);
        if (chat?.id === id) {
            setChat(null);
            replaceChatHash(null);
        }
        await refreshChats();
    }, [chat, streamingChatId, detachLiveStream, refreshChats]);

    // Stop is server-side now: the turn outlives this request, so aborting the
    // local fetch would only detach. Ask the server to stop; the SSE (if we're
    // viewing it) then ends normally and finalize() settles the partial reply.
    const stop = useCallback(() => {
        if (chat) {
            apiStopTurn(chat.id).catch(() => {});
        }
    }, [chat]);

    const sendText = useCallback(async (raw: string) => {
        const text = raw.trim();
        if (!text || (chat && (streamingChatId === chat.id || chat.generating))) {
            return;
        }

        // Lazily create the chat on first send. Worktree provisioning happens
        // here too — surface a failure (e.g. repo with no commits) in the input.
        let current = chat;
        if (!current) {
            try {
                current = await createChat(pendingModel, pendingEffort, workspaceRequestFrom(pendingWorkspace, repos));
            } catch (e) {
                setInput(raw);
                alert(e instanceof Error ? e.message : String(e));
                return;
            }
            setChat(current);
            chatIdRef.current = current.id;
            replaceChatHash(current.id);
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
        setStreamingChatId(current.id);

        const abort = new AbortController();
        abortRef.current = abort;

        // The server persists the turn as it streams. On normal completion we
        // just settle local state; on detach (the user switched away) we leave
        // the now-displayed chat alone — the turn keeps running server-side and
        // we'll pick it back up by polling if we return to it.
        const finalize = async () => {
            const detached = detachingRef.current;
            detachingRef.current = false;
            liveMessage.current = null;
            abortRef.current = null;
            setStreamingChatId(prev => (prev === current.id ? null : prev));
            if (!detached) {
                const blocks = assistant.content as ContentBlock[];
                if (blocks.length === 0 && !assistant.error) {
                    blocks.push({ type: "text", content: "*(stopped before any output)*" });
                }
                const title = current.title === "New chat" ? text.slice(0, 60) : current.title;
                setChat(prev => (prev && prev.id === current.id
                    ? { ...current, title, messages: [...priorMessages, assistant] }
                    : prev));
            }
            await refreshChats().catch(() => {});
        };

        try {
            await streamTurn(wireMessages, current.id, current.model, current.effort, chunk => {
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
    }, [chat, streamingChatId, refreshChats, pendingModel, pendingEffort, pendingWorkspace, repos]);

    // Typed send: pull from the input box and clear it. `sendText` owns the
    // actual turn so buttons (e.g. Commit) can drive it without the textarea.
    const send = useCallback(() => {
        const text = input.trim();
        if (!text) {
            return;
        }
        setInput("");
        void sendText(text);
    }, [input, sendText]);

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
        const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
        document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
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

    const setEffort = useCallback((effort: EffortLevel) => {
        if (!chat) {
            setPendingEffort(effort);
            return;
        }
        setChat({ ...chat, effort });
        updateChat(chat.id, { effort }).catch(() => {});
    }, [chat]);

    const liveHere = !!chat && streamingChatId === chat.id && liveMessage.current;
    const messages = chat
        ? (liveHere ? [...chat.messages, liveMessage.current!] : chat.messages)
        : [];
    // The viewed chat is busy when we're live-streaming it or the server reports
    // it still generating in the background — either way: no new input, show Stop.
    const viewedBusy = !!chat && (streamingChatId === chat.id || chat.generating === true);
    const defaultModel = models.find(m => m.isDefault)?.id ?? models[0]?.id;
    // Group the sidebar by repository once more than one is in play; with a
    // single project the headers would be pure noise, so the list stays flat.
    const chatGroups = groupChats(chats, repos, workspace);

    return (
        <div class="layout">
            {sidebarOpen && <div class="sidebar-backdrop" onClick={() => setSidebarOpen(false)} />}
            <aside class={`sidebar ${sidebarOpen ? "open" : ""}`}>
                <div class="sidebar-header">
                    <button class="new-chat" onClick={() => { newChat(); setSidebarOpen(false); }}>+ New chat</button>
                    <button class="theme-toggle" title="Toggle theme" onClick={toggleTheme}>
                        {theme === "light" ? "🌙" : "☀️"}
                    </button>
                </div>
                <div class="chat-list">
                    {/* `workspace` gates grouping until the default repo path is
                        known — without it, no-workspace chats can't be bucketed. */}
                    {workspace && chatGroups.length > 1
                        ? chatGroups.map(group => {
                            // Never hide the open chat: its group renders expanded
                            // even when collapsed, so it can't vanish from view.
                            const hasActive = group.chats.some(c => c.id === chat?.id);
                            const collapsed = collapsedGroups.has(group.repo) && !hasActive;
                            return (
                                <div class="chat-group" key={group.repo}>
                                    <button class="chat-group-header" title={group.repo}
                                        onClick={() => toggleGroup(group.repo)}>
                                        <span class={`chat-group-caret ${collapsed ? "collapsed" : ""}`} aria-hidden="true">▾</span>
                                        <span class="chat-group-name">{group.name}</span>
                                        <span class="chat-group-count">{group.chats.length}</span>
                                    </button>
                                    {!collapsed && group.chats.map(c => (
                                        <ChatListItem key={c.id} chat={c} active={c.id === chat?.id}
                                            onOpen={() => { openChat(c.id); setSidebarOpen(false); }} onDelete={() => deleteChatById(c.id)} />
                                    ))}
                                </div>
                            );
                        })
                        : chats.map(c => (
                            <ChatListItem key={c.id} chat={c} active={c.id === chat?.id}
                                onOpen={() => { openChat(c.id); setSidebarOpen(false); }} onDelete={() => deleteChatById(c.id)} />
                        ))}
                </div>
                <UsageMeter />
                <RepoList repos={repos} onChange={setRepos} />
            </aside>
            <main class="main">
                <header class="topbar">
                    <button class="menu-toggle" title="Toggle sidebar" onClick={() => setSidebarOpen(o => !o)}>☰</button>
                    <span class="chat-title">{chat?.title ?? "New chat"}</span>
                    {chat?.workspace && (
                        <span class="workspace-badge" title={chat.workspace.path}>
                            {chat.workspace.kind === "worktree" ? `🌿 ${chat.workspace.branch}` : `📁 ${basename(chat.workspace.path)}`}
                        </span>
                    )}
                    <div class="topbar-actions">
                        <button class={`panel-toggle ${panelOpen ? "active" : ""}`}
                            title={devStatus?.configured ? devStatusTitle(devStatus) : "Dev server & changes"}
                            onClick={togglePanel}>
                            {devStatus?.configured && <span class={`dev-dot dev-dot-${devStatus.state}`} />}
                            <span aria-hidden="true">▤</span><span class="panel-toggle-label"> Panel</span>
                        </button>
                    </div>
                </header>
                <div class="timeline" ref={scrollRef}>
                    {messages.length === 0 && (
                        <div class="empty">
                            <h1>🌀 vibe</h1>
                            <p>Chat with Claude Code about your repositories. It can read, edit, run — no questions asked.</p>
                        </div>
                    )}
                    {messages.map((m, i) => <MessageView key={i} message={m} workspaceRoot={chat?.workspace?.path ?? workspace} />)}
                </div>
                <footer class="input-bar">
                    <textarea
                        value={input}
                        placeholder="Describe what to build or ask about the repo… (Enter to send, Shift+Enter for a new line)"
                        onInput={e => setInput((e.target as HTMLTextAreaElement).value)}
                        onKeyDown={onInputKeyDown}
                        rows={Math.min(8, Math.max(2, input.split("\n").length))}
                    />
                    <div class="input-bar-controls">
                        {!chat && repos.length > 0 && (
                            <select class="model-picker workspace-picker" title="Where this chat works"
                                value={pendingWorkspace ?? `sh:${repos.find(r => r.isDefault)?.path ?? repos[0].path}`}
                                onChange={e => setPendingWorkspace((e.target as HTMLSelectElement).value)}>
                                {repos.flatMap(r => [
                                    <option key={`sh:${r.path}`} value={`sh:${r.path}`} disabled={r.missing}>📁 {r.name}</option>,
                                    <option key={`wt:${r.path}`} value={`wt:${r.path}`} disabled={r.missing}>🌿 {r.name} · new worktree</option>
                                ])}
                            </select>
                        )}
                        <select class="model-picker" disabled={viewedBusy}
                            value={chat?.model ?? pendingModel ?? defaultModel}
                            onChange={e => setModel((e.target as HTMLSelectElement).value)}>
                            {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                        </select>
                        <select class="model-picker effort-picker" disabled={viewedBusy} title="Thinking effort"
                            value={chat?.effort ?? pendingEffort ?? DEFAULT_EFFORT}
                            onChange={e => setEffort((e.target as HTMLSelectElement).value as EffortLevel)}>
                            {EFFORT_LEVELS.map(level => <option key={level} value={level}>{EFFORT_LABELS[level]}</option>)}
                        </select>
                        {viewedBusy
                            ? <button class="stop" onClick={stop}>■ Stop</button>
                            : <button class="send" onClick={send} disabled={!input.trim()}>Send</button>}
                    </div>
                </footer>
            </main>
            {panelOpen && (
                <aside class={`side-panel ${panelTab === "preview" ? "wide" : ""}`}>
                    <header class="panel-tabs">
                        <button class={`panel-tab ${panelTab === "dev" ? "active" : ""}`} onClick={() => selectTab("dev")}>
                            {devStatus?.configured && <span class={`dev-dot dev-dot-${devStatus.state}`} />}
                            Dev server
                        </button>
                        <button class={`panel-tab ${panelTab === "preview" ? "active" : ""}`} onClick={() => selectTab("preview")}>
                            <span aria-hidden="true">▶</span> Preview
                        </button>
                        <button class={`panel-tab ${panelTab === "diff" ? "active" : ""}`} onClick={() => selectTab("diff")}>
                            <span aria-hidden="true">±</span> Changes
                        </button>
                        <button class="diff-icon-btn panel-close" title="Close" onClick={() => setPanelOpen(false)}>×</button>
                    </header>
                    {panelTab === "dev" && <DevServerView status={devStatus} chatId={chat?.id} onStatus={setDevStatus} />}
                    {panelTab === "preview" && <PreviewView status={devStatus} />}
                    {panelTab === "diff" && (
                        <DiffView diff={diff} commits={commits} loading={diffLoading} busy={viewedBusy}
                            chatId={chat?.id}
                            onCommit={() => void sendText("/commit")}
                            onRefresh={() => loadDiff().catch(() => {})} />
                    )}
                </aside>
            )}
            <nav class="bottom-nav">
                <button class={`bnav ${mobileView === "chats" ? "active" : ""}`}
                    onClick={() => { setPanelOpen(false); setSidebarOpen(true); }}>
                    <span class="bnav-icon" aria-hidden="true">🗂️</span>
                    <span class="bnav-label">Chats</span>
                </button>
                <button class={`bnav ${mobileView === "chat" ? "active" : ""}`} onClick={showChat}>
                    <span class="bnav-icon" aria-hidden="true">💬</span>
                    <span class="bnav-label">Chat</span>
                </button>
                <button class={`bnav ${mobileView === "dev" ? "active" : ""}`} onClick={() => showPanelTab("dev")}>
                    <span class="bnav-icon" aria-hidden="true">
                        🖥️
                        {devStatus?.configured && <span class={`dev-dot dev-dot-${devStatus.state} bnav-dot`} />}
                    </span>
                    <span class="bnav-label">Dev</span>
                </button>
                <button class={`bnav ${mobileView === "preview" ? "active" : ""}`} onClick={() => showPanelTab("preview")}>
                    <span class="bnav-icon" aria-hidden="true">▶</span>
                    <span class="bnav-label">Preview</span>
                </button>
                <button class={`bnav ${mobileView === "diff" ? "active" : ""}`} onClick={() => showPanelTab("diff")}>
                    <span class="bnav-icon" aria-hidden="true">±</span>
                    <span class="bnav-label">Diff</span>
                </button>
            </nav>
        </div>
    );
}

function devStatusTitle(status: DevServerStatus): string {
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
 * Live preview of the workspace's dev server, through vibe's preview proxy so
 * it works even when the dev server only listens on loopback (the proxy URL is
 * built from this page's hostname — reachable from wherever vibe itself is).
 * While the dev server is down the proxy serves a self-refreshing waiting
 * page, so the iframe recovers on its own once it comes up.
 */
function PreviewView({ status }: { status: DevServerStatus | null }) {
    // Bumping the nonce remounts the iframe — a full reload of the app inside.
    const [nonce, setNonce] = useState(0);
    if (!status?.configured || status.previewPort === undefined) {
        return (
            <div class="diff-empty">
                No dev command configured for this workspace.
                Set <code>devCommand</code> in its <code>.vibe.json</code>.
            </div>
        );
    }
    const url = `http://${window.location.hostname}:${status.previewPort}/`;
    return (
        <>
            <header class="diff-header">
                <a class="preview-url" href={url} target="_blank" rel="noreferrer"
                    title="Open the preview in its own tab">{url} ↗</a>
                <div class="diff-header-actions">
                    <button class="diff-icon-btn" title="Reload preview" onClick={() => setNonce(n => n + 1)}>⟳</button>
                </div>
            </header>
            <iframe key={nonce} class="preview-frame" src={url} title="Dev server preview" />
        </>
    );
}

/** How many log lines the panel tails. */
const DEV_LOG_LINES = 200;

function DevServerView({ status, chatId, onStatus }: {
    status: DevServerStatus | null;
    chatId?: string;
    onStatus: (status: DevServerStatus) => void;
}) {
    const [logs, setLogs] = useState<string[] | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [actionBusy, setActionBusy] = useState(false);
    const logRef = useRef<HTMLPreElement>(null);
    // Pin the log view to the bottom as new output arrives, unless the user
    // scrolled up to read something.
    const stickToBottom = useRef(true);

    const loadLogs = useCallback(async () => {
        try {
            setLogs((await fetchDevServerLogs(DEV_LOG_LINES, chatId)).lines);
        } catch {
            // Transient fetch failure — keep showing the last tail.
        }
    }, [chatId]);

    useEffect(() => {
        loadLogs().catch(() => {});
        const timer = window.setInterval(() => loadLogs().catch(() => {}), 2000);
        return () => window.clearInterval(timer);
    }, [loadLogs]);

    useEffect(() => {
        const el = logRef.current;
        if (el && stickToBottom.current) {
            el.scrollTop = el.scrollHeight;
        }
    }, [logs]);

    const act = useCallback(async (action: () => Promise<DevServerStatus>) => {
        setActionBusy(true);
        setActionError(null);
        try {
            onStatus(await action());
        } catch (e) {
            setActionError(e instanceof Error ? e.message : String(e));
        } finally {
            setActionBusy(false);
            loadLogs().catch(() => {});
        }
    }, [onStatus, loadLogs]);

    if (!status?.configured) {
        return (
            <div class="diff-empty">
                No dev command configured for this workspace.
                Set <code>devCommand</code> in its <code>.vibe.json</code>.
            </div>
        );
    }
    const active = status.state === "running" || status.state === "starting";
    return (
        <>
            <header class="diff-header">
                <span class={`dev-state dev-state-${status.state}`}>{status.state}</span>
                <div class="diff-header-actions">
                    {active
                        ? (
                            <>
                                <button class="dev-btn" disabled={actionBusy} onClick={() => void act(() => restartDevServer(chatId))}>Restart</button>
                                <button class="dev-btn" disabled={actionBusy} onClick={() => void act(() => stopDevServer(chatId))}>Stop</button>
                            </>
                        )
                        : <button class="dev-btn dev-btn-primary" disabled={actionBusy} onClick={() => void act(() => startDevServer(chatId))}>Start</button>}
                </div>
            </header>
            <div class="dev-meta">
                {status.command && <code class="dev-command" title={status.command}>{status.command}</code>}
                <span class="dev-meta-details">
                    {status.state === "running" && status.url && (
                        <a class="dev-url" href={status.url} target="_blank" rel="noreferrer">{status.url} ↗</a>
                    )}
                    {status.pid !== undefined && <span>pid {status.pid}</span>}
                    {status.state === "crashed" && status.lastExit && (
                        <span class="dev-exit">
                            exited {status.lastExit.signal ? `on ${status.lastExit.signal}` : `with code ${status.lastExit.code}`}
                        </span>
                    )}
                </span>
            </div>
            {actionError && <div class="dev-error">⚠ {actionError}</div>}
            <pre class="dev-log" ref={logRef}
                onScroll={() => {
                    const el = logRef.current;
                    if (el) {
                        stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
                    }
                }}>
                {logs === null ? "Loading…" : logs.length > 0 ? logs.join("\n") : "(no output captured yet)"}
            </pre>
        </>
    );
}

function DiffView({ diff, commits, loading, busy, chatId, onCommit, onRefresh }: {
    diff: DiffResponse | null;
    commits: CommitLogResponse | null;
    loading: boolean;
    busy: boolean;
    chatId?: string;
    onCommit: () => void;
    onRefresh: () => void;
}) {
    const files = diff?.files ?? [];
    const totals = files.reduce(
        (acc, f) => ({ add: acc.add + f.additions, del: acc.del + f.deletions }),
        { add: 0, del: 0 }
    );
    // Committing sends a turn, so it needs an idle chat, a repo, and changes.
    const canCommit = !busy && !loading && diff?.isRepo === true && files.length > 0;
    return (
        <>
            <header class="diff-header">
                {files.length > 0
                    ? (
                        <span class="diff-totals">
                            {files.length} file{files.length === 1 ? "" : "s"}
                            {" · "}<span class="diff-add">+{totals.add}</span>{" "}
                            <span class="diff-del">−{totals.del}</span>
                        </span>
                    )
                    : <span class="diff-totals">No changes</span>}
                <div class="diff-header-actions">
                    <button class="diff-commit-btn" onClick={onCommit} disabled={!canCommit}
                        title={busy ? "Wait for the current turn to finish" : "Ask the agent to commit these changes"}>
                        Commit
                    </button>
                    <button class="diff-icon-btn" title="Refresh" onClick={onRefresh} disabled={loading}>⟳</button>
                </div>
            </header>
            <div class="diff-body">
                <CommitLog log={commits} chatId={chatId} />
                {loading && files.length === 0 && <div class="diff-note">Loading…</div>}
                {!loading && diff && !diff.isRepo && (
                    <div class="diff-empty">The workspace is not a git repository.</div>
                )}
                {!loading && diff?.isRepo && files.length === 0 && (
                    <div class="diff-note">No changes in the working tree.</div>
                )}
                {files.map(f => <DiffFileView key={(f.oldPath ?? "") + f.path} file={f} chatId={chatId} />)}
            </div>
        </>
    );
}

/** Status → single-letter badge. */
const STATUS_BADGE: Record<DiffFile["status"], string> = {
    added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "U"
};

function DiffFileView({ file, chatId }: { file: DiffFile; chatId?: string }) {
    const lang = languageForPath(file.path);
    return (
        <details class="diff-file" open>
            <summary>
                <span class={`diff-badge diff-badge-${file.status}`}>{STATUS_BADGE[file.status]}</span>
                <span class="diff-path" title={file.path}>
                    {file.oldPath && file.oldPath !== file.path && (
                        <span class="diff-oldpath">{file.oldPath} → </span>
                    )}
                    {file.path}
                </span>
                <span class="diff-file-stat">
                    {file.additions > 0 && <span class="diff-add">+{file.additions}</span>}
                    {file.deletions > 0 && <span class="diff-del">−{file.deletions}</span>}
                </span>
            </summary>
            {file.image
                ? <DiffImage file={file} chatId={chatId} />
                : file.binary
                ? <div class="diff-binary">Binary file not shown.</div>
                : file.hunks.map((h, i) => (
                    <div class="diff-hunk" key={i}>
                        <div class="diff-hunk-header">{h.header}</div>
                        {h.lines.map((l, j) => (
                            <div key={j} class={`diff-line diff-line-${l.kind}`}>
                                <span class="diff-marker">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
                                <span
                                    class="diff-content hljs"
                                    dangerouslySetInnerHTML={{ __html: l.content ? highlightLine(l.content, lang) : " " }}
                                />
                            </div>
                        ))}
                    </div>
                ))}
        </details>
    );
}

/** Before/after image preview for an image file in the diff. */
function DiffImage({ file, chatId }: { file: DiffFile; chatId?: string }) {
    const hasOld = file.status !== "added" && file.status !== "untracked";
    const hasNew = file.status !== "deleted";
    const oldPath = file.oldPath ?? file.path;
    return (
        <div class="diff-image">
            {hasOld && (
                <figure class="diff-image-side">
                    <img src={diffBlobUrl(oldPath, "old", chatId)} alt={`${oldPath} (before)`} loading="lazy" />
                    <figcaption class="diff-del">Before</figcaption>
                </figure>
            )}
            {hasNew && (
                <figure class="diff-image-side">
                    <img src={diffBlobUrl(file.path, "new", chatId)} alt={`${file.path} (after)`} loading="lazy" />
                    <figcaption class="diff-add">{hasOld ? "After" : "Added"}</figcaption>
                </figure>
            )}
        </div>
    );
}

/**
 * History section above the working-tree changes: which branch the workspace is
 * on and the commits at its tip. Collapsed by default — the uncommitted diff is
 * what the panel is primarily for, and it can run to thousands of lines, so the
 * history has to sit above it to stay reachable without pushing it down.
 */
function CommitLog({ log, chatId }: { log: CommitLogResponse | null; chatId?: string }) {
    if (!log?.isRepo || log.commits.length === 0) {
        return null;
    }
    return (
        <details class="commit-log">
            <summary class="commit-log-title">
                <span class="commit-caret" aria-hidden="true">▸</span>
                Recent commits
                <span class="commit-branch" title={log.detached ? "Detached HEAD" : "Current branch"}>
                    <span aria-hidden="true">⎇</span> {log.branch ?? "detached"}
                </span>
            </summary>
            <div class="commit-log-list">
                {log.commits.map(c => <CommitEntry key={c.hash} commit={c} chatId={chatId} />)}
            </div>
        </details>
    );
}

/**
 * One commit row, expanding to the diff it introduced. History is immutable, so
 * the diff is fetched on the first expand and then kept for as long as the row
 * stays mounted — collapsing and reopening doesn't refetch.
 */
function CommitEntry({ commit, chatId }: { commit: CommitInfo; chatId?: string }) {
    const [diff, setDiff] = useState<DiffResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const onToggle = useCallback((e: Event) => {
        const open = (e.currentTarget as HTMLDetailsElement).open;
        if (!open || diff || loading) {
            return;
        }
        setLoading(true);
        setError(null);
        fetchCommitDiff(commit.hash, chatId)
            .then(setDiff)
            .catch(err => setError(err instanceof Error ? err.message : String(err)))
            .finally(() => setLoading(false));
    }, [commit.hash, chatId, diff, loading]);

    return (
        <details class="commit" onToggle={onToggle}>
            {/* The author goes in the tooltip rather than the row: the panel is
                narrow and the subject is what you scan for. */}
            <summary title={`${commit.subject}\n${commit.author} · ${new Date(commit.date).toLocaleString()}`}>
                <span class="commit-hash">{commit.shortHash}</span>
                <span class="commit-subject">{commit.subject}</span>
                <span class="commit-meta">{relativeTime(commit.date)}</span>
            </summary>
            <div class="commit-diff">
                {loading && <div class="diff-note">Loading…</div>}
                {error && <div class="diff-note">{error}</div>}
                {diff && !loading && diff.files.length === 0 && (
                    <div class="diff-note">This commit changed no files.</div>
                )}
                {diff?.files.map(f => (
                    <DiffFileView key={(f.oldPath ?? "") + f.path} file={f} chatId={chatId} />
                ))}
            </div>
        </details>
    );
}

/** Coarse "2 hours ago" for a commit date; falls back to the date itself. */
function relativeTime(iso: string): string {
    const then = Date.parse(iso);
    if (Number.isNaN(then)) {
        return iso;
    }
    const seconds = Math.round((then - Date.now()) / 1000);
    const units: [Intl.RelativeTimeFormatUnit, number][] = [
        ["second", 60], ["minute", 60], ["hour", 24], ["day", 7], ["week", 4.35], ["month", 12], ["year", Infinity]
    ];
    let value = seconds;
    for (const [unit, size] of units) {
        if (Math.abs(value) < size) {
            return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(value), unit);
        }
        value /= size;
    }
    return iso;
}

/**
 * Sidebar-footer registry of the repositories chats can work in. Adding opens
 * a directory-picker dialog browsing the *server's* filesystem (that's where
 * the repos live — a native file input can only see the browser's machine).
 * Removing only deregisters — the repository and any chats already working in
 * it are untouched.
 */
function RepoList({ repos, onChange }: {
    repos: RepoInfo[];
    onChange: (repos: RepoInfo[]) => void;
}) {
    const [pickerOpen, setPickerOpen] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const remove = useCallback(async (repoPath: string) => {
        setError(null);
        try {
            onChange((await apiRemoveRepo(repoPath)).repos);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
    }, [onChange]);

    return (
        <div class="repo-list">
            {repos.map(r => (
                <div class="repo-row" key={r.path} title={r.path}>
                    <span aria-hidden="true">📁</span>
                    <span class="repo-name">{r.name}</span>
                    {r.missing && (
                        <span class="repo-missing" title={`${r.path} is missing or not a git repository`}>⚠</span>
                    )}
                    {!r.isDefault && (
                        <button class="repo-remove" title="Remove from the registry (the repository itself is untouched)"
                            onClick={() => void remove(r.path)}>×</button>
                    )}
                </div>
            ))}
            <button class="repo-add-btn" onClick={() => { setError(null); setPickerOpen(true); }}>+ Add repository</button>
            {error && <div class="repo-error">⚠ {error}</div>}
            <RepoPickerDialog open={pickerOpen} onClose={() => setPickerOpen(false)} onChange={onChange} />
        </div>
    );
}

/**
 * Native <dialog> directory browser for registering a repository. Navigates
 * the server's filesystem one level at a time via /api/fs; directories that
 * look like git repos get a quick-add button, and the footer adds the
 * currently open directory when it is itself a repo.
 */
function RepoPickerDialog({ open, onClose, onChange }: {
    open: boolean;
    onClose: () => void;
    onChange: (repos: RepoInfo[]) => void;
}) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const [listing, setListing] = useState<FsListing | null>(null);
    const [pathInput, setPathInput] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const navigate = useCallback(async (target?: string) => {
        setError(null);
        try {
            const next = await fetchFs(target);
            setListing(next);
            setPathInput(next.path);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
    }, []);

    // Drive the native dialog from the `open` prop; Escape / form-close fires
    // the dialog's close event, which flows back through onClose.
    useEffect(() => {
        const el = dialogRef.current;
        if (!el) {
            return;
        }
        if (open && !el.open) {
            el.showModal();
            // Resume where the last browse ended; first open starts at $HOME.
            void navigate(listing?.path);
        } else if (!open && el.open) {
            el.close();
        }
    }, [open, navigate]);

    const add = useCallback(async (repoPath: string) => {
        setBusy(true);
        setError(null);
        try {
            onChange((await apiAddRepo(repoPath)).repos);
            onClose();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    }, [onChange, onClose]);

    return (
        <dialog ref={dialogRef} class="repo-picker" onClose={onClose}>
            <header class="repo-picker-header">
                <button class="dev-btn" title="Up one directory" disabled={!listing?.parent}
                    onClick={() => void navigate(listing?.parent)}>↑</button>
                <input class="repo-picker-path" value={pathInput} spellcheck={false}
                    onInput={e => setPathInput((e.target as HTMLInputElement).value)}
                    onKeyDown={e => {
                        if (e.key === "Enter") {
                            e.preventDefault(); // don't submit/close the dialog
                            void navigate(pathInput);
                        }
                    }} />
            </header>
            <div class="repo-picker-list">
                {listing?.entries.map(entry => (
                    <div class="repo-picker-row" key={entry.path}
                        onClick={() => void navigate(entry.path)}>
                        <span aria-hidden="true">{entry.isRepo ? "📁" : "📂"}</span>
                        <span class="repo-picker-name">{entry.name}</span>
                        {entry.isRepo && (
                            <>
                                <span class="repo-picker-tag">git</span>
                                <button class="dev-btn" disabled={busy} title={`Register ${entry.path}`}
                                    onClick={e => { e.stopPropagation(); void add(entry.path); }}>Add</button>
                            </>
                        )}
                    </div>
                ))}
                {listing === null && !error && <div class="repo-picker-empty">Loading…</div>}
                {listing !== null && listing.entries.length === 0 && (
                    <div class="repo-picker-empty">No subdirectories.</div>
                )}
            </div>
            <footer class="repo-picker-footer">
                {error && <span class="repo-error">⚠ {error}</span>}
                <button class="dev-btn" onClick={onClose}>Cancel</button>
                <button class="dev-btn dev-btn-primary" disabled={busy || !listing?.isRepo}
                    title={listing?.isRepo ? `Register ${listing.path}` : "The open directory is not a git repository"}
                    onClick={() => listing && void add(listing.path)}>
                    Add this repository
                </button>
            </footer>
        </dialog>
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
            {chat.generating && <span class="chat-item-dot" title="Generating…" />}
            {chat.workspace && (
                <span class="chat-item-workspace" title={chat.workspace.kind === "worktree" ? `${chat.workspace.branch} · ${chat.workspace.path}` : chat.workspace.path}>
                    {chat.workspace.kind === "worktree" ? "🌿" : "📁"}
                </span>
            )}
            <span class="chat-item-title">{chat.title}</span>
            <button class="chat-item-delete" title="Delete chat"
                onClick={e => { e.stopPropagation(); onDelete(); }}>×</button>
        </div>
    );
}

function MessageView({ message, workspaceRoot }: { message: StoredMessage; workspaceRoot: string }) {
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
                        return <ToolCallCard key={i} call={block} workspaceRoot={workspaceRoot} />;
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

function ToolCallCard({ call, workspaceRoot }: { call: ToolCallBlock; workspaceRoot: string }) {
    const summary = toolSummary(call, workspaceRoot);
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

/** Last path segment, for compact workspace labels. */
function basename(p: string): string {
    const parts = p.replace(/\/$/, "").split("/");
    return parts[parts.length - 1] || p;
}

/** Strip the workspace root prefix so paths display relative to the repo. */
function relativizePath(value: string, workspaceRoot: string): string {
    const root = workspaceRoot.replace(/\/$/, "");
    if (value === root) return ".";
    if (value.startsWith(`${root}/`)) return value.slice(root.length + 1);
    return value;
}

/** A one-line human summary of a tool call (file path, command, pattern…). */
function toolSummary(call: ToolCallBlock, workspaceRoot: string): string {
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
