/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import StartAgent, {
    AGENT_CHOICES,
    choiceOf,
    defaultKindOf,
    opencodeModelOf,
    parseChoice,
} from "./StartAgent.jsx"
import { sampleTask } from "../../test/helpers.js"

const withRepo = (over = {}) =>
    sampleTask({ repos: [{ name: "aws-lambda", role: "main" }], ...over })

const settingsApi = (settings) => ({
    getSettings: jest.fn(async () => ({ settings })),
})

describe("defaultKindOf", () => {
    it("reads flat or nested settings", () => {
        expect(defaultKindOf({ "workers.default_kind": "codex" })).toBe("codex")
        expect(defaultKindOf({ workers: { default_kind: "codex" } })).toBe(
            "codex"
        )
        expect(defaultKindOf({})).toBeNull()
        expect(defaultKindOf(null)).toBeNull()
    })
})

describe("StartAgent", () => {
    it("defaults to the task's worker kind without asking the settings", async () => {
        const api = settingsApi({})
        const onStart = jest.fn(async () => {})
        render(
            <StartAgent
                task={withRepo({ worker_kind: "codex" })}
                onStart={onStart}
                api={api}
            />
        )
        expect(screen.getByLabelText("Agent kind")).toHaveValue("codex")
        fireEvent.click(
            screen.getByRole("button", { name: "Start with Codex" })
        )
        await waitFor(() => expect(onStart).toHaveBeenCalledWith("codex", null))
        expect(api.getSettings).not.toHaveBeenCalled()
    })

    it("offers the second Claude account (Klaude)", async () => {
        const onStart = jest.fn(async () => {})
        render(
            <StartAgent
                task={withRepo({ worker_kind: "klaude" })}
                onStart={onStart}
                api={settingsApi({})}
            />
        )
        expect(
            screen.getByRole("option", { name: "Klaude" })
        ).toBeInTheDocument()
        fireEvent.click(
            screen.getByRole("button", { name: "Start with Klaude" })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith("klaude", null)
        )
    })

    it("falls back to the settings default, and the user can pick", async () => {
        const api = settingsApi({ "workers.default_kind": "codex" })
        const onStart = jest.fn(async () => {})
        render(<StartAgent task={withRepo()} onStart={onStart} api={api} />)
        expect(screen.getByLabelText("Agent kind")).toHaveValue("claude")
        await waitFor(() =>
            expect(screen.getByLabelText("Agent kind")).toHaveValue("codex")
        )
        fireEvent.change(screen.getByLabelText("Agent kind"), {
            target: { value: "claude" },
        })
        fireEvent.click(
            screen.getByRole("button", { name: "Start with Claude" })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith("claude", null)
        )
        await waitFor(() =>
            expect(
                screen.getByRole("button", { name: "Start with Claude" })
            ).not.toBeDisabled()
        )
    })

    it("keeps the built-in default when settings fail or are invalid", async () => {
        const api = {
            getSettings: jest.fn(async () => ({
                settings: { "workers.default_kind": "gpt" },
            })),
        }
        const { unmount } = render(
            <StartAgent task={withRepo()} onStart={jest.fn()} api={api} />
        )
        await waitFor(() => expect(api.getSettings).toHaveBeenCalled())
        expect(screen.getByLabelText("Agent kind")).toHaveValue("claude")
        unmount()
        const failing = {
            getSettings: jest.fn(async () => {
                throw new Error("down")
            }),
        }
        render(
            <StartAgent task={withRepo()} onStart={jest.fn()} api={failing} />
        )
        await waitFor(() => expect(failing.getSettings).toHaveBeenCalled())
        expect(screen.getByLabelText("Agent kind")).toHaveValue("claude")
    })

    it("ignores a settings answer after unmount", async () => {
        let resolve
        const api = {
            getSettings: jest.fn(() => new Promise((r) => (resolve = r))),
        }
        const { unmount } = render(
            <StartAgent task={withRepo()} onStart={jest.fn()} api={api} />
        )
        unmount()
        resolve({ settings: { "workers.default_kind": "codex" } })
        await Promise.resolve()
    })

    it("a task without repos asks for one before Start", async () => {
        const api = {
            getSettings: jest.fn(async () => ({ settings: {} })),
            listRepos: jest.fn(async () => ({
                repos: [{ name: "aws-batch" }, { name: "web-trace" }],
            })),
        }
        const onStart = jest.fn(async () => {})
        render(
            <StartAgent
                task={sampleTask({ repos: [] })}
                onStart={onStart}
                api={api}
            />
        )
        const start = screen.getByRole("button", { name: "Start with Claude" })
        expect(start).toBeDisabled()
        expect(start).toHaveAttribute("title", "Pick a repo first")
        const pick = screen.getByLabelText("Repo for the agent")
        await waitFor(() => expect(pick).not.toBeDisabled())
        fireEvent.change(pick, { target: { value: "aws-batch" } })
        expect(start).not.toBeDisabled()
        fireEvent.click(start)
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith("claude", "aws-batch")
        )
    })

    it("no repo list (error) keeps Start disabled", async () => {
        const api = {
            getSettings: jest.fn(async () => ({ settings: {} })),
            listRepos: jest.fn(async () => {
                throw new Error("down")
            }),
        }
        render(
            <StartAgent
                task={sampleTask({ repos: undefined })}
                onStart={jest.fn()}
                api={api}
            />
        )
        await waitFor(() =>
            expect(
                screen.getByRole("option", { name: "pick a repo" })
            ).toBeTruthy()
        )
        expect(
            screen.getByRole("button", { name: "Start with Claude" })
        ).toBeDisabled()
    })
})

