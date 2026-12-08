/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

// Worker service: starts herdr workers for tasks, delivers prompts through
// the persistent outbox, follows agent status events, revives gone agents
// and runs the task-page actions. See docs/implementation/phase2-contracts.md
// (C) and docs/04-herdr-integration.md.
//
// Serialization: every herdr-facing operation of a task (start, revive,
// flush, status handling) runs on a per-task promise chain, so two
// deliveries/starts for one task never interleave. task.json read-modify-
// write goes through store.withTaskLock. Public methods take the chain;
// internal do*/flush helpers assume they already run on it.

import { enqueueOnce, errMessage } from "../agent/jobs/util.js"
import { currentRound, feedbackDedupeKey } from "../contracts/feedback.js"
import { canCreatePr, canTransition, prClosed } from "../contracts/lifecycle.js"
import { WORKER_KINDS } from "../contracts/schemas.js"
import {
    AGENT_KINDS,
    DEFAULT_OPENCODE_MODEL,
    baseKind,
    kindEnv,
    opencodeModel,
} from "../contracts/agentKinds.js"
import { systemClock } from "../util/clock.js"
import { AppError, NotFoundError, ValidationError } from "../util/errors.js"
import { nullLogger } from "../util/logger.js"
import { launchEnv, mcpLaunchArgs, quietLaunchArgs } from "./mcpArgs.js"
import { sameAgent } from "../herdr/agentIdentity.js"
import { findLimitLine } from "../herdr/usageLimit.js"
import { freeAgentName } from "../herdr/agentNames.js"
import { agentName, defaultBranch, folderName } from "./identity.js"
import {
    cleanPrompt,
    cleanupStartPrompt,
    isForcedClean,
    createPrPrompt,
    feedbackPrompt,
    freshContextPrompt,
    kickoffPrompt,
    oneLine,
    orderedRepos,
    resumePrompt,
    sendToAgentPrompt,
    sessionTitle,
} from "./prompts.js"

// limit banners: one shared detector (herdr/usageLimit.js)
export { USAGE_LIMIT_RE } from "../herdr/usageLimit.js"
export const BLOCKED_REASON = "Agent needs you (blocked)"
export const UNAVAILABLE_REASON = "Claude unavailable"
export const START_FAILED_REASON = "Agent failed to start"
export const PROMPT_FAILED_REASON = "Prompt not delivered"
export const UNCONFIRMED_REASON = "Agent prompt not confirmed"
export const UNCERTAIN_REASON = "Delivery uncertain"
export const DUPLICATE_REASON = "Two agents run this task: close one in herdr"
// Now reason of cc_report(review) (mcp/tools.js)
export const REVIEW_REASON = "Ready for review"
export const ACTIONS = [
    "create-pr",
    "address-feedback",
    "clean",
    "close-agent",
    "focus",
    "send",
    "relaunch-codex",
    "relaunch",
    "stop",
    "retry",
    "cancel",
]
const START_STATUSES = ["inbox", "ready", "active"]
// agent states in which Leo may close its workspace
const IDLE_STATES = ["idle", "done"]
const SENDABLE = ["idle", "done"]
// agent_sessions.close_after: Close agent with "Clean folders" queued the
// clean-up prompt as outbox row <id>, recorded before it is sent:
// "clean:<id>", plus ":working" once the agent worked after it was sent.
// The workspace closes when it is idle again and the folders are gone.
// ":left" (before ":working"): a turn ended with folders left and Leo was
// told; the close stays pending, later turns don't tell him again.
export const CLEAN_LEFT_REASON = "Clean-up left folders; agent kept open"
// runtime setting (default on): a task that moves to done or cancelled gets
// its agent's folders cleaned and its workspace closed (autoCloseOnDone)
export const AUTO_CLEAN_SETTING = "workers.auto_clean_on_done"

/** "clean:<id>[:left][:working]" -> { rowId, left, working } or null. */
export function parseCloseAfter(value) {
    const m = /^clean:(\d+)(:left)?(:working)?$/.exec(String(value || ""))
    return m
        ? { rowId: Number(m[1]), left: Boolean(m[2]), working: Boolean(m[3]) }
        : null
}
// A wait:true prompt that has not settled after this long is working: the
// agent took it (herdr reports agent_prompt_stalled within 5 s otherwise).
const CONFIRM_MS = 8000
// After a wait:false send, hold further sends until a status event arrives
// (or this long passes), so two prompts never land in one turn.
const SETTLE_MS = 15000
// A failed revive (herdr down) is retried by resync only after this long.
const REVIVE_BACKOFF_MS = 5 * 60 * 1000
const WAIT_ACTION =
    "wait for my next message (it follows right after this one) and act on it"
const MAX_TEXT = 100000

function toId(raw) {
    const n = Number(raw)
    if (!Number.isInteger(n) || n <= 0)
        throw new ValidationError("invalid task id", { id: raw })
    return n
}

/**
 * herdr answered with this error (server side), as opposed to a transport
 * failure. herdrClient puts herdr's error object into details; its own
 * timeouts and socket errors carry none.
 */
export function isServerError(err) {
    const d = err && err.details
    return Boolean(d && typeof d === "object" && (d.fromServer || d.code))
}

/** No reliable answer from herdr: the prompt may or may not have arrived. */
export function isTransportError(err) {
    if (!err) return false
    if (err.code === "socket") return true
    return err.code === "timeout" && !isServerError(err)
}

// Tasks that never get agent work again (revive, relaunch).
const CLOSED_STATUSES = ["done", "cancelled"]

/** A claimed PR not merged (or closed) yet: the PR watcher keeps polling. */
function hasOpenPr(task) {
    return (task.deliverables || []).some(
        (d) => d.disposition === "pr" && d.pr && !d.merged_at && !prClosed(d)
    )
}

function conflict(code, message, details) {
    return new AppError(code, message, { status: 409, details })
}

/**
 * @param {object} deps  see docs/implementation/phase2-contracts.md (C)
 * @param {string} [deps.localToken]  bearer token handed to workers (CC_TOKEN)
 * @param {number} [deps.confirmMs]   wait for kickoff/resume confirmation
 * @param {number} [deps.settleMs]
 * @param {number} [deps.reviveBackoffMs]
 * @param {number} [deps.tickMs]      periodic resync (default herdr.pollMs × 3)
 * @param {string|false} [deps.mcpHeadersHelper] headers helper for the
 *        worker's command-center MCP server (default install/mcp-headers.sh);
 *        false launches workers without the MCP flags
 */
