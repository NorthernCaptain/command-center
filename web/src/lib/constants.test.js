/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import {
    SETTINGS_DEFAULTS,
    agentLabel,
    allowedStatuses,
    canTransition,
    isOpenStatus,
    taskKey,
} from "./constants.js"

describe("constants", () => {
    it("mirrors lifecycle transitions", () => {
        expect(canTransition("inbox", "ready")).toBe(true)
        expect(canTransition("inbox", "pr_open")).toBe(false)
        expect(canTransition("done", "done")).toBe(true)
        expect(canTransition("nope", "ready")).toBe(false)
        expect(allowedStatuses("done")).toEqual(["ready", "active", "done"])
        expect(allowedStatuses("waiting")).toContain("active")
        expect(isOpenStatus("cancelled")).toBe(false)
        expect(isOpenStatus("active")).toBe(true)
        expect(taskKey(7)).toBe("T-7")
    })
})

describe("agentLabel", () => {
    it("a kind, or an opencode agent with its model", () => {
        expect(agentLabel("claude")).toBe("Claude")
        expect(agentLabel("claude", "neon-high")).toBe("Claude")
        expect(agentLabel("opencode", "carbon-medium")).toBe(
            "OpenCode · Carbon, medium"
        )
        expect(agentLabel("opencode")).toBe("OpenCode")
        expect(agentLabel("opencode", "nope")).toBe("OpenCode")
        expect(agentLabel("other")).toBe("other")
    })

    it("the opencode model default matches the server's", () => {
        expect(SETTINGS_DEFAULTS["workers.opencode_model"]).toBe("neon-high")
    })
})
