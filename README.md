# vibe 🌀

A remote vibe-coding machine: a web chat that drives **Claude Code** against a
repository. You talk in the browser; the agent reads, edits, and runs things in
the workspace with full autonomy.

Extracted from [Trilium](https://github.com/TriliumNext/Trilium)'s AI layer —
the SSE chunk protocol, the Claude Agent SDK driver (sessions, resume,
transcript reseeding), and the streaming client are adaptations of the code
under `apps/server/src/services/llm/` and `apps/client/src/services/llm_chat.ts`.

> ⚠️ **No auth, no permission prompts — by design.** The agent runs with
> `bypassPermissions` and every built-in tool enabled (file editing, bash, …),
> and the HTTP endpoints are unauthenticated. Run this **only** inside a
> trusted, sandboxed environment (VM or container) and do not expose the port
> to an untrusted network.

## Requirements

- Node.js ≥ 20
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and
  authenticated on the machine (`claude /login`), or an `ANTHROPIC_API_KEY` in
  the environment. If no `claude` binary is found on `PATH`, the SDK's bundled
  executable is used.
- **Running as root** (common in containers): Claude Code refuses to bypass
  permissions as root unless you set `IS_SANDBOX=1` in the server's
  environment — its acknowledgment that you're inside a sandbox.

## Run

```bash
npm install

# Development (Vite dev server on :5173, API on :3300)
VIBE_WORKSPACE=/path/to/repo npm run dev

# Production (single server on :3300 serving the built client)
npm run build
npm start /path/to/repo
```

Open http://localhost:5173 (dev) or http://localhost:3300 (prod).

## Configuration

| Setting | Default | Meaning |
| --- | --- | --- |
| first CLI arg / `VIBE_WORKSPACE` | current directory | Repository the agent works on (its `CLAUDE.md`, skills, and settings are loaded) |
| `VIBE_PORT` | `3300` | API/static server port |
| `VIBE_DATA_DIR` | `./data` | Where chats and session mappings are stored (JSON files) |
| `VIBE_CLAUDE_PATH` | auto-detect | Explicit path to the Claude Code binary |

## How it works

- **Stateless protocol** — the client sends the full transcript on every turn
  (`POST /api/chat/stream`, Server-Sent Events back). Transcripts are persisted
  server-side as JSON under `data/chats/`.
- **Agent sessions** — each chat maps to a Claude Code session. When the
  transcript still matches what the session last saw (SHA-256 over
  roles + text), the turn resumes it and only the new message is sent; any
  divergence (edited history, wiped `~/.claude`, moved machine) transparently
  reseeds a fresh session from a replayed transcript.
- **Full-tool agent** — the standard Claude Code system prompt and toolset,
  running in the workspace directory. Whatever Claude Code can do in a
  terminal, it can do here.
- **Worktrees & parallel chats** — a new chat can opt into its own git worktree
  (picker next to the model selector): a dedicated checkout under
  `data/worktrees/<chatId>` on branch `vibe/<chatId>`, so several chats can
  edit the same repo concurrently without conflicts. The diff panel shows the
  uncommitted changes of the viewed chat's workspace. Deleting the chat
  removes the checkout but keeps the branch. Additional repositories can be
  registered via `POST /api/repos {"path": …}` and chosen per chat — shared or
  worktree.
- **Per-workspace dev servers** — every workspace optionally gets its own
  managed dev server: configured by the workspace's `.vibe.json`
  (`devCommand`, `devPort`, `devAutostart`), which worktrees inherit from
  their repo. The dev panel, preview, and the agent's restart endpoints all
  follow the viewed chat's workspace, and each workspace gets its own preview
  proxy on the next free port above `VIBE_PREVIEW_PORT` (dev servers of
  deleted chats are stopped automatically). Workspaces without a `.vibe.json`
  get a system-prompt note describing the format, so the agent can write one
  for a repo vibe has not seen before.

## Tests

```bash
npm test              # everything, once
npm run test:watch    # re-run on change
npm run test:coverage # with a coverage report in coverage/
```

[Vitest](https://vitest.dev), in two projects: `server` (node) covers
`server/` + `shared/` + the end-to-end suites, `client` (jsdom) covers the
client's business logic. Coverage is enforced at **100%** of lines, branches,
functions and statements; the only exclusions are `server/index.ts` (a
three-line entry point delegating to `bootstrap.ts`) and the Preact view layer
`client/src/{app,main}.tsx`, whose logic lives in the covered
`client/src/logic.ts`.

Nothing in the suite reaches the network or the Claude API: the Agent SDK, the
model/usage endpoints and dev-server processes are mocked. Git, by contrast, is
real — the diff, worktree and commit-log suites build throwaway repositories in
a temp directory (`test/helpers/git.ts`), and the two `test/e2e/` suites drive a
real listening server, a real child process and a real preview proxy over HTTP.
Every test file runs in its own sandbox (`test/setup/server.ts`) with private
`VIBE_DATA_DIR`, `VIBE_WORKSPACE`, `HOME` and preview-port window, so a test run
can never touch a live instance's data or ports.

CI (`.github/workflows/ci.yml`) runs typecheck, the suite with coverage, and the
client build on every push and pull request.

## Layout

```
shared/protocol.ts   Wire types: messages, SSE chunks, stored chats
shared/assembly.ts   Folding SSE chunks into a stored message (client + server)
server/index.ts      Entry point
server/bootstrap.ts  Listen, autostart dev servers, graceful shutdown
server/app.ts        Express app: chat CRUD, SSE streaming, static client
server/agent.ts      Claude Agent SDK driver (sessions, resume, chunk mapping)
server/claude_binary.ts  Locates and probes the claude CLI
server/store.ts      JSON chat persistence
server/sessions.ts   chatId → agent-session mapping (persisted)
server/worktrees.ts  Per-chat git worktree lifecycle
server/repos.ts      Registry of repositories chats may work in
client/src/logic.ts  Client business logic: grouping, routing, formatting
client/src/app.tsx   Preact SPA: chat list, streamed markdown, tool cards
test/                Vitest suites: unit, API (supertest) and end-to-end
```