export function createWorkerService({
    store,
    herdr,
    events,
    sessions,
    outbox,
    identity,
    settingsRepo,
    jobRunner,
    notifier,
    bus,
    config,
    clock = systemClock,
    log = nullLogger,
    localToken = "",
    confirmMs = CONFIRM_MS,
    settleMs = SETTLE_MS,
    reviveBackoffMs = REVIVE_BACKOFF_MS,
    tickMs,
    mcpHeadersHelper,
    // runs fn in one database transaction (outbox + sessions share the db);
    // fn must be synchronous
    transaction = (fn) => fn(),
}) {
    const herdrCfg = (config && config.herdr) || {}
    const treeDir = config.treeDir
    const localPort =
        (config.listeners &&
            config.listeners.local &&
            config.listeners.local.port) ||
        7788
    const tickEvery = tickMs ?? (herdrCfg.pollMs || 10000) * 3
    const now = () => clock.now().toISOString()
    /**
     * claude gets the task's session title (task id first) instead of one
     * it makes up; codex has no such flag and names its own.
     */
    const titleArgs = (kind, task) =>
        baseKind(kind) === "claude" ? ["--name", sessionTitle(task)] : []
    /** Flags giving the worker the command-center MCP server (mcpArgs.js). */
    const mcpArgs = (kind) =>
        mcpHeadersHelper === false
            ? []
            : mcpLaunchArgs(kind, {
                  url: `http://127.0.0.1:${localPort}/mcp`,
                  ...(mcpHeadersHelper
                      ? { headersHelper: mcpHeadersHelper }
                      : {}),
              })
    /**
     * Env that gives an opencode worker its model and the MCP server (inline
     * config, mcpArgs.js launchEnv); {} for the other kinds. Set at
     * workspace creation, the only place an agent's env is set.
     */
    const mcpEnv = (kind, model) =>
        launchEnv(kind, {
            model,
            ...(mcpHeadersHelper === false
                ? {}
                : { url: `http://127.0.0.1:${localPort}/mcp` }),
        })

    const chains = new Map()
    const opGen = new Map() // taskId -> count of operations begun
    const inflight = new Map() // taskId -> ms of the last wait:false send
    const blockedNotified = new Set() // session ids
    const limited = new Set() // session ids showing a usage-limit banner
    const reviveFailedAt = new Map() // taskId -> ms of the last failed revive
    const reviving = new Set() // task ids revived by reviveOrphans right now
    // taskId -> herdr panes of the extra agents running its conversation
    const duplicates = new Map()
    const background = new Set()
    let started = false
    let unsubscribeBus = null
    // PR watcher ({ addressFeedback }), bound after both exist (system.js)
    let feedbackDelivery = null
    function setFeedbackDelivery(fd) {
        feedbackDelivery =
            fd && typeof fd.addressFeedback === "function" ? fd : null
    }
    let timer = null
    let resyncing = null

    // ---- plumbing --------------------------------------------------------

    /** Run fn after every earlier operation of the task finished. */
    function serial(taskId, fn) {
        // every operation on the task bumps its generation (agentBusy)
        opGen.set(taskId, (opGen.get(taskId) || 0) + 1)
        const prev = chains.get(taskId) || Promise.resolve()
        const run = prev.then(fn)
        const tail = run.catch(() => {})
        chains.set(taskId, tail)
        tail.then(() => {
            if (chains.get(taskId) === tail) chains.delete(taskId)
        })
        return run
    }

    /** Fire-and-forget with logging (event handlers). */
    let recovered = null // recover() promise

    function bg(promise, what) {
        const p = Promise.resolve(promise)
            .catch((err) =>
                log.warn({ err: errMessage(err) }, `worker ${what} failed`)
            )
            .finally(() => background.delete(p))
        background.add(p)
        return p
    }

    function emitState(taskId, state) {
        try {
            bus.emit("agent.updated", { task_id: taskId, data: { state } })
        } catch (err) {
            log.warn({ err: errMessage(err) }, "agent.updated listener failed")
        }
    }

    async function logEvent(taskId, type, data, actor = "system") {
        try {
            await store.appendEvent(taskId, { type, data }, actor)
        } catch (err) {
            log.warn({ err: errMessage(err), type }, "worker event not logged")
        }
    }

    async function patchFlags(taskId, flags, reason) {
        try {
            await store.updateTask(
                taskId,
                { flags },
                { actor: "system", reason }
            )
        } catch (err) {
            log.warn({ err: errMessage(err) }, "worker flags not updated")
        }
    }

    /**
     * The agent went back to work on a task waiting for Leo's review (he
     * answered it, or asked for more): it is not ready any more. review ->
     * active (pr_open when a claimed PR is still open, so the PR watcher
     * keeps polling it) and the "Ready for review" Now flag goes; the agent
     * reports review / ready_for_pr again when it is done.
     */
    async function leaveReview(taskId) {
        let left = null
        try {
            await store.withTaskLock(taskId, async () => {
                const { task } = await store.getTask(taskId)
                if (task.status !== "review") return
                const patch = { status: hasOpenPr(task) ? "pr_open" : "active" }
                const reason = String(
                    (task.flags && task.flags.now_reason) || ""
                )
                if (
                    task.flags &&
                    task.flags.now &&
                    reason.startsWith(REVIEW_REASON)
                )
                    patch.flags = { now: false, now_reason: null }
                await store.updateTask(taskId, patch, {
                    actor: "system",
                    reason: "agent working again",
                })
                left = {
                    to: patch.status,
                    now_reason: patch.flags ? reason : null,
                }
            })
        } catch (err) {
            log.warn({ err: errMessage(err), task: taskId }, "review not left")
            return null
        }
        if (left)
            await logEvent(taskId, "agent_resumed_work", { from: "review" })
        return left
    }

    /**
     * Undo leaveReview() when the agent could not be relaunched after all:
     * back to review unless the task moved on meanwhile. The "Ready for
     * review" Now flag comes back only when no other Now flag (e.g. the
     * launch failure) took its place.
     */
    async function restoreReview(taskId, left) {
        if (!left) return
        try {
            await store.withTaskLock(taskId, async () => {
                const { task } = await store.getTask(taskId)
                const f = task.flags || {}
                if (
                    task.status !== left.to ||
                    !canTransition(task.status, "review")
                )
                    return
                const patch = { status: "review" }
                if (left.now_reason && !f.now)
                    patch.flags = { now: true, now_reason: left.now_reason }
                await store.updateTask(taskId, patch, {
                    actor: "system",
                    reason: "agent relaunch failed",
                })
            })
        } catch (err) {
            log.warn(
                { err: errMessage(err), task: taskId },
                "review not restored"
            )
        }
    }

    /** Clear flags.now when it was set for `reason` (and nothing else). */
    async function clearNowIf(taskId, reason, extra = {}) {
        try {
            await store.withTaskLock(taskId, async () => {
                const { task } = await store.getTask(taskId)
                const f = task.flags || {}
                if (!f.now || !String(f.now_reason || "").startsWith(reason))
                    return
                await store.updateTask(
                    taskId,
                    { flags: { now: false, now_reason: null, ...extra } },
                    { actor: "system", reason: `${reason}: resolved` }
                )
            })
        } catch (err) {
            log.warn({ err: errMessage(err) }, "worker flags not cleared")
        }
    }

    async function notify(title, body) {
        if (!notifier) return
        try {
            await notifier.notify({ title, body, sound: "request" })
        } catch (err) {
            log.warn({ err: errMessage(err) }, "notification failed")
        }
    }

    async function retrack() {
        try {
            const live = await sessions.live()
            events.track(live.map((s) => s.pane_id).filter(Boolean))
        } catch (err) {
            log.warn({ err: errMessage(err) }, "herdr track failed")
        }
    }

    async function kindFor(task, kind) {
        let k = kind || task.worker_kind
        if (!k && settingsRepo) {
            try {
                k = await settingsRepo.get("workers.default_kind", null)
            } catch {
                k = null
            }
        }
        k = k || "claude"
        if (!WORKER_KINDS.includes(k))
            throw new ValidationError(`invalid worker kind: ${k}`)
        return k
    }

    /**
     * The opencode model id of a worker of `kind`: the explicit one (an
     * unknown id is a ValidationError), else the task's, else the
     * workers.opencode_model setting, else the default. null for any other
     * kind. An opencode agent always gets an explicit model, so it can never
     * fall back to another provider.
     */
    async function modelFor(task, kind, model) {
        if (baseKind(kind) !== "opencode") return null
        if (model) {
            if (!opencodeModel(model))
                throw new ValidationError(`invalid opencode model: ${model}`)
            return model
        }
        if (opencodeModel(task.worker_model)) return task.worker_model
        let m = null
        if (settingsRepo) {
            try {
                m = await settingsRepo.get("workers.opencode_model", null)
            } catch {
                m = null
            }
        }
        return opencodeModel(m) ? m : DEFAULT_OPENCODE_MODEL
    }

    function envFor(taskId) {
        return {
            CC_TASK_ID: String(taskId),
            CC_URL: `http://127.0.0.1:${localPort}`,
            CC_TOKEN: localToken || "",
        }
    }

    async function getAgent(name) {
        try {
            return await herdr.agentGet(name)
        } catch (err) {
            log.warn({ err: errMessage(err), name }, "herdr agent.get failed")
            return undefined // unknown (herdr unreachable), not "absent"
        }
    }

    /**
     * The session's agent in herdr: by its name, else the agent in its
     * pane when that one has no name. A CLI restarted by hand in the pane
     * (e.g. after a login problem) comes back without its herdr name; it
     * is still ours and gets the name back (reclaim). An agent under
     * another name in the pane is not ours: null.
     * -> info | null (gone) | undefined (herdr unreachable)
     */
    async function sessionAgent(session) {
        const info = await getAgent(session.name)
        if (info !== null || !session.pane_id) return info
        const inPane = await getAgent(session.pane_id)
        if (inPane === undefined) return undefined
        if (!inPane || inPane.name) return null
        return reclaim(session.task_id, session.name, inPane)
    }

    /**
     * Give an agent that lost its herdr name ours back, so prompts and
     * look-ups by name reach it again. On failure the info keeps name null
     * and callers address it by pane (targetOf).
     */
    async function reclaim(taskId, name, info) {
        const pane = info.paneId
        try {
            await herdr.agentRename(pane, name)
        } catch (err) {
            log.warn(
                { err: errMessage(err), task: taskId, pane },
                "herdr agent.rename failed"
            )
            return { ...info }
        }
        await logEvent(taskId, "agent_renamed", { name, pane_id: pane })
        return { ...info, name }
    }

    /** herdr target for the session's agent: its name, else its pane. */
    const targetOf = (session, info) =>
        info && info.name !== session.name && session.pane_id
            ? session.pane_id
            : session.name

    /**
     * A live herdr agent running this conversation (any name, any pane),
     * null when none, undefined when herdr cannot list its agents.
     */
    async function runningConversation(sessionId, cliKind) {
        if (!sessionId) return null
        let list
        try {
            list = await herdr.agentList()
        } catch (err) {
            log.warn({ err: errMessage(err) }, "herdr agent.list failed")
            return undefined
        }
        return (
            (list || []).find(
                (a) =>
                    a.sessionId === sessionId &&
                    a.paneId &&
                    (!cliKind || a.kind === cliKind)
            ) || null
        )
    }

    /** base, else base-2 … base-9 (first name herdr does not know). */
    const freeName = (base) => freeAgentName(base, getAgent)

    /**
     * Prompt and wait briefly for the agent to take it. "confirmed" when it
     * finished or herdr's own wait expired (it went working); "stalled" when
     * herdr says it took the text but did not start working; "uncertain" on a
     * transport failure (no herdr answer). Other errors are thrown; never
     * retried.
     */
    async function submitConfirmed(name, text) {
        try {
            await herdr.agentPrompt(name, text, {
                wait: true,
                timeoutMs: confirmMs,
            })
            return "confirmed"
        } catch (err) {
            if (isTransportError(err)) return "uncertain"
            if (err && err.code === "timeout") return "confirmed"
            if (err && err.code === "agent_prompt_stalled") return "stalled"
            throw err
        }
    }

    async function flagUncertain(taskId, what, err) {
        await patchFlags(
            taskId,
            {
                error: `${UNCERTAIN_REASON} — check the agent (${what}: ${errMessage(err)})`,
                now: true,
                now_reason: UNCERTAIN_REASON,
            },
            "delivery uncertain"
        )
    }

    async function recordGone(taskId, base, error) {
        try {
            const row = await sessions.create({ ...base, state: "gone" })
            await sessions.end(row.id, "gone")
        } catch (err) {
            log.warn({ err: errMessage(err) }, "gone session not recorded")
        }
        await patchFlags(
            taskId,
            {
                error: `herdr: ${error}`,
                now: true,
                now_reason: START_FAILED_REASON,
            },
            "agent start failed"
        )
        emitState(taskId, "gone")
    }

    async function endSession(session, state = "gone") {
        await sessions.end(session.id, state)
        inflight.delete(session.task_id)
        limited.delete(session.id)
        blockedNotified.delete(session.id)
        emitState(session.task_id, state)
        await retrack()
    }

    async function folderInfo(task) {
        let folders = []
        try {
            folders = task.slug ? await identity.scanFolders(task.slug) : []
        } catch (err) {
            log.warn({ err: errMessage(err) }, "tree scan failed")
        }
        const names = folders.map((f) => f.folder)
        const main =
            folders.find((f) => f.role === "main") ||
            (orderedRepos(task)[0] &&
                folders.find((f) => f.repo === orderedRepos(task)[0].name))
        let mainFolder = main ? main.folder : null
        const repo = orderedRepos(task)[0]
        if (!mainFolder && repo && task.branch && task.slug)
            mainFolder = folderName({
                repo: repo.name,
                branch: task.branch,
                slug: task.slug,
            })
        return { names, mainFolder }
    }

    /**
     * Workspace + agent + first prompt. Failures after the workspace exists
     * record a gone session and flag the task; the workspace is never closed.
     */
    async function launch(taskId, task, opts) {
        const { kind, name, args = [], prompt, eventType, actor, data } = opts
        const model = opts.model ?? null
        let ws
        try {
            ws = await herdr.workspaceCreate({
                cwd: treeDir,
                label: `T-${taskId} ${oneLine(task.title, 40)}`,
                // the kind's account (klaude: its own CLAUDE_CONFIG_DIR)
                env: {
                    ...kindEnv(kind, config.agents),
                    ...envFor(taskId),
                    ...mcpEnv(kind, model),
                },
                focus: false,
            })
        } catch (err) {
            await patchFlags(
                taskId,
                {
                    error: `herdr: workspace create failed: ${errMessage(err)}`,
                    now: true,
                    now_reason: START_FAILED_REASON,
                },
                "agent start failed"
            )
            throw err
        }
        const base = {
            task_id: taskId,
            name,
            workspace_id: ws.workspaceId,
            pane_id: ws.paneId,
            kind,
            session_id: null,
        }
        let delivery
        try {
            await herdr.agentStart({
                name,
                kind: baseKind(kind),
                paneId: ws.paneId,
                args: [
                    ...mcpArgs(kind),
                    ...quietLaunchArgs(kind),
                    ...(baseKind(kind) === "codex"
                        ? [
                              "--sandbox",
                              "workspace-write",
                              "-c",
                              "sandbox_workspace_write.network_access=true",
                          ]
                        : []),
                    ...titleArgs(kind, task),
                    ...args,
                ],
                timeoutMs: herdrCfg.startTimeoutMs,
            })
            delivery = await submitConfirmed(name, prompt)
        } catch (err) {
            await recordGone(taskId, base, errMessage(err))
            await logEvent(
                taskId,
                "agent_failed",
                { name, kind, error: errMessage(err) },
                actor
            )
            throw err
        }
        const info = await getAgent(name)
        const session = await sessions.create({
            ...base,
            session_id: (info && info.sessionId) || null,
            state:
                (info && info.status) ||
                (delivery === "confirmed" ? "working" : "unknown"),
        })
        const what = eventType === "agent_started" ? "kickoff" : "resume"
        if (delivery === "uncertain")
            await flagUncertain(taskId, `${what} prompt`, {
                message: "no answer from herdr",
            })
        if (delivery === "stalled")
            await patchFlags(
                taskId,
                {
                    error: `herdr: ${name} did not start working on the ${what} prompt; check the pane`,
                    now: true,
                    now_reason: UNCONFIRMED_REASON,
                },
                "agent prompt not confirmed"
            )
        try {
            await herdr.reportMetadata(ws.workspaceId, {
                task: `T-${taskId}`,
                status: "active",
            })
        } catch (err) {
            log.debug?.({ err: errMessage(err) }, "herdr metadata skipped")
        }
        await logEvent(
            taskId,
            eventType,
            {
                name,
                kind,
                ...(model ? { model } : {}),
                workspace_id: ws.workspaceId,
                pane_id: ws.paneId,
                session_id: session.session_id,
                delivery,
                ...(data || {}),
            },
            actor
        )
        emitState(taskId, session.state)
        await retrack()
        return { session, delivery }
    }

    // ---- start -------------------------------------------------------------

    /** Launch delivery -> public status: "ok" | "stalled" | "uncertain". */
    function launchStatus(delivery) {
        return delivery === "confirmed" ? "ok" : delivery
    }

    async function doStart(
        id,
        { kind, model: modelOpt, actor = "system" } = {}
    ) {
        const { task } = await store.getTask(id)
        if (
            !START_STATUSES.includes(task.status) ||
            !canTransition(task.status, "active")
        )
            throw conflict(
                "invalid_state",
                `T-${id} is ${task.status}; Start needs inbox, ready or active`,
                { status: task.status }
            )
        if (await sessions.current(id))
            throw conflict("agent_running", `T-${id} already has a live agent`)
        const repos = orderedRepos(task)
        if (!repos.length)
            throw conflict("no_repo", `T-${id} has no repos; set them first`)
        const k = await kindFor(task, kind)
        const model = await modelFor(task, k, modelOpt)

        if (task.wants_asana && !(task.asana && task.asana.gid)) {
            try {
                enqueueOnce(jobRunner, "asana_create", id)
            } catch (err) {
                log.warn({ err: errMessage(err) }, "asana_create not queued")
            }
        }

        const slug = task.slug || (await identity.newSlug())
        const branch = task.branch || defaultBranch(task)
        const work = [
            repos[0].name,
            ...repos
                .slice(1)
                .filter((r) => r.role === "work")
                .map((r) => r.name),
        ]
        const warnings = []
        for (const repo of work) {
            const r = await identity.checkBranch(repo, branch, id)
            if (!r.ok)
                throw conflict("branch_conflict", r.reason, {
                    repo,
                    branch,
                    suggestion: r.suggestion ?? null,
                })
            if (r.warning) warnings.push(r.warning)
        }

        // The agent name needs herdr: pick it before the task changes, so a
        // failure here leaves the task as it was.
        const name = await freeName(agentName(task))

        let prevStatus = null
        const updated = await store.withTaskLock(id, async () => {
            const { task: cur } = await store.getTask(id)
            // re-check under the lock: the branch checks above are async and
            // Leo may have finished or cancelled the task meanwhile
            if (
                !START_STATUSES.includes(cur.status) ||
                !canTransition(cur.status, "active")
            )
                throw conflict(
                    "invalid_state",
                    `T-${id} is ${cur.status}; Start needs inbox, ready or active`,
                    { status: cur.status }
                )
            if (await sessions.current(id))
                throw conflict(
                    "agent_running",
                    `T-${id} already has a live agent`
                )
            prevStatus = cur.status
            const deliverables = [...(cur.deliverables || [])]
            for (const repo of work) {
                if (deliverables.some((d) => d.repo === repo)) continue
                deliverables.push({
                    repo,
                    branch,
                    role: "work",
                    created_at: now(),
                    disposition: "pending",
                    pr: null,
                    claimed_at: null,
                    merged_at: null,
                })
            }
            const r = await store.updateTask(
                id,
                {
                    slug,
                    branch,
                    deliverables,
                    worker_kind: k,
                    worker_model: model,
                    flags: { error: null },
                    // active BEFORE the kickoff goes out, so the worker can
                    // report review / ready_for_pr as soon as it starts
                    ...(cur.status !== "active" ? { status: "active" } : {}),
                },
                { actor, reason: "start" }
            )
            return r.task
        })

        let launched
        try {
            launched = await launch(id, updated, {
                kind: k,
                model,
                name,
                prompt: kickoffPrompt({
                    task: updated,
                    repos: orderedRepos(updated),
                    branch,
                    slug,
                    treeDir,
                }),
                eventType: "agent_started",
                actor,
                data: warnings.length ? { warnings } : undefined,
            })
        } catch (err) {
            // the worker never came up: undo "active", unless the task moved
            // on meanwhile (Leo or another path changed it). active -> inbox
            // is not a lifecycle move, so an inbox start rolls back to ready.
            // The launch error is what the caller sees, never a rollback one.
            if (prevStatus && prevStatus !== "active") {
                const back = canTransition("active", prevStatus)
                    ? prevStatus
                    : "ready"
                try {
                    await store.withTaskLock(id, async () => {
                        const { task: now2 } = await store.getTask(id)
                        if (now2.status === "active")
                            await store.updateTask(
                                id,
                                { status: back },
                                { actor, reason: "agent start failed" }
                            )
                    })
                } catch (rollbackErr) {
                    log.warn(
                        { err: errMessage(rollbackErr), task: id },
                        "start rollback failed"
                    )
                }
            }
            throw err
        }
        const { session, delivery } = launched
        return {
            session,
            warnings,
            delivery,
            status: launchStatus(delivery),
        }
    }

    // ---- revive ------------------------------------------------------------

    function resumeArgs(kind, sessionId) {
        const base = baseKind(kind)
        if (base === "codex") return ["resume", sessionId]
        if (base === "opencode") return ["-s", sessionId]
        return ["--resume", sessionId]
    }

    /**
     * An ended session of the task had a close pending on a clean-up prompt
     * still queued (its agent vanished before it went out; failed launches
     * since may have left newer records): the new session takes the close
     * over, so its workspace still closes after the clean-up.
     */
    async function carryClose(id, history, session) {
        const clean = new Set(
            ((await outbox.pending(id)) || [])
                .filter((r) => r.reason === "clean")
                .map((r) => r.id)
        )
        if (!clean.size) return
        const from = history.find((s) => {
            const mark = s.id !== session.id && parseCloseAfter(s.close_after)
            return mark && clean.has(mark.rowId)
        })
        if (!from) return
        await sessions.update(session.id, {
            close_after: `clean:${parseCloseAfter(from.close_after).rowId}`,
        })
        await sessions.update(from.id, { close_after: null })
    }

    async function doRevive(id, opts = {}) {
        const { fresh = false, kind: kindOverride, actor = "system" } = opts
        const { task } = await store.getTask(id)
        // a done / cancelled task is only revived for its clean-up
        // (autoCloseOnDone, a pending Clean): no other work on it
        const closed = CLOSED_STATUSES.includes(task.status)
        const action =
            closed && opts.action
                ? `T-${id} is ${task.status}: do no other work on it; ${opts.action}`
                : opts.action
        const cur = await sessions.current(id)
        if (cur) {
            // Already live: an action is just a delivery.
            if (!action) return { session: cur, revived: false }
            await outbox.enqueue({
                task_id: id,
                text: action,
                reason: "revive",
            })
            const r = await flushTask(id, { revive: false })
            // every revive path reports { delivery, status, error? } alike
            return {
                session: cur,
                revived: false,
                delivery: r.status,
                status: r.status,
                ...(r.error ? { error: r.error } : {}),
            }
        }
        const kind = await kindFor(task, kindOverride)
        const model = await modelFor(task, kind, opts.model)
        const history = [...((await sessions.history(id)) || [])].sort(
            (a, b) => b.id - a.id
        )
        const last = history[0] || null
        const base = agentName(task)
        const { names, mainFolder } = await folderInfo(task)

        // The agent this task launched still runs (session record was
        // stopped or lost): adopt it instead of starting a second one. Only
        // under the name it was recorded with (start may have used a
        // suffixed name because another agent held the base one) and, when
        // both are known, with the same herdr session id.
        const adoptName = (last && last.name) || base
        let existing = fresh ? null : await getAgent(adoptName)
        // a CLI several kinds share (claude: claude / klaude) says nothing
        // about the account: adopt it only with a record naming our kind
        const sharedCli =
            existing &&
            AGENT_KINDS.filter((k) => baseKind(k) === existing.kind).length > 1
        let adopt = Boolean(
            existing &&
            // herdr knows the CLI; the record knows the account
            existing.kind === baseKind(kind) &&
            (last ? last.kind === kind : !sharedCli) &&
            existing.paneId &&
            sameAgent(last, existing)
        )
        // The conversation we would resume already runs, under no name or
        // in another pane (a CLI restarted by hand): adopt that one, never
        // start a second agent on the same conversation. One running under
        // another agent's name is left alone, and nothing is started.
        if (!adopt && !fresh && last && last.kind === kind) {
            const twin = await runningConversation(
                last.session_id,
                baseKind(kind)
            )
            if (twin && twin.name && twin.name !== adoptName) {
                await flagDuplicate(id, adoptName, last.session_id, [
                    twin.paneId,
                ])
                throw conflict(
                    "agent_running",
                    `T-${id}'s conversation already runs in herdr pane ${twin.paneId} as "${twin.name}": close that agent, or rename it to ${adoptName}`
                )
            }
            if (twin) {
                existing = twin.name ? twin : await reclaim(id, adoptName, twin)
                adopt = true
            }
        }
        if (adopt) {
            const session = await sessions.create({
                task_id: id,
                name: adoptName,
                workspace_id: existing.workspaceId ?? null,
                pane_id: existing.paneId,
                kind,
                session_id:
                    existing.sessionId ?? (last && last.session_id) ?? null,
                state: existing.status || "unknown",
            })
            await logEvent(
                id,
                "agent_adopted",
                { name: adoptName, kind },
                actor
            )
            emitState(id, session.state)
            await retrack()
            await carryClose(id, history, session)
            // a closed task: the clean-up prompt follows, nothing else
            if (!action || closed)
                return { session, revived: true, adopted: true }
            // more work for it: not ready for review any more (before the
            // prompt goes out, so its next review report is not undone)
            await leaveReview(id)
            await outbox.enqueue({
                task_id: id,
                text: resumePrompt({ task, folder: mainFolder, action }),
                reason: "revive",
            })
            const r = await flushTask(id, { revive: false })
            return {
                session,
                revived: true,
                adopted: true,
                delivery: r.status,
                status: r.status,
                ...(r.error ? { error: r.error } : {}),
            }
        }

        // A relaunched agent always gets work (an action, the message that
        // follows, or "continue"), and its session starts as working, so no
        // idle -> working transition will leave review later: do it now,
        // before the prompt goes out (undone if the launch fails).
        const left = await leaveReview(id)
        let name
        try {
            name = await freeName(base)
        } catch (err) {
            await restoreReview(id, left)
            throw err
        }
        const canResume = Boolean(
            !fresh && last && last.kind === kind && last.session_id
        )
        let prompt
        if (canResume) {
            prompt = resumePrompt({ task, folder: mainFolder, action })
        } else if (closed) {
            prompt = cleanupStartPrompt({
                task,
                treeDir,
                action: opts.action || WAIT_ACTION,
            })
        } else {
            const [artifact, feedback] = await Promise.all([
                store.getArtifact(id).catch(() => null),
                store.listFeedback
                    ? store.listFeedback(id).catch(() => [])
                    : [],
            ])
            prompt = freshContextPrompt({
                task,
                artifact,
                feedback,
                folders: names,
                treeDir,
            })
            if (action) prompt += `\n\nThen: ${String(action).trim()}`
        }
        let launched
        try {
            launched = await launch(id, task, {
                kind,
                model,
                name,
                args: canResume ? resumeArgs(kind, last.session_id) : [],
                prompt,
                eventType: "agent_revived",
                actor,
                data: { resumed: canResume },
            })
        } catch (err) {
            await restoreReview(id, left)
            throw err
        }
        const { session, delivery } = launched
        await carryClose(id, history, session)
        return {
            session,
            revived: true,
            resumed: canResume,
            delivery,
            status: launchStatus(delivery),
        }
    }

    // ---- outbox flush ------------------------------------------------------

    async function markBlocked(id, session) {
        if (blockedNotified.has(session.id)) return
        blockedNotified.add(session.id)
        await patchFlags(
            id,
            { now: true, now_reason: BLOCKED_REASON },
            "agent blocked"
        )
        let title = ""
        try {
            title = (await store.getTask(id)).task.title
        } catch {
            title = ""
        }
        await notify(`T-${id}: agent needs you`, title || BLOCKED_REASON)
        await logEvent(id, "agent_blocked", { name: session.name })
    }

    /**
     * Send the oldest pending prompt when the agent can take it.
     * -> { status: "empty"|"sent"|"queued"|"blocked"|"failed", outbox_id?, error? }
     */
    /**
     * Closed tasks get no queued work: a done or cancelled task keeps only
     * the Clean prompt. Returns the pending rows that may still be sent.
     */
    /**
     * Does this clean-up row fit the task's status now? The forced one only
     * fits a cancelled task, the plain one only a done task: a prompt queued
     * before a reopen and a later close of the other kind is stale.
     */
    function cleanFits(row, task) {
        return (
            CLOSED_STATUSES.includes(task.status) &&
            isForcedClean(row.text) === (task.status === "cancelled")
        )
    }

    /**
     * Re-read the task just before a clean-up row is sent: true when it still
     * fits, false when it was dropped as stale (cancelled + event), null when
     * the task can't be read (keep it queued).
     */
    async function cleanStillFits(id, row) {
        let task
        try {
            task = (await store.getTask(id)).task
        } catch {
            return null
        }
        if (cleanFits(row, task)) return true
        await outbox.cancel(row.id)
        await logEvent(id, "agent_prompts_dropped", {
            status: task.status,
            outbox_ids: [row.id],
            reasons: [row.reason],
        })
        return false
    }

    async function dropClosedWork(id, pending) {
        let task
        try {
            task = (await store.getTask(id)).task
        } catch {
            return pending
        }
        // the Clean prompt only fits the closed status it was made for: one
        // still queued when the task was reopened (or closed the other way)
        // is dropped too
        const open = !CLOSED_STATUSES.includes(task.status)
        if (open && !pending.some((r) => r.reason === "clean")) return pending
        const keep = (r) =>
            open
                ? r.reason !== "clean"
                : r.reason === "clean" && cleanFits(r, task)
        const dropped = pending.filter((r) => !keep(r))
        for (const r of dropped) await outbox.cancel(r.id)
        if (dropped.length)
            await logEvent(id, "agent_prompts_dropped", {
                status: task.status,
                outbox_ids: dropped.map((r) => r.id),
                reasons: dropped.map((r) => r.reason),
            })
        return pending.filter(keep)
    }

    async function flushTask(id, { revive = true } = {}) {
        let revived = false
        for (let attempt = 0; attempt < 2; attempt++) {
            const pending = await dropClosedWork(id, await outbox.pending(id))
            if (!pending.length) return { status: "empty" }
            // two agents run the conversation: nothing goes to either
            if (duplicates.has(id)) return { status: "queued" }
            let session = await sessions.current(id)
            if (!session) {
                if (!revive || revived) return { status: "queued" }
                revived = true
                let r
                try {
                    r = await doRevive(id, { action: WAIT_ACTION })
                } catch (err) {
                    reviveFailedAt.set(id, clock.now().getTime())
                    throw err
                }
                reviveFailedAt.delete(id)
                session = r.session
                // Unknown whether the resume prompt landed: hold the queue.
                if (r.status === "uncertain") return { status: "queued" }
            }
            if (limited.has(session.id)) return { status: "queued" }
            const since = inflight.get(id)
            if (since !== undefined && clock.now().getTime() - since < settleMs)
                return { status: "queued" }
            const info = await sessionAgent(session)
            if (info === undefined) return { status: "queued" }
            // gone, or the name now belongs to another agent: never send
            // there; end the session (the next attempt revives safely)
            if (info === null || !sameAgent(session, info)) {
                await endSession(session, "gone")
                continue
            }
            const state = info.status || "unknown"
            if (state !== session.state) {
                await sessions.update(session.id, { state })
                emitState(id, state)
                if (state === "working") await leaveReview(id)
            }
            if (state === "blocked") {
                await markBlocked(id, session)
                return { status: "blocked" }
            }
            if (!SENDABLE.includes(state)) return { status: "queued" }

            const row = pending[0]
            // the task may have been reopened (and closed the other way)
            // while herdr answered: a clean-up prompt is checked again now
            if (row.reason === "clean") {
                const fits = await cleanStillFits(id, row)
                if (fits === null) return { status: "queued" }
                if (!fits) continue
            }
            // Persist "sending" before herdr gets the prompt: a crash mid-send
            // leaves the row 'sending', and startup fails it as uncertain
            // instead of sending it a second time.
            if (
                typeof outbox.markSending === "function" &&
                !(await outbox.markSending(row.id))
            )
                return { status: "queued" }
            try {
                await herdr.agentPrompt(targetOf(session, info), row.text, {
                    wait: false,
                })
            } catch (err) {
                // herdr refused the prompt outright (nothing was submitted):
                // back to pending so a later flush can send it
                const refused = [
                    "agent_blocked",
                    "agent_not_ready",
                    "agent_not_found",
                ].includes(err && err.code)
                if (refused && typeof outbox.release === "function")
                    await outbox.release(row.id)
                if (err && err.code === "agent_blocked") {
                    await markBlocked(id, session)
                    return { status: "blocked" }
                }
                if (err && err.code === "agent_not_ready")
                    return { status: "queued" }
                if (err && err.code === "agent_not_found") {
                    await endSession(session, "gone")
                    continue
                }
                const msg = errMessage(err)
                if (isTransportError(err)) {
                    await outbox.markFailed(
                        row.id,
                        `delivery uncertain: ${msg}`
                    )
                    await flagUncertain(id, row.reason, err)
                    await logEvent(id, "agent_prompt_uncertain", {
                        outbox_id: row.id,
                        reason: row.reason,
                        error: msg,
                    })
                    return {
                        status: "uncertain",
                        outbox_id: row.id,
                        error: msg,
                    }
                }
                await outbox.markFailed(row.id, msg)
                await patchFlags(
                    id,
                    {
                        error: `${PROMPT_FAILED_REASON} (${row.reason}): ${msg}`,
                        now: true,
                        now_reason: PROMPT_FAILED_REASON,
                    },
                    "agent prompt failed"
                )
                await logEvent(id, "agent_prompt_failed", {
                    outbox_id: row.id,
                    reason: row.reason,
                    error: msg,
                })
                return { status: "failed", outbox_id: row.id, error: msg }
            }
            await outbox.markSent(row.id)
            inflight.set(id, clock.now().getTime())
            await logEvent(id, "agent_prompt_sent", {
                outbox_id: row.id,
                reason: row.reason,
                name: session.name,
            })
            return { status: "sent", outbox_id: row.id }
        }
        return { status: "queued" }
    }

    // ---- herdr events ------------------------------------------------------

    async function checkUsage(id, session) {
        let text
        try {
            text = await herdr.agentRead(session.name, { lines: 40 })
        } catch {
            return
        }
        const line = findLimitLine(text)
        if (!line) {
            limited.delete(session.id)
            return
        }
        if (limited.has(session.id)) return
        limited.add(session.id)
        const msg = `${UNAVAILABLE_REASON}: ${oneLine(line, 200)}`
        await patchFlags(
            id,
            { error: msg, now: true, now_reason: UNAVAILABLE_REASON },
            "claude unavailable"
        )
        await notify(`T-${id}: ${UNAVAILABLE_REASON}`, msg)
        await logEvent(id, "agent_unavailable", {
            name: session.name,
            line: oneLine(line, 200),
        })
    }

    async function applyStatus(id, sessionId, status) {
        const s = await sessions.current(id)
        if (!s || s.id !== sessionId) return
        const prev = s.state
        inflight.delete(id)
        await sessions.update(s.id, { state: status })
        if (status !== prev) emitState(id, status)
        if (prev === "blocked" && status !== "blocked") {
            blockedNotified.delete(s.id)
            await clearNowIf(id, BLOCKED_REASON)
        }
        if (status === "working") limited.delete(s.id)
        if (status === "working" && prev !== "working") await leaveReview(id)
        if (status === "blocked") await markBlocked(id, s)
        if (
            baseKind(s.kind) === "claude" &&
            (status === "blocked" || status === "idle")
        )
            await checkUsage(id, s)
        if (s.close_after && (await settleCloseAfter(id, s, status))) return
        if (SENDABLE.includes(status)) await flushTask(id, { revive: false })
    }

    /**
     * A pending close (Close agent + Clean folders, or the automatic one
     * after done / cancelled) on a task that is open again (reopened, e.g. after a
     * mistaken Done): cancel its clean-up prompt if still queued, clear the
     * mark, log agent_close_cancelled. True when it dropped the close. A
     * task that can't be read keeps it.
     */
    async function dropCloseIfReopened(id, s) {
        if (!s || !s.close_after) return false
        let task
        try {
            task = (await store.getTask(id)).task
        } catch {
            return false
        }
        const mark = parseCloseAfter(s.close_after)
        const row = mark ? await outbox.byId(mark.rowId) : null
        // still closed: keep the close, unless its prompt is still queued and
        // was made for the other closed status (e.g. a forced clean-up from a
        // cancel, then reopened and done before it was sent)
        const stale = row && row.status === "pending" && !cleanFits(row, task)
        if (CLOSED_STATUSES.includes(task.status) && !stale) return false
        if (row && row.status === "pending") await outbox.cancel(row.id)
        await sessions.update(s.id, { close_after: null })
        await logEvent(id, "agent_close_cancelled", {
            name: s.name,
            reason: `task is ${task.status}`,
            prompt: row
                ? row.status === "pending"
                    ? "cancelled"
                    : row.status
                : "missing",
        })
        return true
    }

    /**
     * Close after clean (on the task chain): "working" marks that the agent
     * took the clean-up turn; once it is idle again with the prompt
     * delivered, the workspace closes if the task's folders are gone. Folders
     * left after it worked: the agent stopped (uncommitted or unpushed
     * work), or its deletion still runs in the background and wakes it when
     * done. The workspace stays open and Now is raised (once), but the close
     * stays pending: the next time the agent works and goes idle, the
     * folders are checked again. Returns true when the workspace was closed.
     */
    async function settleCloseAfter(id, s, status) {
        // the task was reopened meanwhile: no clean-up, no close
        if (await dropCloseIfReopened(id, s)) return false
        const mark = parseCloseAfter(s.close_after)
        const row = mark ? await outbox.byId(mark.rowId) : null
        // the clean-up prompt never reached the agent (failed, cancelled,
        // gone): no close
        if (!row || ["failed", "cancelled"].includes(row.status)) {
            await sessions.update(s.id, { close_after: null })
            await logEvent(id, "agent_close_cancelled", {
                name: s.name,
                prompt: row ? row.status : "missing",
            })
            return false
        }
        if (row.status !== "sent") return false
        if (status === "working") {
            if (!mark.working)
                await sessions.update(s.id, {
                    close_after: `clean:${mark.rowId}${mark.left ? ":left" : ""}:working`,
                })
            return false
        }
        // only an idle agent that worked since the prompt was sent is done
        if (!SENDABLE.includes(status) || !mark.working) return false
        let left
        try {
            const { task } = await store.getTask(id)
            left =
                task.slug && identity && identity.scanFolders
                    ? (await identity.scanFolders(task.slug, {
                          strict: true,
                      })) || []
                    : []
        } catch (err) {
            log.warn({ err: errMessage(err), task: id }, "close after clean")
            return false
        }
        if (!left.length) {
            try {
                await closeWorkspace(id, s, "system", { after: "clean" })
                return true
            } catch (err) {
                log.warn(
                    { err: errMessage(err), task: id },
                    "close after clean: workspace close failed"
                )
                return false
            }
        }
        // pending again, waiting for the agent's next turn; Leo is told
        // once per clean-up (a new one gets a new mark)
        await sessions.update(s.id, {
            close_after: `clean:${mark.rowId}:left`,
        })
        const folders = left.map((f) => f.folder)
        if (mark.left) return false
        await patchFlags(
            id,
            { now: true, now_reason: CLEAN_LEFT_REASON },
            "clean left folders"
        )
        await notify(`T-${id}: ${CLEAN_LEFT_REASON}`, folders.join(", "))
        await logEvent(id, "agent_close_skipped", { name: s.name, folders })
        return false
    }

    async function handleStatus({ paneId, status }) {
        if (!paneId || !status) return
        const s = await sessions.byPane(paneId)
        if (!s) return
        await serial(s.task_id, () => applyStatus(s.task_id, s.id, status))
    }

    async function endIfLive(sessionId, taskId) {
        const cur = await sessions.current(taskId)
        if (!cur || cur.id !== sessionId) return
        await endSession(cur, "gone")
        await logEvent(taskId, "agent_gone", { name: cur.name })
    }

    async function handleExited({ paneId }) {
        const s = await sessions.byPane(paneId)
        if (!s) return
        await serial(s.task_id, () => endIfLive(s.id, s.task_id))
    }

    async function handleClosed({ workspaceId }) {
        const live = await sessions.live()
        for (const s of live.filter((x) => x.workspace_id === workspaceId))
            await serial(s.task_id, () => endIfLive(s.id, s.task_id))
    }

    /**
     * Tasks with pending prompts but no live agent (e.g. revive failed while
     * herdr was down): revive and flush, at most once per resync per task and
     * only when the last failed revive is older than reviveBackoffMs. Done /
     * cancelled tasks are skipped, except for a pending Clean.
     */
    async function reviveOrphans() {
        let rows
        try {
            rows = (await outbox.pending()) || []
        } catch (err) {
            log.warn({ err: errMessage(err) }, "outbox scan failed")
            return
        }
        const byTask = new Map()
        for (const r of rows) {
            if (!byTask.has(r.task_id)) byTask.set(r.task_id, [])
            byTask.get(r.task_id).push(r)
        }
        const nowMs = clock.now().getTime()
        for (const [taskId, pending] of byTask) {
            if (reviving.has(taskId)) continue
            const failedAt = reviveFailedAt.get(taskId)
            if (failedAt !== undefined && nowMs - failedAt < reviveBackoffMs)
                continue
            if (await sessions.current(taskId)) continue
            let task
            try {
                task = (await store.getTask(taskId)).task
            } catch {
                continue
            }
            const closed = CLOSED_STATUSES.includes(task.status)
            if (closed && !pending.some((r) => r.reason === "clean")) continue
            reviving.add(taskId)
            try {
                await serial(taskId, () => flushTask(taskId))
            } catch (err) {
                log.warn(
                    { err: errMessage(err), task: taskId },
                    "revive for queued prompts failed"
                )
            } finally {
                reviving.delete(taskId)
            }
        }
    }

    /**
     * Another agent (another pane) runs a live session's conversation, e.g.
     * a CLI restarted by hand while the center had revived it elsewhere:
     * both would work the task at once; or a revive found it running under
     * another agent's name. Hold the task's prompts, flag Now and notify
     * Leo once per set of panes.
     */
    async function flagDuplicate(id, name, sessionId, panes) {
        const key = [...panes].sort().join(",")
        if (duplicates.get(id)?.key === key) return
        duplicates.set(id, { key, name, sessionId, panes: key.split(",") })
        await patchFlags(
            id,
            { now: true, now_reason: DUPLICATE_REASON },
            "agent duplicate"
        )
        await notify(
            `T-${id}: two agents run one conversation`,
            `${name} also runs in herdr pane ${key}: close one of them; prompts wait until then`
        )
        await logEvent(id, "agent_duplicate", { name, panes: key.split(",") })
    }

    /**
     * Flag every live session whose conversation also runs in another pane
     * (herdr's list); release tasks that have one agent again, clear
     * their Now and send what waited. A task flagged by a revive (no live
     * session) stays held while another agent's name still runs the
     * conversation in its pane; renamed to ours (or nameless) it is
     * released, and the revive that follows adopts it.
     */
    async function checkDuplicates(list) {
        const flagged = new Set()
        const live = await sessions.live()
        for (const s of live) {
            if (!s.session_id) continue
            const panes = (list || [])
                .filter(
                    (a) =>
                        a.sessionId === s.session_id &&
                        a.paneId &&
                        a.paneId !== s.pane_id
                )
                .map((a) => a.paneId)
            if (!panes.length) continue
            flagged.add(s.task_id)
            try {
                await flagDuplicate(s.task_id, s.name, s.session_id, panes)
            } catch (err) {
                log.warn(
                    { err: errMessage(err), task: s.task_id },
                    "duplicate agent flag failed"
                )
            }
        }
        // a flag left from before a restart (the map is in memory)
        for (const s of live) {
            if (flagged.has(s.task_id) || duplicates.has(s.task_id)) continue
            try {
                const { task } = await store.getTask(s.task_id)
                if (task.flags && task.flags.now_reason === DUPLICATE_REASON)
                    await clearNowIf(s.task_id, DUPLICATE_REASON)
            } catch (err) {
                log.warn(
                    { err: errMessage(err), task: s.task_id },
                    "stale duplicate flag not cleared"
                )
            }
        }
        for (const [id, dup] of [...duplicates]) {
            if (flagged.has(id)) continue
            const stillRuns = (list || []).some(
                (a) =>
                    a.sessionId === dup.sessionId &&
                    dup.panes.includes(a.paneId) &&
                    a.name &&
                    a.name !== dup.name
            )
            if (stillRuns && !(await sessions.current(id))) continue
            duplicates.delete(id)
            // the refused revive's back-off must not delay the one that
            // can adopt now
            reviveFailedAt.delete(id)
            try {
                await clearNowIf(id, DUPLICATE_REASON)
                await logEvent(id, "agent_duplicate_resolved", {})
                await serial(id, () => flushTask(id, { revive: false }))
            } catch (err) {
                log.warn(
                    { err: errMessage(err), task: id },
                    "flush after a duplicate agent failed"
                )
            }
        }
    }

    /** Reconcile live sessions with herdr's agent list; flush idle ones. */
    function resync() {
        if (resyncing) return resyncing
        resyncing = (async () => {
            let list
            try {
                list = await herdr.agentList()
            } catch (err) {
                log.warn({ err: errMessage(err) }, "herdr resync failed")
                return
            }
            const byPane = new Map(
                (list || []).filter((a) => a.paneId).map((a) => [a.paneId, a])
            )
            for (const s of await sessions.live()) {
                let a = byPane.get(s.pane_id)
                try {
                    // our pane's agent without a name (restarted by hand):
                    // it gets the name back
                    if (a && !a.name) a = await reclaim(s.task_id, s.name, a)
                    // herdr may learn the agent's session id after launch
                    // (or the post-launch agentGet failed): keep it, so a
                    // later revive resumes the conversation.
                    if (
                        a &&
                        (!a.name || a.name === s.name) &&
                        a.sessionId &&
                        a.sessionId !== s.session_id
                    )
                        await sessions.update(s.id, {
                            session_id: a.sessionId,
                        })
                    // the pane now runs an agent under another name: ours
                    // is gone
                    if (!a || (a.name && a.name !== s.name)) {
                        await serial(s.task_id, () =>
                            endIfLive(s.id, s.task_id)
                        )
                    } else if (a.status && a.status !== s.state) {
                        await handleStatus({
                            paneId: s.pane_id,
                            status: a.status,
                        })
                    } else if (SENDABLE.includes(a.status)) {
                        await serial(s.task_id, async () => {
                            // a pending close whose idle event was missed
                            // (e.g. while the service was down)
                            if (
                                s.close_after &&
                                (await settleCloseAfter(s.task_id, s, a.status))
                            )
                                return
                            await flushTask(s.task_id, { revive: false })
                        })
                    }
                } catch (err) {
                    log.warn(
                        { err: errMessage(err), task: s.task_id },
                        "resync of a session failed"
                    )
                }
            }
            await checkDuplicates(list)
            await reviveOrphans()
        })().finally(() => {
            resyncing = null
        })
        return resyncing
    }

    const listeners = {
        status: (ev) => bg(handleStatus(ev || {}), "status"),
        exited: (ev) => bg(handleExited(ev || {}), "exited"),
        closed: (ev) => bg(handleClosed(ev || {}), "closed"),
        resync: () => bg(resync(), "resync"),
    }

    function scheduleTick() {
        if (!started || !tickEvery) return
        timer = clock.setTimeout(async () => {
            timer = null
            await bg(resync(), "tick")
            scheduleTick()
        }, tickEvery)
    }

    // ---- public ------------------------------------------------------------

    /** Prompts cut off by a restart mid-send: uncertain, explicit Retry. */
    async function recoverInterrupted() {
        if (typeof outbox.recoverInterrupted !== "function") return
        for (const row of await outbox.recoverInterrupted()) {
            await flagUncertain(
                row.task_id,
                row.reason,
                new Error("interrupted while sending")
            )
            await logEvent(row.task_id, "agent_prompt_uncertain", {
                outbox_id: row.id,
                reason: row.reason,
                error: row.error,
            })
        }
    }

    /**
     * Fail prompts left 'sending' by a crash (once per process). Must run
     * before anything can send (scheduler, PR watcher, HTTP): a live
     * delivery in 'sending' would otherwise be failed as interrupted.
     * system.start() calls it first; start() awaits the same promise.
     */
    function recover() {
        if (!recovered)
            recovered = bg(recoverInterrupted(), "interrupted prompts")
        return recovered
    }

    async function start() {
        if (started) return
        started = true
        await recover()
        for (const [name, fn] of Object.entries(listeners)) events.on(name, fn)
        if (bus && typeof bus.subscribe === "function")
            unsubscribeBus = bus.subscribe(onBusEvent)
        await retrack()
        if (typeof events.start === "function") events.start()
        await bg(resync(), "startup resync")
        scheduleTick()
    }

    async function stop() {
        if (!started) return
        started = false
        for (const [name, fn] of Object.entries(listeners)) events.off(name, fn)
        if (unsubscribeBus) unsubscribeBus()
        unsubscribeBus = null
        if (timer !== null) clock.clearTimeout(timer)
        timer = null
        if (typeof events.stop === "function") events.stop()
        await idle()
    }

    /** Resolves when queued handlers and per-task chains are done. */
    async function idle() {
        for (let i = 0; i < 20; i++) {
            const work = [...background, ...chains.values()]
            if (!work.length) return
            await Promise.allSettled(work)
        }
    }

    async function startTask(taskId, opts = {}) {
        const id = toId(taskId)
        return serial(id, () => doStart(id, opts))
    }

    /**
     * Relaunch the task's agent. A done / cancelled task is never relaunched
     * here (the scheduler's launch_agent may fire after the task closed):
     * returns { skipped: true, status: "skipped", reason } instead.
     */
    async function revive(taskId, opts = {}) {
        const id = toId(taskId)
        return serial(id, async () => {
            const { task } = await store.getTask(id)
            if (CLOSED_STATUSES.includes(task.status))
                return {
                    skipped: true,
                    status: "skipped",
                    reason: `task is ${task.status}`,
                }
            return doRevive(id, opts)
        })
    }

    async function deliver(
        taskId,
        text,
        { reason = "prompt", dedupeKey } = {}
    ) {
        const id = toId(taskId)
        if (typeof text !== "string" || !text.trim())
            throw new ValidationError("prompt text is required")
        if (text.length > MAX_TEXT)
            throw new ValidationError("prompt text too long")
        await store.getTask(id)
        const row = await outbox.enqueue({
            task_id: id,
            text,
            reason,
            dedupe_key: dedupeKey ?? null,
        })
        if (row.status && row.status !== "pending")
            return { status: row.status, outbox_id: row.id, duplicate: true }
        return sendQueued(id, row)
    }

    /** Flush the task now and report what happened to this queued row. */
    async function sendQueued(id, row) {
        let res
        try {
            res = await serial(id, () => flushTask(id))
        } catch (err) {
            log.warn({ err: errMessage(err), task: id }, "delivery deferred")
            return {
                status: "queued",
                outbox_id: row.id,
                error: errMessage(err),
            }
        }
        if (
            res.outbox_id === row.id &&
            (res.status === "failed" || res.status === "uncertain")
        )
            return { status: res.status, outbox_id: row.id, error: res.error }
        if (res.outbox_id === row.id && res.status === "sent")
            return { status: "sent", outbox_id: row.id }
        if (res.status === "blocked")
            return { status: "blocked", outbox_id: row.id }
        return { status: "queued", outbox_id: row.id }
    }

    function requireStatus(task, statuses, what) {
        if (!statuses.includes(task.status))
            throw conflict(
                "invalid_state",
                `${what} needs status ${statuses.join(" or ")} (T-${task.id} is ${task.status})`,
                { status: task.status }
            )
    }

    /** Deliver unless the same kind of prompt is already queued. */
    async function deliverOnce(id, text, reason) {
        const dup = (await outbox.pending(id)).find((r) => r.reason === reason)
        if (dup) return { status: "queued", outbox_id: dup.id, duplicate: true }
        return deliver(id, text, { reason })
    }

    /**
     * "Address feedback": per PR, the OLDEST round with open actionable items
     * (later rounds wait for it). A prompt already queued under the shared
     * dedupe key is reused; a never-delivered round is sent under that key
     * (so the watcher will not send it again); a round already delivered is
     * re-sent without a key (Leo asked for it explicitly).
     */
    async function feedbackDeliveries(task) {
        const all = (await store.listFeedback(task.id)) || []
        const prs = [
            ...new Set(
                all
                    .filter((i) => i.status === "open" && i.actionable)
                    .map((i) => i.pr)
            ),
        ]
        if (!prs.length)
            throw conflict(
                "no_open_feedback",
                `T-${task.id} has no open feedback`
            )
        const rows = await outbox.list(task.id, { limit: 500 })
        const out = []
        for (const pr of prs) {
            const round = currentRound(all, pr)
            const items = all.filter(
                (i) =>
                    i.pr === pr &&
                    i.round === round &&
                    i.status === "open" &&
                    i.actionable
            )
            let key = null
            try {
                key = feedbackDedupeKey(pr, round)
            } catch {
                key = null
            }
            const prior = key && rows.find((r) => r.dedupe_key === key)
            if (prior && prior.status === "pending") {
                out.push({
                    status: "queued",
                    outbox_id: prior.id,
                    duplicate: true,
                })
                continue
            }
            const d = (task.deliverables || []).find((x) => x.pr === pr)
            const text = feedbackPrompt({
                task,
                pr,
                round,
                items,
                branch: (d && d.branch) || task.branch,
            })
            out.push(
                await deliver(task.id, text, {
                    reason: "pr_feedback",
                    dedupeKey: prior ? undefined : (key ?? undefined),
                })
            )
        }
        return out
    }

    function parseBody(body) {
        const b = body && typeof body === "object" ? body : {}
        const text = typeof b.text === "string" ? b.text.trim() : ""
        const quote = typeof b.quote === "string" ? b.quote.trim() : ""
        return { ...b, text, quote }
    }

    async function outboxRow(id, rawRowId, status) {
        const rowId = Number(rawRowId)
        if (!Number.isInteger(rowId) || rowId <= 0)
            throw new ValidationError("outbox id required")
        const row = await outbox.byId(rowId)
        if (!row || row.task_id !== id || row.status !== status)
            throw new NotFoundError(`${status} prompt ${rowId}`)
        return row
    }

    /**
     * The task's live agent, checked to be ours and idle (on the chain).
     * busyOk: any state will do (the automatic clean-up after done queues
     * its prompt for when the agent is idle).
     */
    async function idleAgent(id, { busyOk = false } = {}) {
        const cur = await sessions.current(id)
        if (!cur) throw conflict("no_agent", `T-${id} has no live agent`)
        const info = await herdr.agentGet(cur.pane_id || cur.name)
        const replaced = info && info.name && cur.name && info.name !== cur.name
        if (!info || !sameAgent(cur, info) || replaced)
            throw conflict(
                "agent_not_found",
                `${cur.name} is not running in its pane any more; close the workspace in herdr if you want it gone`
            )
        if (!busyOk && !IDLE_STATES.includes(info.status))
            throw conflict(
                "agent_busy",
                `${cur.name} is ${info.status}; close it when it is idle`,
                { state: info.status }
            )
        return cur
    }

    /** Close the session's herdr workspace and end it (on the chain). */
    async function closeWorkspace(id, cur, actor, extra = {}) {
        await herdr.workspaceClose(cur.workspace_id)
        await endSession(cur, "gone")
        await logEvent(
            id,
            "agent_closed",
            {
                name: cur.name,
                workspace_id: cur.workspace_id,
                pane_id: cur.pane_id,
                ...extra,
            },
            actor
        )
        // a closed workspace is no longer "kept open" (e.g. a second Clean
        // and close that removed the folders the first one left)
        await clearNowIf(id, CLEAN_LEFT_REASON)
        return { closed: true, workspace_id: cur.workspace_id }
    }

    /**
     * Close agent + Clean folders: queue the clean-up prompt, mark the
     * session close_after "clean:<outbox id>", then send it; settleCloseAfter
     * closes the workspace when that turn is over. A prompt that was not
     * delivered (failed / blocked, or later failed / cancelled) cancels it.
     * auto (after done / cancelled, autoCloseOnDone): the agent may be
     * busy, and a blocked one keeps the prompt queued (sent, then closed,
     * once it is idle); only a failed prompt cancels. A cancelled task gets
     * the forced clean-up (cleanPrompt).
     */
    async function closeAfterClean(id, task, actor, { auto = false } = {}) {
        requireStatus(task, CLOSED_STATUSES, "Clean folders")
        if (!task.slug)
            throw conflict("no_slug", `T-${id} has no folders to clean`)
        // Queue the prompt and record its row on the task chain: no flush
        // can send it before the session knows which row to wait for.
        const queuedClose = await serial(id, async () => {
            // automatic: the task may have been reopened since the done /
            // cancel that started it (cancelCleanOnReopen ran first): leave it
            if (auto && !(await stillStatus(id, task.status))) return null
            // a close whose prompt was made for the other closed status goes
            await dropCloseIfReopened(id, await sessions.current(id))
            // automatic: a close still pending (checked here, on the chain,
            // after any send in flight settled) is left to finish; one that
            // can't finish (prompt gone, failed, cancelled) is replaced
            if (auto) {
                const now = await sessions.current(id)
                if (now && now.close_after && !(await staleClose(now, task)))
                    return { skipped: "close_pending" }
            }
            const c = await idleAgent(id, { busyOk: auto })
            const dup = (
                await dropClosedWork(id, (await outbox.pending(id)) || [])
            ).find((r) => r.reason === "clean")
            // the prompt row and the marker commit together (a restart
            // never leaves one without the other)
            const r = transaction(() => {
                const queued =
                    dup ||
                    outbox.enqueue({
                        task_id: id,
                        text: cleanPrompt({ task }),
                        reason: "clean",
                        dedupe_key: null,
                    })
                sessions.update(c.id, { close_after: `clean:${queued.id}` })
                return queued
            })
            return { cur: c, row: r, duplicate: Boolean(dup) }
        })
        if (!queuedClose) return { skipped: "status" }
        if (queuedClose.skipped) return queuedClose
        const { cur, row, duplicate } = queuedClose
        const closeAfter = `clean:${row.id}`
        const delivery = duplicate
            ? { status: "queued", outbox_id: row.id, duplicate: true }
            : await sendQueued(id, row)
        const cancels = auto ? ["failed"] : ["failed", "blocked"]
        if (cancels.includes(delivery.status)) {
            await sessions.update(cur.id, { close_after: null })
            return { delivery, close_after: null }
        }
        await logEvent(
            id,
            "agent_close_requested",
            {
                name: cur.name,
                after: "clean",
                outbox_id: delivery.outbox_id,
                ...(auto ? { auto: true } : {}),
            },
            actor
        )
        return { delivery, close_after: closeAfter }
    }

    /**
     * A close that can't finish as it is: its prompt is gone, failed or
     * cancelled (e.g. dropped as stale by a flush), still queued but made
     * for the other closed status, or a plain clean-up (which keeps dirty
     * folders) already sent on a task that is cancelled now. A new clean-up
     * replaces it; after a sent one it goes out once that turn is over.
     */
    async function staleClose(cur, task) {
        const mark = parseCloseAfter(cur.close_after)
        const row = mark ? await outbox.byId(mark.rowId) : null
        if (!row || ["failed", "cancelled"].includes(row.status)) return true
        if (cleanFits(row, task)) return false
        return row.status === "pending" || task.status === "cancelled"
    }

    /** Has the task still this status (read now, on the task chain)? */
    async function stillStatus(id, status) {
        return (await store.getTask(id)).task.status === status
    }

    const SKIP_CODES = ["no_agent", "agent_not_found", "agent_busy"]

    /**
     * The task moved to done (close-out by the PR watcher or the Close out
     * button, or a plain Done) or to cancelled: with the setting
     * AUTO_CLEAN_SETTING (default on) its agent cleans its folders and its
     * workspace closes, as with Close agent + Clean folders. On a cancelled
     * task the clean-up drops uncommitted and unpushed work. A busy agent gets the clean-up prompt
     * when it is idle. Without folders (no slug) an idle agent is just
     * closed. No live agent but folders left: one is started for the
     * clean-up (startForCleanup). A close already pending: nothing to do. An
     * agent that can't be reached is skipped with an activity event.
     * @returns {Promise<object>} what happened (tests, logs)
     */
    async function autoCloseOnDone(taskId, { retry = true } = {}) {
        const id = toId(taskId)
        if (
            settingsRepo &&
            (await settingsRepo.get(AUTO_CLEAN_SETTING, true)) === false
        )
            return { skipped: "disabled" }
        const { task } = await store.getTask(id)
        if (!CLOSED_STATUSES.includes(task.status)) return { skipped: "status" }
        let cur = await sessions.current(id)
        if (!cur) {
            // no live agent: start one for the clean-up when folders are left
            const started = await startForCleanup(id, task)
            if (started) return started
            cur = await sessions.current(id)
            if (!cur) return { skipped: "no_agent" }
        }
        try {
            // with folders, closeAfterClean checks a pending close on the chain
            if (task.slug)
                return await closeAfterClean(id, task, "system", {
                    auto: true,
                })
            if (cur.close_after) return { skipped: "close_pending" }
            return await serial(id, async () =>
                (await stillStatus(id, task.status))
                    ? closeWorkspace(id, await idleAgent(id), "system", {
                          after: task.status,
                      })
                    : { skipped: "status" }
            )
        } catch (err) {
            // the recorded agent is gone (resync has not noticed yet): end
            // its session, then start one for the clean-up (once)
            if (retry && err && err.code === "agent_not_found") {
                await serial(id, () => endIfLive(cur.id, id))
                return autoCloseOnDone(id, { retry: false })
            }
            if (!SKIP_CODES.includes(err && err.code)) throw err
            await logEvent(id, "agent_auto_close_skipped", {
                name: cur.name,
                reason: errMessage(err),
            })
            return { skipped: err.code }
        }
    }

    /**
     * No live agent on a done / cancelled task: when its folders are still
     * there, start (resume or relaunch) its agent for the clean-up only; the
     * clean-up prompt and the close follow as for a live agent. null when an
     * agent is live now, else what was skipped.
     */
    async function startForCleanup(id, task) {
        if (!task.slug || !identity || !identity.scanFolders)
            return { skipped: "no_agent" }
        let left
        try {
            left =
                (await identity.scanFolders(task.slug, { strict: true })) || []
        } catch (err) {
            log.warn({ err: errMessage(err), task: id }, "clean-up folder scan")
            return { skipped: "no_agent" }
        }
        if (!left.length) return { skipped: "no_agent" }
        try {
            return await serial(id, async () => {
                if (!(await stillStatus(id, task.status)))
                    return { skipped: "status" }
                if (await sessions.current(id)) return null
                await doRevive(id, { action: WAIT_ACTION })
                await logEvent(id, "agent_cleanup_started", {
                    status: task.status,
                    folders: left.map((f) => f.folder),
                })
                return null
            })
        } catch (err) {
            await logEvent(id, "agent_auto_close_skipped", {
                reason: `could not start an agent for the clean-up: ${errMessage(err)}`,
            })
            return { skipped: "start_failed" }
        }
    }

    /**
     * A task that left done / cancelled (reopened): drop a pending close
     * and a Clean prompt still queued, so neither runs on the reopened task.
     */
    async function cancelCleanOnReopen(taskId) {
        const id = toId(taskId)
        await serial(id, async () => {
            await dropCloseIfReopened(id, await sessions.current(id))
            const pending = (await outbox.pending(id)) || []
            if (pending.some((r) => r.reason === "clean"))
                await dropClosedWork(id, pending)
        })
    }

    /**
     * bus listener for task status changes: to done or cancelled ->
     * autoCloseOnDone; to anything else -> cancelCleanOnReopen.
     */
    function onBusEvent(ev) {
        if (!ev || ev.type !== "task.updated" || !ev.data) return
        const { task, changed } = ev.data
        if (!task || !(changed || []).includes("status")) return
        if (CLOSED_STATUSES.includes(task.status))
            bg(autoCloseOnDone(ev.task_id), `auto close after ${task.status}`)
        else bg(cancelCleanOnReopen(ev.task_id), "cancel clean on reopen")
    }

    async function action(taskId, name, body, { actor = "system" } = {}) {
        const id = toId(taskId)
        if (!ACTIONS.includes(name)) throw new NotFoundError(`action ${name}`)
        const { task } = await store.getTask(id)
        const b = parseBody(body)
        let result = {}
        switch (name) {
            case "create-pr":
                if (!canCreatePr(task))
                    throw conflict(
                        "invalid_state",
                        `Create PR needs status ready_for_pr, or a PR state with a repo still without a PR (T-${id} is ${task.status})`,
                        { status: task.status }
                    )
                result.delivery = await deliverOnce(
                    id,
                    createPrPrompt({ task }),
                    "create_pr"
                )
                break
            case "address-feedback": {
                // The PR watcher owns the round queue (seals rounds, sends the
                // oldest first): go through it when it is wired.
                if (feedbackDelivery) {
                    const r = await feedbackDelivery.addressFeedback(id)
                    result = {
                        delivery: r.delivery,
                        round: r.round,
                        resent: r.resent,
                    }
                    break
                }
                const deliveries = await feedbackDeliveries(task)
                result = { delivery: deliveries[0], deliveries }
                break
            }
            case "clean":
                requireStatus(task, ["done"], "Clean folders")
                if (!task.slug)
                    throw conflict("no_slug", `T-${id} has no folders to clean`)
                result.delivery = await deliverOnce(
                    id,
                    cleanPrompt({ task }),
                    "clean"
                )
                break
            case "close-agent":
                // Leo closes the agent's herdr workspace, only while the
                // agent sits idle (never mid-work or at a dialog). With
                // clean: the clean-up prompt first, the close once it is done.
                if (b.clean === true) {
                    result = await closeAfterClean(id, task, actor)
                    break
                }
                result = await serial(id, async () =>
                    closeWorkspace(id, await idleAgent(id), actor)
                )
                break
            case "focus": {
                const cur = await sessions.current(id)
                if (!cur)
                    throw conflict("no_agent", `T-${id} has no live agent`)
                await herdr.agentFocus(cur.name)
                break
            }
            case "send":
                if (!b.text) throw new ValidationError("text is required")
                if (b.text.length > 20000 || b.quote.length > 5000)
                    throw new ValidationError("text too long")
                result.delivery = await deliver(
                    id,
                    sendToAgentPrompt({
                        task,
                        quote: b.quote || null,
                        comment: b.text,
                    }),
                    { reason: "send" }
                )
                break
            case "relaunch-codex":
                result = await serial(id, async () => {
                    // re-read under the queue: a closed task gets no worker
                    const cur0 = (await store.getTask(id)).task
                    if (CLOSED_STATUSES.includes(cur0.status))
                        throw conflict(
                            "task_closed",
                            `T-${id} is ${cur0.status}; no agent is relaunched`
                        )
                    await store.updateTask(
                        id,
                        { worker_kind: "codex", worker_model: null },
                        { actor, reason: "relaunch on codex" }
                    )
                    await clearNowIf(id, UNAVAILABLE_REASON, { error: null })
                    const cur = await sessions.current(id)
                    if (cur) await endSession(cur, "gone")
                    const r = await doRevive(id, {
                        fresh: true,
                        kind: "codex",
                        action: b.text || undefined,
                        actor,
                    })
                    return { session: r.session }
                })
                break
            case "relaunch":
                // Leo's Relaunch: the task's agent is gone (stopped, closed
                // or crashed) in a state Start does not cover. Resumes its
                // last session (or adopts it when it still runs), else a
                // fresh one with the task's context. The task keeps its
                // status; a kind other than the last one starts fresh.
                result = await serial(id, async () => {
                    const cur0 = (await store.getTask(id)).task
                    if (CLOSED_STATUSES.includes(cur0.status))
                        throw conflict(
                            "task_closed",
                            `T-${id} is ${cur0.status}; no agent is relaunched`
                        )
                    if (await sessions.current(id))
                        throw conflict(
                            "agent_running",
                            `T-${id} already has a live agent`
                        )
                    const kind = await kindFor(cur0, b.kind)
                    const model = await modelFor(cur0, kind, b.model)
                    if (
                        kind !== cur0.worker_kind ||
                        model !== (cur0.worker_model ?? null)
                    )
                        await store.updateTask(
                            id,
                            { worker_kind: kind, worker_model: model },
                            {
                                actor,
                                reason: `relaunch on ${kind}${model ? ` (${model})` : ""}`,
                            }
                        )
                    const r = await doRevive(id, { kind, model, actor })
                    return {
                        session: r.session,
                        resumed: Boolean(r.resumed),
                        adopted: Boolean(r.adopted),
                        delivery:
                            !r.status || r.status === "ok"
                                ? { status: "sent" }
                                : {
                                      status: "uncertain",
                                      error: "the agent did not start working on its prompt",
                                  },
                    }
                })
                break
            case "stop":
                result = await serial(id, async () => {
                    const cur = await sessions.current(id)
                    if (cur) await endSession(cur, "gone")
                    return { stopped: Boolean(cur) }
                })
                break
            case "retry": {
                const row = await outboxRow(id, b.id, "failed")
                if (typeof outbox.requeue === "function") {
                    await outbox.requeue(row.id)
                    const res = await serial(id, () => flushTask(id))
                    result.delivery =
                        res.outbox_id === row.id
                            ? res
                            : { status: "queued", outbox_id: row.id }
                } else {
                    result.delivery = await deliver(id, row.text, {
                        reason: row.reason,
                    })
                }
                // only a retry that went out (or is queued) clears the flag,
                // and only when no other failed prompt is left
                const st = result.delivery && result.delivery.status
                const failedLeft = (await outbox.failed(id)).length > 0
                if (["sent", "queued"].includes(st) && !failedLeft)
                    await clearNowIf(id, PROMPT_FAILED_REASON)
                break
            }
            case "cancel": {
                const row = await outboxRow(id, b.id, "pending")
                result.cancelled = Boolean(await outbox.cancel(row.id))
                break
            }
        }
        await logEvent(id, "agent_action", { action: name }, actor)
        return { ok: true, ...result }
    }

    /**
     * Cancel the task's queued (not yet sent) prompts whose dedupe key
     * matches `match` (e.g. feedback for a PR that merged meanwhile).
     * @returns {Promise<number[]>} cancelled outbox ids
     */
    async function dropQueued(taskId, match, data = {}) {
        const id = toId(taskId)
        return serial(id, async () => {
            const rows = (await outbox.pending(id)).filter((r) =>
                match(r.dedupe_key || "")
            )
            const ids = []
            for (const r of rows) if (await outbox.cancel(r.id)) ids.push(r.id)
            if (ids.length)
                await logEvent(id, "agent_prompts_dropped", {
                    ...data,
                    outbox_ids: ids,
                })
            return ids
        })
    }

    /**
     * Is the task's agent at work or about to be (the idle re-check)? Not
     * on the task chain (the PR watcher has its own queue; waiting on both
     * could deadlock), so it looks at everything that leads to work: a
     * prompt queued or being sent, one sent within the settle window, any
     * operation on the task chain (a start, revive or relaunch has no
     * session and no queued prompt until its agent started), and herdr's
     * live state (not idle / done: busy; herdr unreachable: busy). No live
     * agent of the task: not busy.
     */
    async function agentBusy(taskId) {
        const id = toId(taskId)
        if (chains.has(id)) return true
        const gen = opGen.get(id) || 0
        const busy = await busyNow(id)
        // an operation that began while herdr answered: busy after all
        return busy || chains.has(id) || (opGen.get(id) || 0) !== gen
    }

    /**
     * Run fn on the task chain: no start, revive or prompt of the task
     * begins until fn is done (auto-merge merges here, so nothing new
     * starts mid-merge). It does not wait for the agent to go idle: a busy
     * agent may be working on other PRs of the task for hours. The PR
     * watcher's own queue may be held around this (lock order: watcher,
     * then this chain; nothing on this chain waits on the watcher).
     */
    function runOnChain(taskId, fn) {
        return serial(toId(taskId), fn)
    }

    /** agentBusy without the chain check (on the chain itself). */
    async function busyNow(id) {
        if (((await outbox.pending(id)) || []).length) return true
        if (
            typeof outbox.sendingFor === "function" &&
            ((await outbox.sendingFor(id)) || []).length
        )
            return true
        const since = inflight.get(id)
        if (since !== undefined && clock.now().getTime() - since < settleMs)
            return true
        const cur = await sessions.current(id)
        if (!cur) return false
        const info = await sessionAgent(cur)
        if (info === undefined) return true
        if (info === null || !sameAgent(cur, info)) return false
        return !["idle", "done"].includes(info.status || "unknown")
    }

    async function agentState(taskId) {
        const id = toId(taskId)
        const cur = await sessions.current(id)
        let s = cur
        if (!s) {
            const hist = (await sessions.history(id)) || []
            s = [...hist].sort((a, b) => b.id - a.id)[0] || null
        }
        if (!s) return null
        const pending = await outbox.pending(id)
        return {
            state: cur ? cur.state : "gone",
            kind: s.kind,
            name: s.name,
            session_id: s.session_id ?? null,
            pane_id: s.pane_id ?? null,
            workspace_id: s.workspace_id ?? null,
            started_at: s.started_at ?? null,
            last_seen_at: s.last_seen_at ?? null,
            limited: Boolean(cur && limited.has(cur.id)),
            outbox: pending.length,
        }
    }

    async function queued(taskId) {
        return outbox.pending(toId(taskId))
    }

    /**
     * Prompts Leo can act on, oldest first: pending ones (Cancel) and failed
     * ones (Retry). Failed prompts are never resent automatically, so they
     * must stay visible until retried or cancelled.
     */
    async function outboxView(taskId) {
        const id = toId(taskId)
        const pending = await outbox.pending(id)
        // all failed rows, not a page of history: older failures must not
        // drop out of view behind newer sent prompts
        const failed = await outbox.failed(id)
        return [...pending, ...failed].sort((a, b) => a.id - b.id)
    }

    async function states() {
        const out = {}
        for (const s of await sessions.live()) out[s.task_id] = s.state
        return out
    }

    return {
        recover,
        start,
        stop,
        idle,
        resync,
        startTask,
        deliver,
        revive,
        action,
        autoCloseOnDone,
        agentState,
        agentBusy,
        runOnChain,
        queued,
        outboxView,
        setFeedbackDelivery,
        dropQueued,
        states,
    }
}
