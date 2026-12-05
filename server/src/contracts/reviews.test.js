/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import {
    DEFAULT_REVIEW_MODEL,
    REVIEW_MODEL_IDS,
    REVIEW_MODELS,
    effectiveReviewModel,
    reviewModel,
} from "./reviews.js"
import { AGENT_KINDS } from "./agentKinds.js"

test("every agent kind has review models; klaude shares claude's", () => {
    for (const k of AGENT_KINDS)
        expect(REVIEW_MODELS[k].length).toBeGreaterThan(0)
    expect(REVIEW_MODELS.klaude).toBe(REVIEW_MODELS.claude)
    expect(reviewModel("klaude", "opus-high")).toMatchObject({
        model: "opus",
        effort: "high",
    })
    expect(reviewModel("codex", "opus-high")).toBeNull()
})

test("model ids: default first, each once", () => {
    expect(REVIEW_MODEL_IDS[0]).toBe(DEFAULT_REVIEW_MODEL)
    expect(new Set(REVIEW_MODEL_IDS).size).toBe(REVIEW_MODEL_IDS.length)
    expect(REVIEW_MODEL_IDS).toContain("terra-xhigh")
})

test("opencode review models are the opencode models", () => {
    expect(reviewModel("opencode", "carbon-high")).toMatchObject({
        model: "opencode/gemini-4-carbon",
        effort: "high",
    })
    expect(reviewModel("claude", "carbon-high")).toBeNull()
    expect(REVIEW_MODEL_IDS).toContain("hydrogen-medium")
})

test("effectiveReviewModel: own ids stay; default is the CLI's, but neon-high for opencode", () => {
    expect(effectiveReviewModel("claude", "opus-high")).toBe("opus-high")
    expect(effectiveReviewModel("claude", "default")).toBe("default")
    expect(effectiveReviewModel("claude", "terra-high")).toBe("default")
    expect(effectiveReviewModel("opencode", "carbon-medium")).toBe(
        "carbon-medium"
    )
    expect(effectiveReviewModel("opencode", "default")).toBe("neon-high")
    expect(effectiveReviewModel("opencode", "opus-high")).toBe("neon-high")
})