describe("opencode choices", () => {
    it("choiceOf / parseChoice: a kind, or opencode with its model", () => {
        expect(choiceOf("codex")).toBe("codex")
        expect(choiceOf("opencode", "carbon-high")).toBe("opencode:carbon-high")
        // no or unknown model: the default one
        expect(choiceOf("opencode")).toBe("opencode:neon-high")
        expect(choiceOf("opencode", "gpt-6")).toBe("opencode:neon-high")
        expect(parseChoice("codex")).toEqual({ kind: "codex" })
        expect(parseChoice("opencode:neon-medium")).toEqual({
            kind: "opencode",
            model: "neon-medium",
        })
        expect(AGENT_CHOICES).toEqual([
            "claude",
            "klaude",
            "codex",
            "opencode:neon-medium",
            "opencode:neon-high",
            "opencode:carbon-medium",
            "opencode:carbon-high",
            "opencode:hydrogen-medium",
            "opencode:hydrogen-high",
        ])
    })

    it("opencodeModelOf reads flat or nested settings", () => {
        expect(
            opencodeModelOf({ "workers.opencode_model": "carbon-high" })
        ).toBe("carbon-high")
        expect(
            opencodeModelOf({ workers: { opencode_model: "carbon-high" } })
        ).toBe("carbon-high")
        expect(opencodeModelOf({})).toBeNull()
        expect(opencodeModelOf(null)).toBeNull()
    })

    it("one entry per model, labelled with the kind", () => {
        render(
            <StartAgent
                task={withRepo({ worker_kind: "claude" })}
                onStart={jest.fn()}
                api={settingsApi({})}
            />
        )
        const labels = [...screen.getByLabelText("Agent kind").options].map(
            (o) => o.textContent
        )
        expect(labels).toEqual([
            "Claude",
            "Klaude",
            "Codex",
            "OpenCode · Neon, medium",
            "OpenCode · Neon, high",
            "OpenCode · Carbon, medium",
            "OpenCode · Carbon, high",
            "OpenCode · Hydrogen, medium",
            "OpenCode · Hydrogen, high",
        ])
    })

    it("an opencode task starts on its own model and passes it on", async () => {
        const onStart = jest.fn(async () => {})
        render(
            <StartAgent
                task={withRepo({
                    worker_kind: "opencode",
                    worker_model: "carbon-medium",
                })}
                onStart={onStart}
                api={settingsApi({})}
            />
        )
        expect(screen.getByLabelText("Agent kind")).toHaveValue(
            "opencode:carbon-medium"
        )
        fireEvent.click(
            screen.getByRole("button", {
                name: "Start with OpenCode · Carbon, medium",
            })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith(
                "opencode",
                null,
                "carbon-medium"
            )
        )
    })

    it("the settings default kind + opencode model; the user can pick another model", async () => {
        const api = settingsApi({
            "workers.default_kind": "opencode",
            "workers.opencode_model": "hydrogen-high",
        })
        const onStart = jest.fn(async () => {})
        render(<StartAgent task={withRepo()} onStart={onStart} api={api} />)
        await waitFor(() =>
            expect(screen.getByLabelText("Agent kind")).toHaveValue(
                "opencode:hydrogen-high"
            )
        )
        fireEvent.change(screen.getByLabelText("Agent kind"), {
            target: { value: "opencode:neon-medium" },
        })
        fireEvent.click(
            screen.getByRole("button", {
                name: "Start with OpenCode · Neon, medium",
            })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith(
                "opencode",
                null,
                "neon-medium"
            )
        )
    })
    it("an opencode task without a model takes the setting's model, not another kind", async () => {
        const api = settingsApi({
            "workers.default_kind": "claude",
            "workers.opencode_model": "carbon-high",
        })
        const onStart = jest.fn(async () => {})
        render(
            <StartAgent
                task={withRepo({ worker_kind: "opencode", worker_model: null })}
                onStart={onStart}
                api={api}
            />
        )
        await waitFor(() =>
            expect(screen.getByLabelText("Agent kind")).toHaveValue(
                "opencode:carbon-high"
            )
        )
        expect(api.getSettings).toHaveBeenCalled()
        fireEvent.click(
            screen.getByRole("button", {
                name: "Start with OpenCode · Carbon, high",
            })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith(
                "opencode",
                null,
                "carbon-high"
            )
        )
    })

    it("an opencode task without a model keeps opencode when settings fail, and leaves the model to the server", async () => {
        const api = {
            getSettings: jest.fn(async () => Promise.reject(new Error("down"))),
        }
        const onStart = jest.fn(async () => {})
        render(
            <StartAgent
                task={withRepo({ worker_kind: "opencode" })}
                onStart={onStart}
                api={api}
            />
        )
        await waitFor(() => expect(api.getSettings).toHaveBeenCalled())
        expect(screen.getByLabelText("Agent kind")).toHaveValue(
            "opencode:neon-high"
        )
        fireEvent.click(
            screen.getByRole("button", {
                name: "Start with OpenCode · Neon, high",
            })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith("opencode", null)
        )
    })

    it("Start before the settings answer sends no model (the server applies its setting)", async () => {
        const api = { getSettings: jest.fn(() => new Promise(() => {})) }
        const onStart = jest.fn(async () => {})
        render(
            <StartAgent
                task={withRepo({ worker_kind: "opencode" })}
                onStart={onStart}
                api={api}
            />
        )
        fireEvent.click(
            screen.getByRole("button", {
                name: "Start with OpenCode · Neon, high",
            })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith("opencode", null)
        )
    })

    it("settings with the opencode kind but no model leave the model to the server", async () => {
        const api = settingsApi({ "workers.default_kind": "opencode" })
        const onStart = jest.fn(async () => {})
        render(<StartAgent task={withRepo()} onStart={onStart} api={api} />)
        await waitFor(() => expect(api.getSettings).toHaveBeenCalled())
        await waitFor(() =>
            expect(screen.getByLabelText("Agent kind")).toHaveValue(
                "opencode:neon-high"
            )
        )
        fireEvent.click(
            screen.getByRole("button", {
                name: "Start with OpenCode · Neon, high",
            })
        )
        await waitFor(() =>
            expect(onStart).toHaveBeenCalledWith("opencode", null)
        )
    })
})
