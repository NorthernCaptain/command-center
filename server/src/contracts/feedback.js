/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

// Shared PR-feedback helpers used by the PR watcher (which records rounds and
// queues the feedback prompt) and the worker service ("Address feedback"):
// both must build the same outbox dedupe key and agree on the current round.

/**
 * Hidden line a task agent ends every PR comment, reply and review body with.
 * Agents post from Leo's account: without it the PR watcher would take an
 * agent's own report for Leo's review input (and the open item would hold
 * back the PR's later rounds). The watcher honors it only from the PR
 * author's account, so a reviewer cannot hide a comment with it.
 */
export const AGENT_MARKER = "<!-- cc-agent -->"
const AGENT_MARKER_RE = /<!--\s*cc-agent\b[^>]*-->/i

/** Does a comment body carry the agent marker? */
export function hasAgentMarker(body) {
    return AGENT_MARKER_RE.test(String(body || ""))
}

/**
 * May the task's agent settle this item as no_action (with a note, no
 * GitHub reply)? Only an item from a bot (e.g. a reviewer bot's "no open
 * findings" review) or from the PR author's account (the agent's own
 * comment: it posts from Leo's account). Never a failed check and never a
 * person's review: those still need a fix or a reply on GitHub.
 * from_bot / from_pr_author are set when the watcher records the item; an
 * item recorded before them counts as a bot's by its `[bot]` login.
 */
export function agentMayDismiss(item) {
    if (!item || item.kind === "ci_failure") return false
    if (item.from_bot || item.from_pr_author) return true
    return /\[bot\]$/i.test(String(item.author || ""))
}

const PR_URL_RE =
    /^https:\/\/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/

/** "https://github.com/acme/aws-lambda/pull/812" -> { repo, number }. */
export function parsePrUrl(url) {
    const m = PR_URL_RE.exec(String(url || ""))
    return m ? { repo: m[1], number: Number(m[2]) } : null
}

/**
 * Outbox dedupe key for the feedback prompt of one PR round:
 * "round-<repo>-<number>-<round>". Throws on a URL that is not a GitHub PR.
 */
export function feedbackDedupeKey(prUrl, round) {
    const pr = parsePrUrl(prUrl)
    if (!pr) throw new Error(`not a GitHub PR URL: ${prUrl}`)
    if (!Number.isInteger(round) || round < 1)
        throw new Error(`invalid feedback round: ${round}`)
    return `round-${pr.repo}-${pr.number}-${round}`
}

/**
 * The round to work on for one PR: the OLDEST round that still has an open
 * actionable item (later rounds wait until it is resolved), or null.
 * `items` = latest record per feedback item id.
 */
export function currentRound(items, prUrl) {
    let min = null
    for (const it of items || []) {
        if (it.pr !== prUrl || it.status !== "open" || !it.actionable) continue
        if (min === null || it.round < min) min = it.round
    }
    return min
}
