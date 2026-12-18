/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

// Worker → center tools (docs/04 "Worker → center: MCP tools",
// docs/implementation/phase2-contracts.md D). Pure handlers shared by the
// MCP server (/mcp) and the REST mirror (POST /api/agent/:tool).
//
// Each handler is (args, ctx) -> plain JSON result and throws AppError.
// ctx = { callerTaskId?, agent?, actor? }: callerTaskId is the X-CC-Task
// header (a write for another task is a 403 wrong_task), callerReviewId
// the X-CC-Review header of a PR review agent (cc_review_report), agent the
// X-CC-Agent header. The actor is "agent:<name>" from the header, else the
// task's live session name, else "agent:unknown".
//
// Scope: an agent works on its own task and may also read and change the
// other tasks of its family (same root of the parent chain: its parent,
// siblings, spin-offs): cc_get_task, cc_update_task, cc_update_artifact,
// cc_log_decision, cc_add_link (not folders / branches), cc_remove_link,
// cc_remove_pr, cc_send_message. cc_report, cc_feedback, cc_schedule and
// cc_attach_file stay on its own task.

import { z } from "zod"
import { REVIEW_VERDICTS } from "../contracts/reviews.js"
import { ActorSchema, LINK_TYPES, taskKey } from "../contracts/schemas.js"
import { newLinkId } from "../agent/jobs/util.js"
import {
    currentDeliverable,
    FOLLOW_UP_STATUSES,
    latestDeliverable,
} from "../contracts/lifecycle.js"
import {
    isParentLink,
    PARENT_ROLE,
    parentIdOf,
    parentLabel,
    SPIN_OFF_ROLE,
    spinOffLabel,
    taskIdOfUrl,
    taskUrl,
} from "../contracts/family.js"
import {
    parseChangeRecord,
    requiresChangeRecord,
    SOC2_SECTION,
} from "../phase3/soc2.js"
import {
    AppError,
    NotFoundError,
    StaleRevisionError,
    ValidationError,
} from "../util/errors.js"
import { systemClock } from "../util/clock.js"
import { agentMessagePrompt } from "../workers/prompts.js"
import { agentMayDismiss } from "../contracts/feedback.js"
import { nullLogger } from "../util/logger.js"

const TaskIdSchema = z
    .union([z.number().int().positive(), z.string().min(1).max(20)])
    .describe('Task id: 123 or "T-123"')
const text = (max) => z.string().trim().min(1).max(max)
const COMMENT_KINDS = ["review_comment", "review", "issue_comment"]
const REPORT_STATUSES = ["ready_for_pr", "review", "blocked", "progress"]
const FEEDBACK_STATUSES = ["fixed", "answered", "declined", "no_action"]
const SCHEDULE_ACTIONS = ["surface", "prompt_agent", "center_job"]
const BRANCH_RE = /^(?!-)[A-Za-z0-9._/-]{1,200}$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/
const SHA_RE = /^[0-9a-f]{7,40}$/i
const ISO_RE =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/
const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const CLOSED = ["done", "cancelled"]
// at most this much of a message goes into the receiving agent's prompt
const MAX_MESSAGE = 8000

/** zod input schemas, one per tool (also used for the MCP tool listing). */
export const TOOL_SCHEMAS = {
    cc_get_task: z.object({ task_id: TaskIdSchema }),
    cc_update_artifact: z.object({
        task_id: TaskIdSchema,
        section: text(80).describe('Section name without "## ", e.g. Progress'),
        op: z.enum(["replace", "append"]),
        content: z.string().max(200000),
        base_revision: z
            .string()
            .min(1)
            .max(128)
            .optional()
            .describe(
                "Artifact revision from cc_get_task or the last write; required for replace"
            ),
    }),
    cc_log_decision: z.object({
        task_id: TaskIdSchema,
        decision: text(2000),
        rationale: text(4000),
    }),
    cc_add_link: z.object({
        task_id: TaskIdSchema,
        // files are attached with cc_attach_file (copied into the task)
        type: z.enum(LINK_TYPES.filter((t) => t !== "file")),
        url: text(2000).describe(
            "URL; the branch name for type=branch; the folder path for type=folder"
        ),
        label: z.string().trim().max(200).optional(),
        role: z.enum(["main", "ref", "work"]).optional(),
        repo: z
            .string()
            .regex(REPO_RE)
            .optional()
            .describe("Repo name (required for type=branch)"),
        branch: z
            .string()
            .regex(BRANCH_RE)
            .optional()
            .describe(
                "type=folder role=work: the branch checked out there (default: the branch registered for the repo, else the task branch)"
            ),
    }),
    cc_report: z.object({
        task_id: TaskIdSchema,
        status: z.enum(REPORT_STATUSES),
        summary: text(20000),
        work_repos: z.array(z.string().regex(REPO_RE)).max(50).optional(),
        no_change_repos: z
            .array(z.string().regex(REPO_RE))
            .max(50)
            .optional()
            .describe(
                "review / ready_for_pr: repos (deliverables) that need no change: nothing to commit or PR there"
            ),
        checks: z
            .union([z.string().max(4000), z.array(z.string().max(1000))])
            .optional(),
        next_steps: z.string().max(4000).optional(),
    }),
    cc_feedback: z.object({
        task_id: TaskIdSchema,
        item_id: text(200),
        status: z.enum(FEEDBACK_STATUSES),
        commit: z.string().regex(SHA_RE).optional(),
        reply_url: z.string().max(2000).optional(),
        note: z.string().max(4000).optional(),
    }),
    cc_schedule: z.object({
        task_id: TaskIdSchema,
        at: text(200).describe(
            'ISO time or a phrase ("in 30m", "tomorrow 9am")'
        ),
        action: z.enum(SCHEDULE_ACTIONS),
        prompt: z.string().trim().max(4000).optional(),
    }),
    cc_create_task: z.object({
        title: text(300),
        details: z.string().max(20000).optional(),
        parent_id: TaskIdSchema.optional(),
    }),
    cc_reparent_task: z.object({
        task_id: TaskIdSchema,
        parent_id: TaskIdSchema,
    }),
    cc_attach_file: z.object({
        task_id: TaskIdSchema,
        path: text(4000).describe(
            "Absolute path of a file in your task folders (or a temp folder)"
        ),
        label: z.string().trim().min(1).max(200).optional(),
    }),
    cc_update_task: z.object({
        task_id: TaskIdSchema,
        title: text(300).describe("New task title"),
    }),
    cc_remove_link: z
        .object({
            task_id: TaskIdSchema,
            link_id: z.string().trim().min(1).max(100).optional(),
            url: z.string().trim().min(1).max(2000).optional(),
        })
        .refine((v) => Boolean(v.link_id || v.url), {
            message: "link_id or url is required",
        }),
    cc_remove_pr: z.object({
        task_id: TaskIdSchema,
        url: text(2000).describe("GitHub PR URL registered on the task"),
        reason: z.string().trim().max(1000).optional(),
    }),
    cc_send_message: z.object({
        task_id: TaskIdSchema.describe("The task whose agent gets the message"),
        message: text(MAX_MESSAGE),
    }),
    cc_review_report: z.object({
        review_id: z
            .union([z.number().int().positive(), z.string().regex(/^\d{1,9}$/)])
            .describe("The review id from your prompt"),
        verdict: z.enum(REVIEW_VERDICTS),
        issues: z
            .number()
            .int()
            .min(0)
            .max(1000)
            .optional()
            .describe("Actionable issues in the submitted review"),
        summary: z.string().trim().max(4000).optional(),
    }),
}

