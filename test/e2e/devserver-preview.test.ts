/**
 * End-to-end for the managed dev server and its preview proxy, with real
 * processes and real sockets: vibe boots, spawns a workspace's dev command as
 * a genuine child process, parses the URL it prints, stands up a proxy on its
 * own port, and forwards a browser request through to it.
 *
 * The "dev server" is a two-line node one-liner rather than a framework, so
 * the test stays fast and has nothing to install — but every layer between the
 * HTTP request and that process is the real implementation.
 */

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { DevServerLogsResponse, DevServerStatus } from "../../shared/protocol.ts";
import { sandboxDir } from "../setup/server.ts";

vi.mock("../../server/models.ts", () => ({
    getModels: vi.fn(async () => []),
    getDefaultModelId: vi.fn(async () => "claude-sonnet-5"),
    getModelName: vi.fn(async () => undefined)
}));

vi.mock("../../server/usage.ts", () => ({
    getSubscriptionUsage: vi.fn(async () => ({ limits: [], fetchedAt: "2026-01-01T00:00:00.000Z" }))
}));

const { startServer } = await import("../../server/bootstrap.ts");
const { stopAllDevServers } = await import("../../server/devserver.ts");
const { saveChat } = await import("../../server/store.ts");

const RESPONSE_BODY = "hello from the dev server";

/** Ask the OS for a free port by binding one and letting it go again. */
async function freePort(): Promise<number> {
    const probe = net.createServer();
    await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    return port;
}

let baseUrl: string;
let server: ReturnType<typeof startServer>;
let workspace: string;
let devPort: number;

