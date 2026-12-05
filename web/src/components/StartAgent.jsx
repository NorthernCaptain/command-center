/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import { useEffect, useState } from "react"
import { api as defaultApi } from "../lib/api.js"
import {
    AGENT_KIND_LABELS,
    DEFAULT_OPENCODE_MODEL,
    OPENCODE_MODELS,
    SETTINGS_DEFAULTS,
    WORKER_KINDS,
    agentLabel,
} from "../lib/constants.js"
import { useKnownRepos } from "./RepoPicker.jsx"

export const WORKER_KIND_LABELS = AGENT_KIND_LABELS

/**
 * What the picker offers: one entry per kind, and one per model for
 * opencode ("opencode:neon-high"), so the model is picked with the kind.
 */
export const AGENT_CHOICES = WORKER_KINDS.flatMap((k) =>
    k === "opencode" ? OPENCODE_MODELS.map((m) => `opencode:${m.id}`) : [k]
)

/** The picker value of a kind (+ model, opencode only). */
export function choiceOf(kind, model) {
    if (kind !== "opencode") return kind
    const id = OPENCODE_MODELS.some((m) => m.id === model)
        ? model
        : DEFAULT_OPENCODE_MODEL
    return `opencode:${id}`
}

/** Picker value -> { kind, model } (model: opencode only). */
export function parseChoice(choice) {
    const [kind, model] = String(choice).split(":")
    return model ? { kind, model } : { kind }
}

const choiceLabel = (choice) => {
    const { kind, model } = parseChoice(choice)
    return agentLabel(kind, model)
}

/** workers.default_kind from a flat or nested settings object. */
export function defaultKindOf(settings) {
    if (!settings) return null
    if (settings["workers.default_kind"])
        return settings["workers.default_kind"]
    return (settings.workers && settings.workers.default_kind) || null
}

/** workers.opencode_model from a flat or nested settings object. */
export function opencodeModelOf(settings) {
    if (!settings) return null
    if (settings["workers.opencode_model"])
        return settings["workers.opencode_model"]
    return (settings.workers && settings.workers.opencode_model) || null
}

/**
 * Start button with an agent select (Claude, Klaude, Codex, one entry per
 * opencode model). The choice defaults to the task's worker_kind (and
 * worker_model), else the workers.default_kind (and workers.opencode_model)
 * setting, else its default. A task without repos asks for one (it becomes
 * the main repo): onStart(kind, repo | null, model?) -> Promise (model only
 * for opencode). `label`: the button's verb
 * (Relaunch for an agent that is gone); `askRepo` false: never ask for a
 * repo (a relaunch works in the task's existing folders).
 */
export default function StartAgent({
    task,
    onStart,
    label = "Start",
    askRepo = true,
    api = defaultApi,
}) {
    const [picked, setPicked] = useState(null)
    // { choice, explicit }: explicit when the settings named the model
    const [fallback, setFallback] = useState(null)
    const [busy, setBusy] = useState(false)
    const [repo, setRepo] = useState("")
    // an opencode task without a (known) model takes the setting's model,
    // like the server does (task model, then workers.opencode_model)
    const taskModelOk = OPENCODE_MODELS.some((m) => m.id === task.worker_model)
    const needsSettings =
        !task.worker_kind || (task.worker_kind === "opencode" && !taskModelOk)
    const fromTask = needsSettings
        ? null
        : choiceOf(task.worker_kind, task.worker_model)
    const needsRepo = askRepo && !(task.repos && task.repos.length)
    const known = useKnownRepos(api, needsRepo)

    useEffect(() => {
        if (!needsSettings) return
        let alive = true
        api.getSettings()
            .then((res) => {
                const settings = res && res.settings
                const k = task.worker_kind || defaultKindOf(settings)
                const m = opencodeModelOf(settings)
                if (alive && WORKER_KINDS.includes(k))
                    setFallback({
                        choice: choiceOf(k, m),
                        explicit: OPENCODE_MODELS.some((x) => x.id === m),
                    })
            })
            .catch(() => {}) // keep the built-in default
        return () => {
            alive = false
        }
    }, [api, needsSettings, task.worker_kind])

    const choice =
        picked ||
        fromTask ||
        (fallback && fallback.choice) ||
        choiceOf(
            task.worker_kind || SETTINGS_DEFAULTS["workers.default_kind"],
            SETTINGS_DEFAULTS["workers.opencode_model"]
        )

    // Send the model only when it is known: picked, the task's, or named
    // by the settings. A built-in default (settings pending or failed) is
    // left to the server, which applies workers.opencode_model itself.
    const modelKnown = Boolean(
        picked || fromTask || (fallback && fallback.explicit)
    )

    async function start() {
        setBusy(true)
        try {
            const { kind, model: m } = parseChoice(choice)
            const model = modelKnown ? m : undefined
            const args = [kind, needsRepo ? repo : null]
            await onStart(...(model ? [...args, model] : args))
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="start-agent" role="group" aria-label={`${label} agent`}>
            {needsRepo ? (
                <select
                    className="select-pill"
                    aria-label="Repo for the agent"
                    value={repo}
                    disabled={busy || known === null}
                    onChange={(e) => setRepo(e.target.value)}
                >
                    <option value="">
                        {known === null ? "loading repos…" : "pick a repo"}
                    </option>
                    {(known || []).map((r) => (
                        <option key={r.name} value={r.name}>
                            {r.name}
                        </option>
                    ))}
                </select>
            ) : null}
            <select
                className="select-pill"
                aria-label="Agent kind"
                value={choice}
                disabled={busy}
                onChange={(e) => setPicked(e.target.value)}
            >
                {AGENT_CHOICES.map((c) => (
                    <option key={c} value={c}>
                        {choiceLabel(c)}
                    </option>
                ))}
            </select>
            <button
                type="button"
                className="btn btn-accent btn-sm"
                aria-label={`${label} with ${choiceLabel(choice)}`}
                title={needsRepo && !repo ? "Pick a repo first" : undefined}
                disabled={busy || (needsRepo && !repo)}
                onClick={start}
            >
                <span aria-hidden="true">▶</span> {label}
            </button>
        </div>
    )
}