export const TOOL_NAMES = Object.keys(TOOL_SCHEMAS)

export const TOOL_DESCRIPTIONS = {
    cc_get_task:
        "Task brief: task (repos, branch, slug, status), artifact + revision, open comments, links, deliverables, open PR feedback items, Asana URL, attached files (with their local path). Your task or any task of its family (parent, siblings, spin-offs).",
    cc_update_task:
        "Rename a task (yours or one of its family) when its goal changed. The goal itself (Summary, Acceptance, Plan) is in the artifact: change it with cc_update_artifact.",
    cc_update_artifact:
        "Replace or append one artifact section, on your task or one of its family (e.g. Summary / Acceptance when the goal got broader or narrower, or the parent's Progress). replace requires base_revision (stale_revision returns the current revision and content); append may omit it.",
    cc_log_decision:
        'Append "date · author · decision · rationale" to the Decisions section (your task or one of its family).',
    cc_add_link:
        "Register a folder (role ref|work; work adds a deliverable), branch (with repo; checked for uniqueness before you create it), PR (claimed against the task), or doc link. Folders and branches: your own task only; PRs and other links: any task of its family.",
    cc_remove_link:
        "Remove a link (by link_id from cc_get_task, or url) from your task or one of its family (branch and folder links: your own task only). Not for PRs (cc_remove_pr), parent / spin-off links (cc_reparent_task), attachments, work folders or a deliverable's branch.",
    cc_remove_pr:
        "Take a PR off a task (yours or one of its family) that it does not belong to: its deliverable goes back to waiting for a PR (or goes, if it was a follow-up), its open feedback items are dropped. A merged PR stays. Register it on the right task with cc_add_link(type=pr).",
    cc_send_message:
        "Send a message to the agent of another task of your family (e.g. tell the parent about an important change, or a sibling what to do now that the logic changed). It is delivered to that agent (relaunched if it was closed) and shown on that task; a task with no agent yet keeps it as an open comment for when one starts. The receiver can answer with cc_send_message.",
    cc_report:
        "Report status: ready_for_pr (requires work_repos), review (non-code result), blocked, or progress. The summary is appended to Progress. With review or ready_for_pr, no_change_repos marks deliverables that need no change (so the task can close without a PR there).",
    cc_feedback:
        "Resolve one PR feedback item: fixed (commit), answered or declined (reply_url for comment/review items). ci_failure: fixed (commit) or declined (reply_url). no_action (note, nothing on GitHub): only for an item from a bot (e.g. a review with no open findings) or your own comment (posted from Leo's account), never for a person's review or a check.",
    cc_schedule:
        "Ask to be woken later: surface (back to Leo's Now), prompt_agent (prompt sent to you), center_job (the center agent answers prompt on the task).",
    cc_create_task:
        "Create a spin-off task in Leo's inbox. parent_id: your task (the default) or another task of its family (e.g. your parent, when the work belongs there).",
    cc_reparent_task:
        "Move a task under another parent: both must be in your task's family (its parent chain and their spin-offs). The old parent's spin-off link goes, the new parent gets one. Repeating it with the current parent repairs a missing spin-off link.",
    cc_review_report:
        "PR review agents only: report the outcome of the review you were started for. verdict approved | changes_requested (the GitHub review is submitted), unchanged (re-review: nothing since our change request changes it, it stands, no new review) or skipped (no review could be done; say why in summary). issues: actionable issues in the review. Your session is closed after this.",
    cc_attach_file:
        "Attach a file (screenshot, video, report .md, PDF, log) to the task: it is copied next to the artifact, listed in its Attachments section (images and videos shown inline) and in the task's Files tab. Only files under the tree folder or a temp folder. Max 250 MB.",
}

function validate(schema, value) {
    const res = schema.safeParse(value ?? {})
    if (!res.success)
        throw new ValidationError("invalid arguments", {
            issues: res.error.issues,
        })
    return res.data
}

/** 123 | "123" | "T-123" -> 123. */
export function toTaskId(raw) {
    const m = /^(?:T-)?(\d{1,9})$/i.exec(String(raw ?? "").trim())
    const id = m ? Number(m[1]) : 0
    if (!id) throw new ValidationError("invalid task id", { task_id: raw })
    return id
}

/** One line, whitespace collapsed (for bullet lines). */
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim()

/** Multi-line text indented under a list item. */
const indent = (s) => String(s).trim().split("\n").join("\n  ")

/** Request headers -> tool ctx ({ callerTaskId, agent }). */
export function contextFromHeaders(headers = {}) {
    const get = (name) => {
        const v = headers[name]
        const s = Array.isArray(v) ? v[0] : v
        return typeof s === "string" && s.trim() ? s.trim() : null
    }
    return {
        callerTaskId: get("x-cc-task"),
        callerReviewId: get("x-cc-review"),
        agent: get("x-cc-agent"),
    }
}

/** "t123-x" | "agent:t123-x" -> "agent:t123-x"; invalid -> null. */
export function agentActor(name) {
    if (typeof name !== "string") return null
    const bare = name
        .trim()
        .toLowerCase()
        .replace(/^agent:/, "")
    return AGENT_RE.test(bare) ? `agent:${bare}` : null
}

/**
 * @param {object} deps
 * @param {object} deps.store          contracts store
 * @param {object} deps.scheduler      add()
 * @param {object} deps.dateParser     parseWhen()
 * @param {object} [deps.identity]     checkBranch()
 * @param {object} [deps.prWatcher]    claim(), roundResolved()
 * @param {object} [deps.workerService] agentState()
 * @param {object} [deps.notifier]     notify()
 * @param {object} [deps.bus]          emit(); feedback.updated after cc_feedback
 * @param {object} [deps.taskFiles]  task attachments (cc_attach_file)
 * @param {object} [deps.reviewService] PR reviews (cc_review_report)
 * @param {object} [deps.clock]
 * @param {object} [deps.log]
 */