async function api<T>(pathname: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${baseUrl}${pathname}`, init);
    expect(response.ok).toBe(true);
    return await response.json() as T;
}

/** Poll the status route until the dev server reports the state we want. */
function waitForState(state: DevServerStatus["state"], chatId: string): Promise<DevServerStatus> {
    return vi.waitFor(async () => {
        const status = await api<DevServerStatus>(`/api/devserver?chatId=${chatId}`);
        expect(status.state).toBe(state);
        return status;
    }, { timeout: 15_000, interval: 100 });
}

// The dev server is scoped to a chat's workspace, so the routes are driven
// through a chat pointing at it — the same way the client does.
const chatId = "e2edevserver";

beforeAll(async () => {
    workspace = sandboxDir("dev-workspace");
    devPort = await freePort();

    // Prints the "Local: http://localhost:<port>/" line vibe parses, then
    // serves until it is signalled.
    const command = "node -e \"require('http').createServer((_q, s) => s.end('" + RESPONSE_BODY + "'))"
        + ".listen(process.env.PORT, () => console.log('Local: http://localhost:' + process.env.PORT + '/'))\"";
    fs.writeFileSync(
        path.join(workspace, ".vibe.json"),
        JSON.stringify({ devCommand: command, devPort, devAutostart: false }, null, 2)
    );

    server = startServer(0);
    await vi.waitFor(() => expect(server.listening).toBe(true));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    saveChat({
        id: chatId,
        title: "dev server",
        updatedAt: new Date().toISOString(),
        messages: [],
        workspace: { path: workspace, kind: "shared" }
    });
});

afterAll(async () => {
    // Kill the child before the socket, so nothing outlives the suite.
    await stopAllDevServers();
    await new Promise<void>(resolve => server.close(() => resolve()));
});

describe("managed dev server over HTTP", () => {
    let previewPort: number;

    it("reports the workspace's configured command while stopped", async () => {
        const status = await api<DevServerStatus>(`/api/devserver?chatId=${chatId}`);
        expect(status).toMatchObject({ workspace, configured: true, state: "stopped", port: devPort });
        expect(status.command).toContain("node -e");
        // A configured workspace gets a preview proxy on the first status read.
        expect(status.previewPort).toBeGreaterThanOrEqual(41_000);
        previewPort = status.previewPort!;
    });

    it("serves the waiting page through the proxy while the dev server is down", async () => {
        const response = await fetch(`http://127.0.0.1:${previewPort}/`);
        expect(response.status).toBe(502);
        expect(await response.text()).toContain("The dev server is not running");
    });

    it("spawns the process and reaches running once it prints its URL", async () => {
        const started = await api<DevServerStatus>(`/api/devserver/start?chatId=${chatId}`, { method: "POST" });
        expect(started.state).toBe("starting");

        const running = await waitForState("running", chatId);
        expect(running).toMatchObject({ port: devPort, url: `http://localhost:${devPort}` });
        expect(running.pid).toBeGreaterThan(0);
        expect(running.startedAt).toBeTruthy();
    });

    it("captures the process output for the client and the agent", async () => {
        const logs = await api<DevServerLogsResponse>(`/api/devserver/logs?lines=50&chatId=${chatId}`);
        expect(logs.lines.join("\n")).toContain(`Local: http://localhost:${devPort}/`);
        // The same output is teed to a file the agent is pointed at.
        expect(fs.readFileSync(logs.logPath!, "utf8")).toContain("Local: http://localhost:");
    });

    it("proxies a browser request through to the running dev server", async () => {
        const response = await fetch(`http://127.0.0.1:${previewPort}/index.html`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(RESPONSE_BODY);
    });

    it("strips framing guards so the preview can be embedded in an iframe", async () => {
        // A dev server behind stock security headers would otherwise blank the
        // frame, since the proxy is always on a different origin.
        const guarded = http.createServer((_req, res) => {
            res.writeHead(200, {
                "X-Frame-Options": "SAMEORIGIN",
                "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
                "Content-Type": "text/plain"
            });
            res.end("guarded");
        });
        // Bind first and read the port back, rather than guessing one that may
        // have been taken between the check and the bind.
        await new Promise<void>(resolve => guarded.listen(0, "127.0.0.1", resolve));
        const guardedPort = (guarded.address() as AddressInfo).port;

        try {
            const other = sandboxDir("guarded-workspace");
            fs.writeFileSync(
                path.join(other, ".vibe.json"),
                JSON.stringify({ devCommand: "true", devPort: guardedPort, devAutostart: false })
            );
            saveChat({
                id: "e2eguarded",
                title: "guarded",
                updatedAt: new Date().toISOString(),
                messages: [],
                workspace: { path: other, kind: "shared" }
            });

            const status = await api<DevServerStatus>("/api/devserver?chatId=e2eguarded");
            // `true` exits immediately, so drive it to "starting" and read the
            // proxy while the state still routes traffic upstream.
            await api<DevServerStatus>("/api/devserver/start?chatId=e2eguarded", { method: "POST" });

            const response = await fetch(`http://127.0.0.1:${status.previewPort}/`);
            expect(response.headers.get("x-frame-options")).toBeNull();
            expect(response.headers.get("content-security-policy")).toBe("default-src 'self'");
            expect(await response.text()).toBe("guarded");
        } finally {
            await new Promise<void>(resolve => guarded.close(() => resolve()));
        }
    });

    it("restarts the process on request", async () => {
        const before = await api<DevServerStatus>(`/api/devserver?chatId=${chatId}`);
        await api<DevServerStatus>(`/api/devserver/restart?chatId=${chatId}`, { method: "POST" });

        const running = await waitForState("running", chatId);
        expect(running.pid).not.toBe(before.pid);
        expect(running.lastExit).toBeTruthy();
    });

    it("stops the process and reports it stopped", async () => {
        const stopped = await api<DevServerStatus>(`/api/devserver/stop?chatId=${chatId}`, { method: "POST" });
        expect(stopped.state).toBe("stopped");

        // The port it held must actually be free again.
        await vi.waitFor(async () => {
            await expect(fetch(`http://127.0.0.1:${devPort}/`)).rejects.toThrow();
        }, { timeout: 10_000, interval: 100 });
    });

    it("refuses to start a workspace with no dev command", async () => {
        const response = await fetch(`${baseUrl}/api/devserver/start`, { method: "POST" });
        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain("No dev command configured");
    });
});
