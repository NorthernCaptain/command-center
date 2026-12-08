/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import {
    DEFAULT_HEADERS_HELPER,
    MCP_SERVER_NAME,
    REVIEW_HEADER_ENV,
    codexSandboxArgs,
    launchEnv,
    mcpLaunchArgs,
    quietLaunchArgs,
} from "./mcpArgs.js"

const URL_ = "http://127.0.0.1:7788/mcp"

describe("mcpLaunchArgs", () => {
    test("claude: one --mcp-config JSON with the helper (no strict mode)", () => {
        const args = mcpLaunchArgs("claude", {
            url: URL_,
            headersHelper: "/h.sh",
        })
        expect(args).toEqual([
            "--mcp-config",
            JSON.stringify({
                mcpServers: {
                    [MCP_SERVER_NAME]: {
                        type: "http",
                        url: URL_,
                        headersHelper: "/h.sh",
                    },
                },
            }),
        ])
        expect(args).not.toContain("--strict-mcp-config")
    })

    test("klaude: the same MCP setup as claude (it runs the claude CLI)", () => {
        const opts = { url: URL_, headersHelper: "/h.sh" }
        expect(mcpLaunchArgs("klaude", opts)).toEqual(
            mcpLaunchArgs("claude", opts)
        )
        expect(mcpLaunchArgs("klaude", opts)).not.toEqual([])
    })

    test("codex: -c overrides reading the token and task from the env", () => {
        expect(mcpLaunchArgs("codex", { url: URL_ })).toEqual([
            "-c",
            'mcp_servers.command-center.url="http://127.0.0.1:7788/mcp"',
            "-c",
            'mcp_servers.command-center.bearer_token_env_var="CC_TOKEN"',
            "-c",
            'mcp_servers.command-center.env_http_headers={ "X-CC-Task" = "CC_TASK_ID" }',
        ])
    })

    test("codex: a review agent sends X-CC-Review", () => {
        expect(
            mcpLaunchArgs("codex", {
                url: URL_,
                headerEnv: REVIEW_HEADER_ENV,
            }).at(-1)
        ).toBe(
            'mcp_servers.command-center.env_http_headers={ "X-CC-Review" = "CC_REVIEW_ID" }'
        )
    })

    test("quietLaunchArgs: codex skips its startup update notice", () => {
        expect(quietLaunchArgs("codex")).toEqual([
            "-c",
            "check_for_update_on_startup=false",
        ])
        expect(quietLaunchArgs("claude")).toEqual([])
        expect(quietLaunchArgs("klaude")).toEqual([])
    })

    test("quietLaunchArgs: opencode runs standalone (sees the env) and auto", () => {
        expect(quietLaunchArgs("opencode")).toEqual(["--standalone", "--auto"])
    })

    test("codex sandbox allows workspace writes and network", () => {
        expect(codexSandboxArgs("codex")).toEqual([
            "--sandbox",
            "workspace-write",
            "-c",
            "sandbox_workspace_write.network_access=true",
        ])
        expect(codexSandboxArgs("claude")).toEqual([])
        expect(codexSandboxArgs("opencode")).toEqual([])
    })

    test("opencode has no launch args (its MCP config is env)", () => {
        expect(mcpLaunchArgs("opencode", { url: URL_ })).toEqual([])
    })

    test("other kinds or no url: nothing", () => {
        expect(mcpLaunchArgs("gemini", { url: URL_ })).toEqual([])
        expect(mcpLaunchArgs("claude", {})).toEqual([])
        expect(mcpLaunchArgs("claude")).toEqual([])
    })

    test("the headers helper scopes task and review agents", () => {
        const run = (env) =>
            JSON.parse(
                execFileSync("bash", [DEFAULT_HEADERS_HELPER], {
                    env: {
                        PATH: process.env.PATH,
                        CC_CONFIG_DIR: "/nonexistent",
                        CC_TOKEN: "tok123",
                        ...env,
                    },
                    encoding: "utf8",
                })
            )
        const auth = "Bearer tok123"
        expect(run({})).toEqual({ Authorization: auth })
        expect(run({ CC_TASK_ID: "T-12" })).toEqual({
            Authorization: auth,
            "X-CC-Task": "T-12",
        })
        expect(run({ CC_REVIEW_ID: "34" })).toEqual({
            Authorization: auth,
            "X-CC-Review": "34",
        })
        // a task id wins; a malformed review id sends no review header
        expect(run({ CC_TASK_ID: "7", CC_REVIEW_ID: "34" })).toEqual({
            Authorization: auth,
            "X-CC-Task": "7",
        })
        expect(run({ CC_REVIEW_ID: "34; rm" })).toEqual({ Authorization: auth })
        expect(run({ CC_REVIEW_ID: "T-34" })).toEqual({ Authorization: auth })
    })

    test("the default helper exists in this checkout", () => {
        expect(fs.existsSync(DEFAULT_HEADERS_HELPER)).toBe(true)
        const args = mcpLaunchArgs("claude", { url: URL_ })
        expect(
            JSON.parse(args[1]).mcpServers[MCP_SERVER_NAME].headersHelper
        ).toBe(DEFAULT_HEADERS_HELPER)
    })
})

describe("launchEnv", () => {
    test("opencode task worker: model + MCP server in the inline config, secrets by env reference", () => {
        const env = launchEnv("opencode", { url: URL_, model: "neon-high" })
        expect(Object.keys(env).sort()).toEqual([
            "OPENCODE_CONFIG_CONTENT",
            "OPENCODE_DISABLE_AUTOUPDATE",
        ])
        expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1")
        expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual({
            model: "opencode/gemini-4-neon#high",
            mcp: {
                servers: {
                    "command-center": {
                        type: "remote",
                        url: URL_,
                        oauth: false,
                        headers: {
                            Authorization: "Bearer {env:CC_TOKEN}",
                            "X-CC-Task": "{env:CC_TASK_ID}",
                        },
                    },
                },
            },
        })
    })

    test("opencode review agent: X-CC-Review header, its model", () => {
        const env = launchEnv("opencode", {
            url: URL_,
            headerEnv: REVIEW_HEADER_ENV,
            model: "hydrogen-medium",
        })
        const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT)
        expect(cfg.model).toBe("opencode/gemini-4-hydrogen#medium")
        expect(cfg.mcp.servers["command-center"].headers).toEqual({
            Authorization: "Bearer {env:CC_TOKEN}",
            "X-CC-Review": "{env:CC_REVIEW_ID}",
        })
    })

    test("no model or an unknown one: the default model, never none; no url: no MCP", () => {
        for (const model of [undefined, "default", "gpt-6"]) {
            const cfg = JSON.parse(
                launchEnv("opencode", { model }).OPENCODE_CONFIG_CONTENT
            )
            expect(cfg).toEqual({ model: "opencode/gemini-4-neon#high" })
        }
        expect(launchEnv("opencode").OPENCODE_CONFIG_CONTENT).toContain(
            "opencode/gemini-4-neon#high"
        )
    })

    test("never the google provider, no token in the text", () => {
        const text = launchEnv("opencode", {
            url: URL_,
            model: "carbon-high",
        }).OPENCODE_CONFIG_CONTENT
        expect(text).not.toContain("google/")
        expect(text).not.toMatch(/Bearer [^{]/)
    })

    test("other kinds: no env", () => {
        for (const k of ["claude", "klaude", "codex"])
            expect(launchEnv(k, { url: URL_ })).toEqual({})
    })
})
