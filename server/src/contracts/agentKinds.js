/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

// Agent kinds of task workers and PR review agents (docs/04, docs/09). A
// kind is a CLI and an account: "klaude" is Claude Code signed in with a
// second account (its own CLAUDE_CONFIG_DIR, config `agents.klaude.env`).
// herdr knows the CLI only: klaude runs as its "claude" kind, in a
// workspace whose env points the CLI at that account. Usage limits are per
// kind (per account). The web client imports this module too (keep it free
// of node and zod imports).
//
// "opencode" is the opencode CLI on Google's Gemini 4 models, billed through
// the opencode account (provider `opencode/`, never `google/`). It has no
// model flag in its TUI, so the model travels in its inline config (env, see
// workers/mcpArgs.js) and every opencode agent has an explicit model.

export const AGENT_KINDS = ["claude", "klaude", "codex", "opencode"]

export const AGENT_KIND_LABELS = {
    claude: "Claude",
    klaude: "Klaude",
    codex: "Codex",
    opencode: "OpenCode",
}

/**
 * The models of the opencode kind: id (stored in task.worker_model, the
 * workers.opencode_model setting and the review model settings), the
 * `provider/model` and the reasoning effort (opencode's model variant).
 */
export const OPENCODE_MODELS = [
    {
        id: "neon-medium",
        model: "opencode/gemini-4-neon",
        effort: "medium",
        label: "Neon, medium",
    },
    {
        id: "neon-high",
        model: "opencode/gemini-4-neon",
        effort: "high",
        label: "Neon, high",
    },
    {
        id: "carbon-medium",
        model: "opencode/gemini-4-carbon",
        effort: "medium",
        label: "Carbon, medium",
    },
    {
        id: "carbon-high",
        model: "opencode/gemini-4-carbon",
        effort: "high",
        label: "Carbon, high",
    },
    {
        id: "hydrogen-medium",
        model: "opencode/gemini-4-hydrogen",
        effort: "medium",
        label: "Hydrogen, medium",
    },
    {
        id: "hydrogen-high",
        model: "opencode/gemini-4-hydrogen",
        effort: "high",
        label: "Hydrogen, high",
    },
]
export const OPENCODE_MODEL_IDS = OPENCODE_MODELS.map((m) => m.id)
/** The opencode model when none is chosen. */
export const DEFAULT_OPENCODE_MODEL = "neon-high"

/** The opencode model `id`, or null (unknown, "default", empty). */
export function opencodeModel(id) {
    return OPENCODE_MODELS.find((m) => m.id === id) || null
}

/**
 * The model selector opencode takes (`provider/model#variant`) of a model
 * id. An unknown id gives the default one: an opencode agent never runs
 * without an explicit `opencode/` model.
 */
export function opencodeSelector(id) {
    const m = opencodeModel(id) || opencodeModel(DEFAULT_OPENCODE_MODEL)
    return `${m.model}#${m.effort}`
}

/** "OpenCode · Neon, high": a kind with its model, for pickers. */
export function opencodeModelLabel(id) {
    const m = opencodeModel(id)
    return m
        ? `${AGENT_KIND_LABELS.opencode} · ${m.label}`
        : AGENT_KIND_LABELS.opencode
}

const RUNS_AS = { klaude: "claude" }

/** The CLI (herdr agent kind) a kind runs: klaude -> claude. */
export function baseKind(kind) {
    return RUNS_AS[kind] || kind
}

/**
 * Extra env of a kind's agent workspace, from config `agents.<kind>.env`
 * (e.g. klaude: { CLAUDE_CONFIG_DIR }); {} when none.
 */
export function kindEnv(kind, agents) {
    const env = agents && agents[kind] && agents[kind].env
    return env && typeof env === "object" ? { ...env } : {}
}