export function createAgentTools({
    store,
    scheduler,
    dateParser,
    identity = null,
    prWatcher = null,
    workerService = null,
    notifier = null,
    bus = null,
    taskFiles = null,
    reviewService = null,
    clock = systemClock,
    log = nullLogger,
}) {
    const nowIso = () => clock.now().toISOString()
    const today = () => nowIso().slice(0, 10)
    const locked = (id, fn) =>
        typeof store.withTaskLock === "function"
            ? store.withTaskLock(id, fn)
            : fn()

    function checkCaller(taskId, ctx) {
        const raw = ctx && ctx.callerTaskId
        if (raw === undefined || raw === null || raw === "") return
        const m = /^(?:T-)?(\d{1,9})$/i.exec(String(raw).trim())
        if (!m || Number(m[1]) !== taskId)
            throw new AppError(
                "wrong_task",
                `this session works on ${m ? taskKey(Number(m[1])) : raw}, not ${taskKey(taskId)}`,
                {
                    status: 403,
                    details: { caller: String(raw), task_id: taskId },
                }
            )
    }

    /** The caller's task id (X-CC-Task), or null for the owner. */
    function callerOf(ctx) {
        const raw = ctx && ctx.callerTaskId
        if (raw === undefined || raw === null || raw === "") return null
        return toTaskId(raw)
    }

    /** Parent chain of a task, nearest first (stops at a loop or a gap). */
    async function ancestorsOf(id) {
        const out = []
        const seen = new Set([id])
        let cur = id
        for (;;) {
            let task
            try {
                task = (await store.getTask(cur)).task
            } catch (err) {
                if (err instanceof NotFoundError && cur !== id) break
                throw err
            }
            const p = parentIdOf(task)
            if (!p || seen.has(p)) break
            seen.add(p)
            out.push(p)
            cur = p
        }
        return out
    }

    const rootOf = async (id) => (await ancestorsOf(id)).pop() || id

    // Family changes (reparent, a spin-off's links) run one at a time: the
    // family and cycle checks read several tasks, which per-task locks
    // can't hold (concurrent 2->3, 3->4, 4->2 would each pass alone).
    let familyTail = Promise.resolve()
    function familyLock(fn) {
        const run = familyTail.then(fn)
        familyTail = run.catch(() => {})
        return run
    }

    /**
     * An agent may touch another task of its own task's family: one with
     * the same root (top of the parent chain). The owner (no caller) may
     * touch any.
     */
    async function checkFamily(taskId, ctx) {
        let caller
        try {
            caller = callerOf(ctx)
        } catch {
            // a malformed X-CC-Task names no task: never the owner
            checkCaller(taskId, ctx)
        }
        if (caller === null || caller === taskId) return
        const missing = (err) =>
            err instanceof NotFoundError || (err && err.status === 404)
        // an unknown caller task has no family: always a mismatch
        const callerRoot = await rootOf(caller).catch((err) => {
            if (missing(err)) return null
            throw err
        })
        const root =
            callerRoot === null
                ? null
                : await rootOf(taskId).catch((err) => {
                      if (missing(err)) return undefined
                      throw err
                  })
        if (callerRoot !== null && root === callerRoot) return
        throw new AppError(
            "wrong_task",
            `${taskKey(taskId)} is not in ${taskKey(caller)}'s task family`,
            { status: 403, details: { caller, task_id: taskId } }
        )
    }

    /** Add (or relabel) the parent's link to one spin-off. */
    async function linkSpinOff(parentId, child, actor) {
        await locked(parentId, async () => {
            const { task } = await store.getTask(parentId)
            const link = makeLink(
                {
                    type: "doc",
                    url: taskUrl(child.id),
                    label: spinOffLabel(child),
                    role: SPIN_OFF_ROLE,
                },
                actor
            )
            const cur = (task.links || []).find(
                (l) => l.type === "doc" && l.url === link.url
            )
            if (cur && cur.label === link.label && cur.role === link.role)
                return
            await store.updateTask(
                parentId,
                { links: withLink(task, link).links },
                { actor, reason: `spin-off ${taskKey(child.id)}` }
            )
        })
    }

    async function resolveActor(taskId, ctx = {}) {
        if (
            typeof ctx.actor === "string" &&
            ctx.actor.startsWith("agent:") &&
            ActorSchema.safeParse(ctx.actor).success
        )
            return ctx.actor
        const fromHeader = agentActor(ctx.agent)
        if (fromHeader) return fromHeader
        if (taskId && workerService && workerService.agentState) {
            try {
                const st = await workerService.agentState(taskId)
                const fromSession = agentActor(st && st.name)
                if (fromSession) return fromSession
            } catch (err) {
                log.debug({ err: err.message }, "agentState failed")
            }
        }
        return "agent:unknown"
    }

    /**
     * Validate, check the caller, load the task, resolve the actor.
     * family: any task of the caller's family (else only its own task); the
     * actor is the calling agent, looked up on its own task.
     */
    async function begin(name, args, ctx, { family = false } = {}) {
        const a = validate(TOOL_SCHEMAS[name], args)
        const taskId = toTaskId(a.task_id)
        if (family) await checkFamily(taskId, ctx)
        else checkCaller(taskId, ctx)
        const cur = await store.getTask(taskId)
        const actor = await resolveActor(callerOf(ctx) ?? taskId, ctx)
        return { a, taskId, task: cur.task, actor }
    }

    async function notify(title, task, body) {
        if (!notifier) return
        try {
            await notifier.notify({
                title,
                body: body || `${taskKey(task.id)} ${task.title}`,
                sound: "request",
                url: `/t/${task.id}`,
            })
        } catch (err) {
            log.warn({ err: err.message }, "notify failed")
        }
    }

    async function appendSection(taskId, section, content, actor) {
        return store.updateArtifactSection(
            taskId,
            { section, op: "append", content },
            actor
        )
    }

    // Partial flags: updateTask merges plain objects, so concurrent flag
    // changes (enriching, error) are kept.
    function nowFlags(reason) {
        return { now: true, now_reason: reason }
    }

    function mainRepoOf(task) {
        const repos = task.repos || []
        return (repos.find((r) => r.role === "main") || repos[0] || null)?.name
    }

    function makeLink({ type, url, label, role }, actor) {
        return {
            id: newLinkId(),
            type,
            url,
            label: label || null,
            role: role || null,
            added_by: actor,
            at: nowIso(),
        }
    }

    /** Add a link (or update label/role of the same type+url) in a patch. */
    function withLink(task, link) {
        const links = [...(task.links || [])]
        const i = links.findIndex(
            (l) => l.type === link.type && l.url === link.url
        )
        if (i === -1) {
            links.push(link)
            return { links, link }
        }
        const merged = {
            ...links[i],
            label: link.label ?? links[i].label,
            role: link.role ?? links[i].role,
        }
        links[i] = merged
        return { links, link: merged }
    }

    // ---- tools ----------------------------------------------------------

    async function cc_get_task(args, ctx = {}) {
        const { taskId, task } = await begin("cc_get_task", args, ctx, {
            family: true,
        })
        const [artifact, comments, feedback] = await Promise.all([
            store.getArtifact(taskId),
            store.listComments(taskId),
            store.listFeedback(taskId),
        ])
        return {
            task,
            revision: artifact.revision,
            artifact: artifact.content,
            open_comments: (comments || []).filter(
                (c) => c.status === "open" || c.status === "working"
            ),
            links: task.links || [],
            deliverables: task.deliverables || [],
            feedback_open: (feedback || []).filter((f) => f.status === "open"),
            asana_url: (task.asana && task.asana.url) || null,
            files: taskFiles ? await taskFiles.list(taskId, task) : [],
        }
    }

    async function cc_attach_file(args, ctx = {}) {
        const { a, taskId, actor } = await begin("cc_attach_file", args, ctx)
        if (!taskFiles)
            throw new AppError(
                "unavailable",
                "file attachments are not set up",
                {
                    status: 503,
                }
            )
        const file = await taskFiles.addFromPath(taskId, a.path, {
            actor,
            label: a.label,
        })
        return { ok: true, file }
    }

    async function cc_update_artifact(args, ctx = {}) {
        const { a, taskId, actor } = await begin(
            "cc_update_artifact",
            args,
            ctx,
            { family: true }
        )
        if (a.op === "replace" && !a.base_revision)
            throw new ValidationError(
                "base_revision is required for replace (get it from cc_get_task)"
            )
        if (/^#/.test(a.section))
            throw new ValidationError('section name without "#"')
        try {
            const res = await store.updateArtifactSection(
                taskId,
                {
                    section: a.section,
                    op: a.op,
                    content: a.content,
                    baseRevision: a.base_revision,
                },
                actor
            )
            return { revision: res.revision }
        } catch (err) {
            if (!(err instanceof StaleRevisionError)) throw err
            const cur = err.current || {}
            throw new AppError(
                "stale_revision",
                "the artifact changed since base_revision; re-apply your edit to the current content",
                {
                    status: 409,
                    details: {
                        revision: cur.revision ?? null,
                        content: cur.content ?? null,
                    },
                }
            )
        }
    }

    async function cc_log_decision(args, ctx = {}) {
        const { a, taskId, actor } = await begin("cc_log_decision", args, ctx, {
            family: true,
        })
        const line = `- ${today()} · ${actor} · ${oneLine(a.decision)} · ${oneLine(a.rationale)}`
        const res = await appendSection(taskId, "Decisions", line, actor)
        return { revision: res.revision, line }
    }

    const conflictPrefix = "Branch conflict: "

    /**
     * Check a branch for repo: the head of a PR this task has claimed is
     * accepted as is (it exists on the remote by definition); anything else
     * goes through identity.checkBranch. -> { ok:true } | { ok:false,
     * conflict, suggestion }.
     */
    async function acceptBranch(taskId, repo, branch) {
        if (
            prWatcher &&
            typeof prWatcher.ownsBranch === "function" &&
            prWatcher.ownsBranch(taskId, repo, branch)
        )
            return { ok: true }
        if (!identity) throw unavailable("branch checks")
        const check = await identity.checkBranch(repo, branch, taskId)
        if (check && check.ok) return { ok: true }
        return {
            ok: false,
            conflict: (check && check.reason) || "branch rejected",
            suggestion: (check && check.suggestion) || null,
        }
    }

    /** Raise Now for a rejected branch. */
    function flagConflict(taskId, repo, branch, conflict, actor) {
        return store.updateTask(
            taskId,
            { flags: nowFlags(`${conflictPrefix}${branch} in ${repo}`) },
            { actor, reason: `branch conflict: ${conflict}` }
        )
    }

    /**
     * Flags patch clearing a "Branch conflict: … in <repo>" Now flag once a
     * branch for that repo is accepted; null when the flag is something else.
     */
    function clearConflict(task, repo) {
        const reason = (task.flags && task.flags.now_reason) || ""
        return reason.startsWith(conflictPrefix) &&
            reason.endsWith(` in ${repo}`)
            ? { now: false, now_reason: null }
            : null
    }

    async function addBranch(a, taskId, actor) {
        if (!a.repo)
            throw new ValidationError("repo is required for type=branch")
        if (!BRANCH_RE.test(a.url))
            throw new ValidationError("invalid branch name", { branch: a.url })
        const check = await acceptBranch(taskId, a.repo, a.url)
        if (!check.ok) {
            await flagConflict(taskId, a.repo, a.url, check.conflict, actor)
            return check
        }
        return locked(taskId, async () => {
            const { task } = await store.getTask(taskId)
            const patch = {}
            const cleared = clearConflict(task, a.repo)
            if (cleared) patch.flags = cleared
            if (a.repo === mainRepoOf(task)) patch.branch = a.url
            const deliverables = task.deliverables || []
            // the repo's pending deliverable moves to the branch; one with a
            // PR keeps its branch (the PR's head)
            // a deliverable already on that branch (an older PR worked on
            // again) is the one: no other deliverable moves
            const onIt = deliverables.some(
                (d) => d.repo === a.repo && d.branch === a.url
            )
            const cur = onIt ? null : currentDeliverable(deliverables, a.repo)
            if (cur && !cur.pr)
                patch.deliverables = deliverables.map((d) =>
                    d === cur ? { ...d, branch: a.url } : d
                )
            // the repo's PRs (open or merged), and a new branch: follow-up
            // work, a pending deliverable of its own (its PR is found on
            // that branch)
            else if (
                !onIt &&
                followUpOk(task) &&
                isNewBranch(deliverables, a.repo, a.url)
            )
                patch.deliverables = [
                    ...deliverables,
                    pendingDeliverable(a.repo, a.url),
                ]
            // The label is the repo: work folders look up a repo's branch
            // by it (repoBranch).
            const { links, link } = withLink(
                task,
                makeLink({ ...a, label: a.repo }, actor)
            )
            patch.links = links
            await store.updateTask(taskId, patch, {
                actor,
                reason: `branch ${a.url} in ${a.repo}`,
            })
            return { ok: true, link, branch: a.url, repo: a.repo }
        })
    }

    /** Folder basename. */
    const baseName = (p) => String(p).replace(/\/+$/, "").split("/").pop() || ""

    /**
     * "<repo>--<branch>--<slug>" folder name parts, or null. The branch part
     * is NOT the branch (folder names replace "/" with "-"); it is only
     * used to tell a task note's branch from identity's name fallback.
     */
    function parseFolder(p) {
        const m = /^([A-Za-z0-9._-]+?)--(.+)--([a-z0-9]+)$/.exec(baseName(p))
        return m ? { repo: m[1], nameBranch: m[2], slug: m[3] } : null
    }

    /** Branch registered for repo with cc_add_link(type=branch), or null. */
    function repoBranch(task, repo) {
        const link = (task.links || [])
            .filter((l) => l.type === "branch" && l.label === repo)
            .at(-1)
        return link ? link.url : null
    }

    /** Branch from the folder's task note (.git/agent-task.md), or null. */
    async function noteBranch(task, folder, parsed) {
        if (!identity || !identity.scanFolders || !task.slug) return null
        let entries
        try {
            entries = await identity.scanFolders(task.slug)
        } catch (err) {
            log.debug({ err: err.message }, "scanFolders failed")
            return null
        }
        const name = baseName(folder)
        const e = (entries || []).find((x) => x.folder === name)
        if (!e || !e.branch) return null
        // scanFolders falls back to the folder-name part when there is no
        // note; that is not a branch name (slashes are lost).
        const fromName = parsed && e.branch === parsed.nameBranch
        return fromName && !e.status ? null : e.branch
    }

    /**
     * Branch of a new work deliverable: explicit arg -> the repo's
     * registered branch -> task.branch -> the folder's task note. Never the
     * folder name. Any branch that is not already registered for THIS repo
     * (including one inherited from task.branch or the note) is checked for
     * this repo: unique across tasks and absent on the remote. Returns
     * { branch } or { conflict, suggestion, branch }.
     */
    /** A new work repo's (or follow-up's) deliverable, no PR yet. */
    function pendingDeliverable(repo, branch) {
        return {
            repo,
            branch,
            role: "work",
            created_at: nowIso(),
            disposition: "pending",
            pr: null,
            claimed_at: null,
            merged_at: null,
        }
    }

    /** A follow-up deliverable only where the PR watcher would follow it
     * (not done / cancelled / inbox): FOLLOW_UP_STATUSES. */
    function followUpOk(task) {
        return FOLLOW_UP_STATUSES.includes(task.status)
    }

    /**
     * The repo had a PR, and none of its deliverables is on `branch`: work
     * there is a follow-up. (A repo only ever marked no change has had no
     * PR: the task may not even be watched for one.)
     */
    function isNewBranch(deliverables, repo, branch) {
        const of = deliverables.filter((d) => d.repo === repo)
        return (
            of.some((d) => d.disposition === "pr") &&
            of.every((d) => d.branch !== branch)
        )
    }

    async function workBranch(a, task, repo, parsed, taskId) {
        const registered = repoBranch(task, repo)
        const branch =
            a.branch ||
            registered ||
            task.branch ||
            (await noteBranch(task, a.url, parsed))
        if (!branch)
            throw new ValidationError(
                "no branch known for this work folder; pass branch=<the branch checked out there>"
            )
        if (branch !== registered) {
            const check = await acceptBranch(taskId, repo, branch)
            if (!check.ok) return { branch, ...check }
        }
        return { branch }
    }

    async function addFolder(a, taskId, actor) {
        return locked(taskId, async () => {
            const { task } = await store.getTask(taskId)
            const parsed = parseFolder(a.url)
            const repo = a.repo || (parsed && parsed.repo)
            const patch = {}
            let deliverable = null
            if (a.role === "work") {
                if (!repo)
                    throw new ValidationError(
                        "repo is required for a work folder (or name it <repo>--<branch>--<slug>)"
                    )
                const deliverables = task.deliverables || []
                // the repo's deliverable in work; when every one is merged,
                // the newest stands for the repo and keeps its branch
                // when the repo has PRs, a folder on a new branch is
                // follow-up work: a pending deliverable of its own
                // the deliverable on the branch named (an older PR worked on
                // again) is the one; else the current one moves to it
                const onIt = a.branch
                    ? deliverables
                          .filter(
                              (d) => d.repo === repo && d.branch === a.branch
                          )
                          .sort(
                              (x, y) =>
                                  Number(!x.merged_at) - Number(!y.merged_at)
                          )
                          .pop()
                    : null
                // one with a PR keeps its branch (the PR's head): another
                // branch is follow-up work, not a move
                const work = onIt
                    ? null
                    : currentDeliverable(deliverables, repo)
                const cur =
                    work && work.pr && a.branch && a.branch !== work.branch
                        ? null
                        : work
                deliverable =
                    onIt ||
                    cur ||
                    (a.branch &&
                    followUpOk(task) &&
                    isNewBranch(deliverables, repo, a.branch)
                        ? null
                        : latestDeliverable(deliverables, repo))
                if (cur && a.branch && a.branch !== cur.branch) {
                    // The agent names the branch checked out there: move the
                    // deliverable to it (same checks as type=branch).
                    const check = await acceptBranch(taskId, repo, a.branch)
                    if (!check.ok) {
                        await flagConflict(
                            taskId,
                            repo,
                            a.branch,
                            check.conflict,
                            actor
                        )
                        return check
                    }
                    deliverable = { ...cur, branch: a.branch }
                    patch.deliverables = deliverables.map((d) =>
                        d === cur ? deliverable : d
                    )
                    if (repo === mainRepoOf(task)) patch.branch = a.branch
                }
                // The branch named is the deliverable's (moved just now, or
                // already by a PR claim): a conflict for the repo is over.
                if (deliverable && a.branch === deliverable.branch) {
                    const cleared = clearConflict(task, repo)
                    if (cleared) patch.flags = cleared
                }
                if (!deliverable) {
                    const wb = await workBranch(a, task, repo, parsed, taskId)
                    if (wb.conflict) {
                        await flagConflict(
                            taskId,
                            repo,
                            wb.branch,
                            wb.conflict,
                            actor
                        )
                        return {
                            ok: false,
                            conflict: wb.conflict,
                            suggestion: wb.suggestion,
                        }
                    }
                    // a follow-up in the main repo: the task's branch is the
                    // one being worked on now
                    if (
                        deliverables.some((d) => d.repo === repo) &&
                        repo === mainRepoOf(task)
                    )
                        patch.branch = wb.branch
                    deliverable = pendingDeliverable(repo, wb.branch)
                    patch.deliverables = [...deliverables, deliverable]
                    const cleared = clearConflict(task, repo)
                    if (cleared) patch.flags = cleared
                }
                const repos = task.repos || []
                const ref = repos.find((r) => r.name === repo)
                if (!ref) patch.repos = [...repos, { name: repo, role: "work" }]
                else if (ref.role === "ref")
                    patch.repos = repos.map((r) =>
                        r.name === repo ? { ...r, role: "work" } : r
                    )
            }
            const { links, link } = withLink(
                task,
                makeLink({ ...a, label: a.label || repo || null }, actor)
            )
            patch.links = links
            await store.updateTask(taskId, patch, {
                actor,
                reason: `folder ${a.url}${a.role ? ` (${a.role})` : ""}`,
            })
            return { ok: true, link, deliverable }
        })
    }

    async function cc_add_link(args, ctx = {}) {
        const { a, taskId, actor } = await begin("cc_add_link", args, ctx, {
            family: true,
        })
        // folders and branches are where this agent works: its own task
        if (a.type === "branch" || a.type === "folder") checkCaller(taskId, ctx)
        if (a.type === "branch") return addBranch(a, taskId, actor)
        if (a.type === "folder") return addFolder(a, taskId, actor)
        if (a.type === "pr") {
            if (!prWatcher) throw unavailable("PR watcher")
            const res = await prWatcher.claim(taskId, a.url, {
                manual: false,
                reported: true,
                actor,
            })
            return { ...res }
        }
        return locked(taskId, async () => {
            const { task } = await store.getTask(taskId)
            const { links, link } = withLink(task, makeLink(a, actor))
            await store.updateTask(
                taskId,
                { links },
                { actor, reason: `link ${a.type}` }
            )
            return { ok: true, link }
        })
    }

    function sameSet(a, b) {
        const x = new Set(a)
        const y = new Set(b)
        return x.size === y.size && [...x].every((v) => y.has(v))
    }

    /**
     * The agent says these deliverables need no change: pending ->
     * no_change (like Leo's "No change" button), under the task lock.
     * Unknown repos and repos that already have a PR are rejected; repos
     * already no_change are left as they are, and so are repos whose
     * deliverable Leo dropped (he took the repo off the task).
     */
    async function markNoChange(taskId, repos, actor) {
        const same = (x, y) => x.toLowerCase() === y.toLowerCase()
        const changed = await locked(taskId, async () => {
            const { task: cur } = await store.getTask(taskId)
            const dl = cur.deliverables || []
            // read under the lock: a drop (deliverable gone + its event)
            // is seen whole
            const dropped = (await store.listEvents(taskId, { limit: 1000 }))
                .filter((e) => e.type === "deliverable_dropped")
                .map((e) => String((e.data && e.data.repo) || ""))
            repos = repos.filter(
                (r) =>
                    dl.some((d) => same(d.repo, r)) ||
                    !dropped.some((x) => same(x, r))
            )
            const unknown = repos.filter(
                (r) => !dl.some((d) => same(d.repo, r))
            )
            if (unknown.length)
                throw new ValidationError(
                    `not deliverables of T-${taskId}: ${unknown.join(", ")}`,
                    { repos: unknown }
                )
            // Per repo, its current deliverable: the pending one is marked;
            // one with a PR refuses; a repo already done (newest merged
            // or no_change, with a follow-up only ever after) is left
            // alone. Earlier deliverables keep their PR.
            const targets = []
            const withPr = []
            for (const r of repos) {
                const cur = currentDeliverable(dl, r, same)
                const newest = latestDeliverable(dl, r, same)
                if (cur && cur.disposition === "pending") targets.push(cur)
                else if (cur) withPr.push(cur.repo)
                else if (newest.disposition === "pr") withPr.push(newest.repo)
            }
            if (withPr.length)
                throw new AppError(
                    "invalid_state",
                    `already has a PR: ${withPr.join(", ")}`,
                    { status: 409 }
                )
            const hit = targets.map((d) => d.repo)
            if (!hit.length) return []
            await store.updateTask(
                taskId,
                {
                    deliverables: dl.map((d) =>
                        targets.includes(d)
                            ? { ...d, disposition: "no_change" }
                            : d
                    ),
                },
                { actor, reason: `no change: ${hit.join(", ")}` }
            )
            return hit
        })
        for (const repo of changed)
            await store.appendEvent(
                taskId,
                { type: "deliverable_no_change", data: { repo } },
                actor
            )
        return changed
    }

    /**
     * For a SOC2-area task whose change record is incomplete: the missing
     * labels and a reminder, returned with a review / ready_for_pr report
     * (the task can't be done until they are filled).
     */
    async function changeRecordHint(taskId, task) {
        if (!requiresChangeRecord(task)) return {}
        const { missing } = parseChangeRecord(await store.getArtifact(taskId))
        if (!missing.length) return {}
        return {
            change_record_missing: missing,
            note: `T-${taskId} (${task.area}) can't be done without a SOC2 change record: fill ${missing.join(", ")} in "${SOC2_SECTION}" with cc_update_artifact.`,
        }
    }

    async function cc_report(args, ctx = {}) {
        const { a, taskId, task, actor } = await begin("cc_report", args, ctx)
        if (a.status === "ready_for_pr" && !(a.work_repos || []).length)
            throw new ValidationError(
                "work_repos is required for ready_for_pr (every repo with staged changes)"
            )
        const noChange = a.no_change_repos || []
        if (noChange.length) {
            if (a.status !== "review" && a.status !== "ready_for_pr")
                throw new ValidationError(
                    "no_change_repos goes with status review or ready_for_pr"
                )
            const both = noChange.filter((r) =>
                (a.work_repos || []).some(
                    (w) => w.toLowerCase() === r.toLowerCase()
                )
            )
            if (both.length)
                throw new ValidationError(
                    `a repo can't be both changed and unchanged: ${both.join(", ")}`
                )
            await markNoChange(taskId, noChange, actor)
        }
        const lines = [
            `- ${nowIso()} · ${actor} · ${a.status}: ${indent(a.summary)}`,
        ]
        if (a.work_repos && a.work_repos.length)
            lines.push(`  - Work repos: ${a.work_repos.join(", ")}`)
        if (noChange.length)
            lines.push(`  - No change needed: ${noChange.join(", ")}`)
        if (a.checks && a.checks.length) {
            const checks = Array.isArray(a.checks)
                ? a.checks.map(oneLine).join("; ")
                : indent(a.checks)
            lines.push(`  - Checks: ${checks}`)
        }
        if (a.next_steps && a.next_steps.trim())
            lines.push(`  - Next steps: ${indent(a.next_steps)}`)
        const art = await appendSection(
            taskId,
            "Progress",
            lines.join("\n"),
            actor
        )
        await store.appendEvent(
            taskId,
            {
                type: "agent_report",
                data: {
                    status: a.status,
                    summary: oneLine(a.summary).slice(0, 300),
                    ...(a.work_repos ? { work_repos: a.work_repos } : {}),
                    ...(noChange.length ? { no_change_repos: noChange } : {}),
                },
            },
            actor
        )
        const hint =
            a.status === "review" || a.status === "ready_for_pr"
                ? await changeRecordHint(taskId, task)
                : {}
        const result = {
            ok: true,
            status: task.status,
            revision: art.revision,
            ...hint,
        }

        if (a.status === "progress") return result

        if (a.status === "ready_for_pr") {
            // repos marked no_change (by Leo, or just now) need no PR
            const current = noChange.length
                ? (await store.getTask(taskId)).task
                : task
            // a repo counts unless its newest deliverable is no_change (a
            // follow-up marked no change leaves its merged PR before it)
            const all = current.deliverables || []
            const deliverables = [...new Set(all.map((d) => d.repo))].filter(
                (r) => latestDeliverable(all, r).disposition !== "no_change"
            )
            if (!sameSet(a.work_repos, deliverables)) {
                const reason = `Work repos differ: reported ${a.work_repos.join(", ")}; deliverables ${deliverables.join(", ") || "none"}`
                await store.updateTask(
                    taskId,
                    { flags: nowFlags(reason) },
                    { actor, reason: "ready_for_pr: work repos differ" }
                )
                await notify("Work repos differ", task)
                return {
                    ...result,
                    ok: false,
                    mismatch: { reported: a.work_repos, deliverables },
                }
            }
            const res = await store.updateTask(
                taskId,
                { status: "ready_for_pr", flags: nowFlags("Ready for PR") },
                { actor, reason: "agent report" }
            )
            await notify("Ready for PR", task)
            return { ...result, status: res.task.status }
        }

        if (a.status === "review") {
            const res = await store.updateTask(
                taskId,
                { status: "review", flags: nowFlags("Ready for review") },
                { actor, reason: "agent report" }
            )
            return { ...result, status: res.task.status }
        }

        // blocked
        const reason = `Agent blocked: ${oneLine(a.summary).slice(0, 120)}`
        await store.updateTask(
            taskId,
            { flags: nowFlags(reason) },
            { actor, reason: "agent blocked" }
        )
        await notify("Agent needs you", task, reason)
        return result
    }

    async function cc_feedback(args, ctx = {}) {
        const { a, taskId, task, actor } = await begin("cc_feedback", args, ctx)
        if (a.reply_url && !/^https:\/\/\S+$/.test(a.reply_url))
            throw new ValidationError("reply_url must be an https URL")
        const outcome = await locked(taskId, async () => {
            const items = await store.listFeedback(taskId)
            const item = items.find((i) => i.id === a.item_id)
            if (!item) throw new NotFoundError(`feedback item ${a.item_id}`)
            if (item.status !== "open")
                throw new AppError(
                    "item_not_open",
                    `feedback item ${a.item_id} is ${item.status}, not open`,
                    { status: 409, details: { status: item.status } }
                )
            const missing = []
            if (item.kind === "ci_failure" && a.status === "answered")
                throw new ValidationError(
                    "a ci_failure can only be fixed or declined"
                )
            if (a.status === "no_action") {
                // a bot's item or the agent's own comment: nothing to fix and
                // no one to answer; the note says why (Leo can reopen it)
                if (!agentMayDismiss(item))
                    throw new ValidationError(
                        "no_action is only for an item from a bot or your own comment; fix, answer or decline this one",
                        { author: item.author, kind: item.kind }
                    )
                if (!String(a.note || "").trim()) missing.push("note")
            }
            if (a.status === "fixed" && !a.commit) missing.push("commit")
            const needsReply =
                (a.status !== "no_action" &&
                    COMMENT_KINDS.includes(item.kind)) ||
                (item.kind === "ci_failure" && a.status === "declined")
            if (needsReply && !a.reply_url) missing.push("reply_url")
            if (missing.length)
                throw new ValidationError(
                    `${item.kind} ${a.status} requires ${missing.join(" and ")}`,
                    { missing }
                )
            const rec = { ...item }
            delete rec.at
            const saved = await store.appendFeedback(
                taskId,
                {
                    ...rec,
                    status: a.status,
                    commit: a.commit ?? null,
                    reply_url: a.reply_url ?? null,
                    note: a.note ?? null,
                    verified: false,
                },
                actor
            )
            // Determine whether this PR's part of the round is resolved.
            const round = items
                .filter((i) => i.round === item.round && i.pr === item.pr)
                .map((i) => (i.id === item.id ? saved : i))
            const resolved = round.every((i) => i.status !== "open")
            if (a.status === "declined") {
                await store.updateTask(
                    taskId,
                    { flags: nowFlags(`Agent declined feedback ${item.id}`) },
                    { actor, reason: `declined ${item.id}` }
                )
            }
            return { saved, resolved, round: item.round }
        })
        if (a.status === "declined")
            await notify(
                "Agent declined PR feedback",
                task,
                `${taskKey(taskId)} ${a.item_id}: ${oneLine(a.note || "").slice(0, 200)}`
            )
        // a comment from Leo's account set aside: the agent's own (it posts
        // from that account) or Leo's real request, which only he can tell.
        // No Now flag (that would hold him again), but he hears of it and
        // can reopen it.
        const s = outcome.saved
        if (a.status === "no_action" && s.from_pr_author && !s.from_bot)
            await notify(
                "Agent set a comment from your account to no action",
                task,
                `${taskKey(taskId)} ${a.item_id}: ${oneLine(a.note || "").slice(0, 200)}`
            )
        // Every resolution refreshes open task pages (appendFeedback only
        // persists; roundResolved runs for the last item of a round only).
        if (bus) {
            try {
                bus.emit("feedback.updated", { task_id: taskId, data: {} })
            } catch (err) {
                log.warn({ err: err.message }, "feedback.updated emit failed")
            }
        }
        if (outcome.resolved && prWatcher) await prWatcher.roundResolved(taskId)
        return {
            ok: true,
            item: outcome.saved,
            round: outcome.round,
            round_resolved: outcome.resolved,
        }
    }

    async function cc_schedule(args, ctx = {}) {
        const { a, taskId, actor } = await begin("cc_schedule", args, ctx)
        if (a.action === "prompt_agent" && !a.prompt)
            throw new ValidationError("prompt is required for prompt_agent")
        if (a.action === "center_job" && !a.prompt)
            throw new ValidationError("prompt is required for center_job")
        let fireAt = null
        if (ISO_RE.test(a.at) && !Number.isNaN(Date.parse(a.at)))
            fireAt = new Date(a.at).toISOString()
        else fireAt = await dateParser.parseWhen(a.at)
        if (!fireAt)
            throw new ValidationError("could not parse at", { at: a.at })
        let payload
        if (a.action === "surface")
            payload = {
                reason: a.prompt
                    ? `Follow-up: ${oneLine(a.prompt).slice(0, 200)}`
                    : "Agent follow-up",
            }
        else if (a.action === "prompt_agent") payload = { prompt: a.prompt }
        else
            payload = {
                job_type: "assist",
                input: {
                    intent: "ask",
                    message: `Scheduled request from ${actor}: ${a.prompt}`,
                },
            }
        payload.requested_by = actor
        const schedule = await scheduler.add({
            task_id: taskId,
            fire_at: fireAt,
            action: a.action,
            payload,
            note: `requested by ${actor}`,
        })
        return { ok: true, schedule }
    }

    async function cc_create_task(args, ctx = {}) {
        const a = validate(TOOL_SCHEMAS.cc_create_task, args)
        return familyLock(() => createSpinOff(a, ctx))
    }

    async function createSpinOff(a, ctx) {
        const caller = callerOf(ctx)
        let parentId = caller
        if (a.parent_id !== undefined) parentId = toTaskId(a.parent_id)
        if (parentId) {
            await store.getTask(parentId)
            await checkFamily(parentId, ctx)
        }
        const actor = await resolveActor(caller || parentId, ctx)
        const details = (a.details || "").trim()
        const input = {
            title: a.title,
            text: details ? `${a.title}\n\n${details}` : a.title,
            source_type: "manual",
        }
        if (parentId)
            input.links = [
                makeLink(
                    {
                        type: "doc",
                        url: taskUrl(parentId),
                        label: parentLabel(parentId, caller || parentId),
                        role: PARENT_ROLE,
                    },
                    actor
                ),
            ]
        const { task } = await store.createTask(input, actor)
        if (parentId) {
            await linkSpinOff(parentId, task, actor)
            const data = { task_id: task.id }
            if (caller && caller !== parentId) data.by = caller
            await store.appendEvent(parentId, { type: "spun_off", data }, actor)
        }
        return {
            ok: true,
            task: { id: task.id, title: task.title, status: task.status },
        }
    }

    async function cc_reparent_task(args, ctx = {}) {
        const a = validate(TOOL_SCHEMAS.cc_reparent_task, args)
        return familyLock(() => reparentTask(a, ctx))
    }

    async function reparentTask(a, ctx) {
        const taskId = toTaskId(a.task_id)
        const parentId = toTaskId(a.parent_id)
        if (taskId === parentId)
            throw new ValidationError("a task can't be its own parent")
        await store.getTask(taskId)
        await store.getTask(parentId)
        await checkFamily(taskId, ctx)
        await checkFamily(parentId, ctx)
        if ((await ancestorsOf(parentId)).includes(taskId))
            throw new AppError(
                "cycle",
                `${taskKey(parentId)} is under ${taskKey(taskId)}`,
                {
                    status: 409,
                    details: { task_id: taskId, parent_id: parentId },
                }
            )
        const actor = await resolveActor(callerOf(ctx) || taskId, ctx)
        let from = null
        let child = null
        await locked(taskId, async () => {
            const { task } = await store.getTask(taskId)
            child = task
            from = parentIdOf(task)
            if (from === parentId) return
            // the old parent link goes, and a plain link to the new parent
            // becomes the parent link (no duplicate URL)
            const links = (task.links || []).filter(
                (l) => !isParentLink(l) && taskIdOfUrl(l.url) !== parentId
            )
            links.push(
                makeLink(
                    {
                        type: "doc",
                        url: taskUrl(parentId),
                        label: parentLabel(parentId, from || parentId),
                        role: PARENT_ROLE,
                    },
                    actor
                )
            )
            const res = await store.updateTask(
                taskId,
                { links },
                { actor, reason: `moved under ${taskKey(parentId)}` }
            )
            child = res.task
        })
        // the same parent again: only make sure its spin-off link exists
        await linkSpinOff(parentId, child, actor)
        if (from === parentId)
            return {
                ok: true,
                unchanged: true,
                task_id: taskId,
                parent_id: parentId,
            }
        if (from) await unlinkSpinOff(from, taskId, actor)
        await store.appendEvent(
            taskId,
            { type: "reparented", data: { from, to: parentId } },
            actor
        )
        await store.appendEvent(
            parentId,
            { type: "spun_off", data: { task_id: taskId, moved_from: from } },
            actor
        )
        return {
            ok: true,
            task_id: taskId,
            parent_id: parentId,
            previous_parent_id: from,
        }
    }

    /** Drop the old parent's link to a spin-off that moved away. */
    async function unlinkSpinOff(parentId, childId, actor) {
        try {
            await locked(parentId, async () => {
                const { task } = await store.getTask(parentId)
                const links = (task.links || []).filter(
                    (l) =>
                        !(
                            l.role === SPIN_OFF_ROLE &&
                            taskIdOfUrl(l.url) === childId
                        )
                )
                if (links.length !== (task.links || []).length)
                    await store.updateTask(
                        parentId,
                        { links },
                        {
                            actor,
                            reason: `spin-off ${taskKey(childId)} moved away`,
                        }
                    )
            })
            await store.appendEvent(
                parentId,
                { type: "spin_off_moved", data: { task_id: childId } },
                actor
            )
        } catch (err) {
            if (!(err instanceof NotFoundError)) throw err
        }
    }

    async function cc_update_task(args, ctx = {}) {
        const { a, taskId, actor } = await begin("cc_update_task", args, ctx, {
            family: true,
        })
        const title = oneLine(a.title)
        return locked(taskId, async () => {
            const { task } = await store.getTask(taskId)
            if (task.title === title) return { ok: true, task, changed: false }
            const res = await store.updateTask(
                taskId,
                { title },
                { actor, reason: "renamed by agent" }
            )
            await store.appendEvent(
                taskId,
                { type: "renamed", data: { from: task.title, to: title } },
                actor
            )
            return { ok: true, task: res.task, changed: true }
        })
    }

    /** Why a link can't go through cc_remove_link, or null. */
    function protectedLink(l, task) {
        if (l.type === "file")
            return "an attachment: Leo removes it in the Files tab"
        if (l.type === "pr") return "a PR: use cc_remove_pr"
        if (isParentLink(l) || l.role === SPIN_OFF_ROLE)
            return "a parent / spin-off link: use cc_reparent_task"
        if (l.type === "folder" && l.role === "work")
            return "a work folder (a deliverable): report the repo in no_change_repos instead"
        if (
            l.type === "branch" &&
            (task.deliverables || []).some(
                (d) => d.branch === l.url && d.disposition !== "no_change"
            )
        )
            return "the branch of a deliverable"
        return null
    }

    async function cc_remove_link(args, ctx = {}) {
        const { a, taskId, actor } = await begin("cc_remove_link", args, ctx, {
            family: true,
        })
        return locked(taskId, async () => {
            const { task } = await store.getTask(taskId)
            const links = task.links || []
            const hit = links.filter(
                (l) =>
                    (a.link_id && l.id === a.link_id) ||
                    (a.url && l.url === a.url)
            )
            // branches and folders are where a task's agent works (a
            // branch link reserves the name): like adding, own task only
            if (hit.some((l) => l.type === "branch" || l.type === "folder"))
                checkCaller(taskId, ctx)
            if (!hit.length)
                throw new NotFoundError(
                    `link ${a.link_id || a.url} on ${taskKey(taskId)}`
                )
            const refused = hit
                .map((l) => [l, protectedLink(l, task)])
                .filter(([, why]) => why)
            if (refused.length)
                throw new AppError(
                    "protected_link",
                    `not removed: ${refused.map(([l, why]) => `${l.url} is ${why}`).join("; ")}`,
                    { status: 409 }
                )
            await store.updateTask(
                taskId,
                { links: links.filter((l) => !hit.includes(l)) },
                {
                    actor,
                    reason: `link removed: ${hit.map((l) => l.url).join(", ")}`,
                }
            )
            return { ok: true, removed: hit }
        })
    }

    async function cc_remove_pr(args, ctx = {}) {
        const { a, taskId, actor } = await begin("cc_remove_pr", args, ctx, {
            family: true,
        })
        if (!prWatcher || typeof prWatcher.unclaim !== "function")
            throw unavailable("PR watcher")
        const res = await prWatcher.unclaim(taskId, a.url, { actor })
        if (res.ok && a.reason)
            await appendSection(
                taskId,
                "Progress",
                `- ${today()} · ${actor} · PR removed from the task: ${a.url} (${oneLine(a.reason)})`,
                actor
            )
        return res
    }

    async function cc_send_message(args, ctx = {}) {
        const { a, taskId, task, actor } = await begin(
            "cc_send_message",
            args,
            ctx,
            { family: true }
        )
        const fromId = callerOf(ctx)
        if (fromId === taskId)
            throw new ValidationError(
                "that is your own task: write to its artifact instead"
            )
        if (CLOSED.includes(task.status))
            throw new AppError(
                "invalid_state",
                `${taskKey(taskId)} is ${task.status}: its agent gets no more messages`,
                { status: 409 }
            )
        const from = fromId ? (await store.getTask(fromId)).task : null
        // no caller: Leo's own tools (cc CLI), not the receiving agent
        const author = fromId ? actor : "me"
        const sender = fromId ? actor.replace(/^agent:/, "") : null
        const comment = await store.appendComment(
            taskId,
            {
                parent_id: null,
                anchor: null,
                body: from
                    ? `Message from the ${taskKey(from.id)} agent (${sender}):\n\n${a.message}`
                    : `Message from the command center:\n\n${a.message}`,
                intent: "note",
                job_id: null,
            },
            author
        )
        let delivery = { status: "no_agent" }
        if (!workerService) delivery = { status: "unavailable" }
        else if (await workerService.agentState(taskId))
            delivery = await workerService.deliver(
                taskId,
                agentMessagePrompt({ task, from, sender, message: a.message }),
                { reason: "agent_message" }
            )
        const status = (delivery && delivery.status) || "unknown"
        // a sent (or queued) message is with the agent; any other outcome
        // (no agent yet, failed, uncertain) leaves an open comment the agent
        // reads in cc_get_task
        if (status === "sent" || status === "queued")
            await store.setCommentStatus(
                taskId,
                comment.id,
                {
                    status: "resolved",
                    resolution: `sent to the agent (${status})`,
                },
                author
            )
        await store.appendEvent(
            taskId,
            {
                type: "agent_message",
                data: {
                    from_task: fromId,
                    comment_id: comment.id,
                    delivery: status,
                },
            },
            author
        )
        if (fromId)
            await store.appendEvent(
                fromId,
                {
                    type: "agent_message_sent",
                    data: {
                        to_task: taskId,
                        comment_id: comment.id,
                        delivery: status,
                    },
                },
                actor
            )
        return {
            ok: true,
            comment_id: comment.id,
            delivery: status,
            ...(status === "no_agent"
                ? {
                      note: `${taskKey(taskId)} has no agent yet: the message stays on the task as an open comment, which its agent reads when Leo starts it.`,
                  }
                : {}),
        }
    }

    async function cc_review_report(args, ctx = {}) {
        const a = validate(TOOL_SCHEMAS.cc_review_report, args)
        if (!reviewService) throw unavailable("PR reviews")
        return reviewService.report(
            { ...a, review_id: Number(a.review_id) },
            ctx
        )
    }

    // A PR review agent (X-CC-Review) works on no task: it may only report
    // its review, never read or change tasks (it is not the owner either).
    const taskOnly =
        (fn) =>
        (args, ctx = {}) => {
            if (ctx && ctx.callerReviewId)
                throw new AppError(
                    "wrong_caller",
                    "a PR review agent can only call cc_review_report",
                    { status: 403 }
                )
            return fn(args, ctx)
        }

    return {
        cc_review_report,
        cc_get_task: taskOnly(cc_get_task),
        cc_update_artifact: taskOnly(cc_update_artifact),
        cc_log_decision: taskOnly(cc_log_decision),
        cc_add_link: taskOnly(cc_add_link),
        cc_report: taskOnly(cc_report),
        cc_feedback: taskOnly(cc_feedback),
        cc_schedule: taskOnly(cc_schedule),
        cc_create_task: taskOnly(cc_create_task),
        cc_reparent_task: taskOnly(cc_reparent_task),
        cc_attach_file: taskOnly(cc_attach_file),
        cc_update_task: taskOnly(cc_update_task),
        cc_remove_link: taskOnly(cc_remove_link),
        cc_remove_pr: taskOnly(cc_remove_pr),
        cc_send_message: taskOnly(cc_send_message),
    }
}

function unavailable(what) {
    return new AppError("unavailable", `${what} not available`, {
        status: 503,
    })
}
