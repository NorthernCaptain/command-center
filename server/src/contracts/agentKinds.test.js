/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import {
    AGENT_KIND_LABELS,
    AGENT_KINDS,
    DEFAULT_OPENCODE_MODEL,
    OPENCODE_MODELS,
    OPENCODE_MODEL_IDS,
    baseKind,
    kindEnv,
    opencodeModel,
    opencodeModelLabel,
    opencodeSelector,
} from "./agentKinds.js"

test("kinds, labels and the CLI each runs", () => {
    expect(AGENT_KINDS).toEqual(["claude", "klaude", "codex", "opencode"])
    for (const k of AGENT_KINDS) expect(AGENT_KIND_LABELS[k]).toBeTruthy()
    expect(baseKind("klaude")).toBe("claude")
    expect(baseKind("claude")).toBe("claude")
    expect(baseKind("codex")).toBe("codex")
    expect(baseKind("opencode")).toBe("opencode")
    expect(baseKind(undefined)).toBeUndefined()
})

test("kindEnv: the kind's workspace env from config, else none", () => {
    const agents = {
        klaude: { env: { CLAUDE_CONFIG_DIR: "/h/.claude-2" } },
        codex: { env: "nope" },
    }
    const env = kindEnv("klaude", agents)
    expect(env).toEqual({ CLAUDE_CONFIG_DIR: "/h/.claude-2" })
    // a copy: the caller may extend it
    env.X = "1"
    expect(agents.klaude.env).toEqual({ CLAUDE_CONFIG_DIR: "/h/.claude-2" })
    expect(kindEnv("claude", agents)).toEqual({})
    expect(kindEnv("codex", agents)).toEqual({})
    expect(kindEnv("klaude", undefined)).toEqual({})
})

describe("opencode models", () => {
    test("three Gemini 4 models, two efforts each, all on the opencode provider", () => {
        expect(OPENCODE_MODEL_IDS).toEqual([
            "neon-medium",
            "neon-high",
            "carbon-medium",
            "carbon-high",
            "hydrogen-medium",
            "hydrogen-high",
        ])
        for (const m of OPENCODE_MODELS) {
            expect(m.model).toMatch(/^opencode\/gemini-4-/)
            expect(["medium", "high"]).toContain(m.effort)
        }
        expect(DEFAULT_OPENCODE_MODEL).toBe("neon-high")
    })

    test("opencodeModel finds an id, else null", () => {
        expect(opencodeModel("carbon-medium")).toMatchObject({
            model: "opencode/gemini-4-carbon",
            effort: "medium",
        })
        expect(opencodeModel("default")).toBeNull()
        expect(opencodeModel(undefined)).toBeNull()
    })

    test("opencodeSelector: provider/model#variant; unknown gives the default", () => {
        expect(opencodeSelector("hydrogen-high")).toBe(
            "opencode/gemini-4-hydrogen#high"
        )
        expect(opencodeSelector("neon-medium")).toBe(
            "opencode/gemini-4-neon#medium"
        )
        for (const id of ["default", "", null, undefined, "gpt-6"])
            expect(opencodeSelector(id)).toBe("opencode/gemini-4-neon#high")
    })

    test("opencodeModelLabel: kind and model", () => {
        expect(opencodeModelLabel("neon-high")).toBe("OpenCode · Neon, high")
        expect(opencodeModelLabel("nope")).toBe("OpenCode")
    })
})
