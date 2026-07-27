import { defineConfig } from "vitest/config";

/**
 * Two projects, because the two halves of the codebase need different globals:
 * the server runs on plain node, the client's logic touches `document`,
 * `localStorage` and `location` and so needs jsdom. `shared/` is protocol code
 * used by both and is tested under node.
 *
 * Coverage is enforced at 100% across everything the suites are responsible
 * for. The exclusions are deliberate and few — see the comment on `exclude`.
 */
export default defineConfig({
    test: {
        projects: [
            {
                test: {
                    name: "server",
                    environment: "node",
                    include: ["test/server/**/*.test.ts", "test/shared/**/*.test.ts", "test/e2e/**/*.test.ts"],
                    setupFiles: ["test/setup/server.ts"],
                    // Sandbox every file: modules read env at import time and
                    // several hold process-wide state (session cache, dev-server
                    // registry, preview ports).
                    isolate: true,
                    testTimeout: 20_000,
                    hookTimeout: 20_000
                }
            },
            {
                test: {
                    name: "client",
                    environment: "jsdom",
                    include: ["test/client/**/*.test.ts"],
                    setupFiles: ["test/setup/client.ts"]
                }
            }
        ],
        coverage: {
            provider: "v8",
            reporter: ["text", "html", "lcov"],
            reportsDirectory: "coverage",
            include: ["server/**/*.ts", "shared/**/*.ts", "client/src/**/*.ts"],
            exclude: [
                // Bare process entry point: three statements delegating to
                // bootstrap.ts, which is covered.
                "server/index.ts",
                // Preact render bootstrap — no logic, needs a real DOM mount.
                "client/src/main.tsx",
                // The view layer. Its business logic lives in client/src/logic.ts
                // (covered); what remains is JSX and component wiring, which is
                // out of scope by agreement.
                "client/src/app.tsx"
            ],
            thresholds: {
                lines: 100,
                functions: 100,
                branches: 100,
                statements: 100
            }
        }
    }
});
