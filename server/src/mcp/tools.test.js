/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { jest } from "@jest/globals"
import { createBus } from "../events/bus.js"
import { openDb } from "../store/db.js"
import { getSectionBody } from "../store/artifact.js"
import { createStore } from "../store/store.js"
import { createFakeClock } from "../util/clock.js"
import {
    agentActor,
    contextFromHeaders,
    createAgentTools,
    toTaskId,
    TOOL_NAMES,
    TOOL_SCHEMAS,
} from "./tools.js"

const BRANCH = "t1-fix-upload-retry"
const SESSION = "t1-fix-upload-retry"
const PR = "https://github.com/acme/aws-lambda/pull/812"

let root
let db
let store
let clock
let deps
let tools
let id

function makeDeps(over = {}) {
    return {
        store,
        clock,
        scheduler: { add: jest.fn(async (s) => ({ id: 5, ...s })) },
        dateParser: {
            parseWhen: jest.fn(async (t) =>
                t === "in 30m" ? "2026-11-07T12:30:00.000Z" : null
            ),
        },
        identity: { checkBranch: jest.fn(async () => ({ ok: true })) },
        prWatcher: {
            claim: jest.fn(async () => ({ ok: true, deliverable: {} })),
            roundResolved: jest.fn(async () => {}),
        },
        workerService: {
            agentState: jest.fn(async () => ({ name: SESSION })),
        },
        notifier: { notify: jest.fn(async () => true) },
        bus: { emit: jest.fn() },
        log: {
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            debug: jest.fn(),
        },
        ...over,
    }
}

async function seedTask(over = {}) {
    const { task } = await store.createTask(
        {
            title: "Fix upload retry",
            area: "backend",
            status: "active",
            repos: [
                { name: "aws-lambda", role: "main" },
                { name: "infrastructure", role: "ref" },
            ],
            branch: BRANCH,
            slug: "k7q2",
            deliverables: [
                {
                    repo: "aws-lambda",
                    branch: BRANCH,
                    role: "work",
                    created_at: "2026-11-07T11:00:00.000Z",
                    disposition: "pending",
                },
            ],
            ...over,
        },
        "me"
    )
    return task.id
}

const getTask = async () => (await store.getTask(id)).task
const section = async (name) =>
    getSectionBody((await store.getArtifact(id)).content, name)

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-"))
    db = openDb(":memory:")
    clock = createFakeClock()
    store = createStore({
        tasksDir: path.join(root, "tasks"),
        db,
        bus: createBus({ clock }),
        clock,
    })
    deps = makeDeps()
    tools = createAgentTools(deps)
    id = await seedTask()
})

afterEach(async () => {
    await store.close()
    fs.rmSync(root, { recursive: true, force: true })
})

async function expectError(promise, code, status) {
    await expect(promise).rejects.toMatchObject({ code, status })
}

describe("helpers", () => {
    test("toTaskId", () => {
        expect(toTaskId(12)).toBe(12)
        expect(toTaskId("T-12")).toBe(12)
        expect(toTaskId(" t-3 ")).toBe(3)
        expect(() => toTaskId("x")).toThrow("invalid task id")
        expect(() => toTaskId(0)).toThrow("invalid task id")
        expect(() => toTaskId(undefined)).toThrow("invalid task id")
    })

    test("agentActor", () => {
        expect(agentActor("t1-x")).toBe("agent:t1-x")
        expect(agentActor("agent:T1-X")).toBe("agent:t1-x")
        expect(agentActor("bad name")).toBeNull()
        expect(agentActor(null)).toBeNull()
    })

    test("contextFromHeaders", () => {
        expect(
            contextFromHeaders({ "x-cc-task": " 7 ", "x-cc-agent": ["a1"] })
        ).toEqual({ callerTaskId: "7", callerReviewId: null, agent: "a1" })
        expect(contextFromHeaders({ "x-cc-task": "" })).toEqual({
            callerTaskId: null,
            callerReviewId: null,
            agent: null,
        })
        expect(contextFromHeaders({ "x-cc-review": "12" })).toEqual({
            callerTaskId: null,
            callerReviewId: "12",
            agent: null,
        })
        expect(contextFromHeaders()).toEqual({
            callerTaskId: null,
            callerReviewId: null,
            agent: null,
        })
    })

    test("a review agent can call no task tool", async () => {
        const t = createAgentTools({ store: {}, scheduler: {}, dateParser: {} })
        for (const name of TOOL_NAMES.filter((n) => n !== "cc_review_report")) {
            let err = null
            try {
                await t[name]({ task_id: 999 }, { callerReviewId: "12" })
            } catch (e) {
                err = e
            }
            expect(err).toMatchObject({ code: "wrong_caller", status: 403 })
        }
    })

    test("cc_review_report: validated, passed to the review service", async () => {
        const reviewService = { report: jest.fn(async () => ({ ok: true })) }
        const t = createAgentTools({
            store: {},
            scheduler: {},
            dateParser: {},
            reviewService,
        })
        const ctx = { callerReviewId: "12" }
        expect(
            await t.cc_review_report(
                { review_id: "12", verdict: "approved", issues: 0 },
                ctx
            )
        ).toEqual({ ok: true })
        expect(reviewService.report).toHaveBeenCalledWith(
            { review_id: 12, verdict: "approved", issues: 0 },
            ctx
        )
        await expect(
            t.cc_review_report({ review_id: 12, verdict: "maybe" })
        ).rejects.toMatchObject({ code: "validation" })
        const bare = createAgentTools({
            store: {},
            scheduler: {},
            dateParser: {},
        })
        await expect(
            bare.cc_review_report({ review_id: 1, verdict: "skipped" })
        ).rejects.toMatchObject({ code: "unavailable" })
    })

    test("a schema per tool", () => {
        expect(TOOL_NAMES).toHaveLength(15)
        for (const n of TOOL_NAMES) expect(TOOL_SCHEMAS[n]).toBeTruthy()
        expect(Object.keys(tools).sort()).toEqual([...TOOL_NAMES].sort())
    })
})

describe("wrong task and actor", () => {
    test("X-CC-Task must match task_id", async () => {
        await expectError(
            tools.cc_get_task({ task_id: id }, { callerTaskId: "999" }),
            "wrong_task",
            403
        )
        await expectError(
            tools.cc_get_task({ task_id: id }, { callerTaskId: "nope" }),
            "wrong_task",
            403
        )
        const ok = await tools.cc_get_task(
            { task_id: `T-${id}` },
            { callerTaskId: `T-${id}` }
        )
        expect(ok.task.id).toBe(id)
    })

    test("invalid args are validation errors; unknown task is 404", async () => {
        await expectError(tools.cc_get_task({}), "validation", 400)
        await expectError(tools.cc_get_task(), "validation", 400)
        await expectError(
            tools.cc_get_task({ task_id: "abc" }),
            "validation",
            400
        )
        await expectError(tools.cc_get_task({ task_id: 999 }), "not_found", 404)
    })

    test("actor: ctx.actor, header, live session, unknown", async () => {
        const line = async (ctx) =>
            (
                await tools.cc_log_decision(
                    { task_id: id, decision: "d", rationale: "r" },
                    ctx
                )
            ).line
        expect(await line({ actor: "agent:zed" })).toContain("· agent:zed ·")
        expect(await line({ actor: "me", agent: "hdr" })).toContain(
            "· agent:hdr ·"
        )
        expect(await line({})).toContain(`· agent:${SESSION} ·`)
        deps.workerService.agentState.mockResolvedValueOnce(null)
        expect(await line({})).toContain("· agent:unknown ·")
        deps.workerService.agentState.mockRejectedValueOnce(new Error("x"))
        expect(await line({})).toContain("· agent:unknown ·")
        const bare = createAgentTools(makeDeps({ workerService: null }))
        const r = await bare.cc_log_decision({
            task_id: id,
            decision: "d",
            rationale: "r",
        })
        expect(r.line).toContain("· agent:unknown ·")
    })
})

describe("cc_get_task", () => {
    test("returns the brief", async () => {
        const c1 = await store.appendComment(
            id,
            { body: "open one", intent: "ask" },
            "me"
        )
        const c2 = await store.appendComment(
            id,
            { body: "done one", intent: "note" },
            "me"
        )
        await store.setCommentStatus(id, c2.id, { status: "resolved" }, "me")
        await store.appendFeedback(id, {
            id: "gh-rc-1",
            pr: PR,
            round: 1,
            kind: "review_comment",
            url: `${PR}#discussion_r1`,
            actionable: true,
            status: "open",
        })
        await store.appendFeedback(id, {
            id: "gh-ic-2",
            pr: PR,
            round: 1,
            kind: "issue_comment",
            url: `${PR}#issuecomment-2`,
            actionable: false,
            status: "no_action",
        })
        const art = await store.getArtifact(id)
        const r = await tools.cc_get_task({ task_id: id })
        expect(r.task.id).toBe(id)
        expect(r.revision).toBe(art.revision)
        expect(r.artifact).toBe(art.content)
        expect(r.open_comments.map((c) => c.id)).toEqual([c1.id])
        expect(r.feedback_open.map((f) => f.id)).toEqual(["gh-rc-1"])
        expect(r.deliverables).toHaveLength(1)
        expect(r.links).toEqual([])
        expect(r.asana_url).toBeNull()
    })
})

describe("cc_update_artifact", () => {
    test("append without base_revision", async () => {
        const r = await tools.cc_update_artifact({
            task_id: id,
            section: "Progress",
            op: "append",
            content: "- step one",
        })
        expect(r.revision).toBe((await store.getArtifact(id)).revision)
        expect(await section("Progress")).toContain("- step one")
    })

    test("replace requires base_revision", async () => {
        await expectError(
            tools.cc_update_artifact({
                task_id: id,
                section: "Plan",
                op: "replace",
                content: "x",
            }),
            "validation",
            400
        )
    })

    test("replace with a stale base_revision returns the current content", async () => {
        const art = await store.getArtifact(id)
        const err = await tools
            .cc_update_artifact({
                task_id: id,
                section: "Plan",
                op: "replace",
                content: "x",
                base_revision: "deadbeef",
            })
            .catch((e) => e)
        expect(err).toMatchObject({ code: "stale_revision", status: 409 })
        expect(err.details).toEqual({
            revision: art.revision,
            content: art.content,
        })
    })

    test("replace with the current base_revision", async () => {
        const art = await store.getArtifact(id)
        const r = await tools.cc_update_artifact({
            task_id: id,
            section: "Plan",
            op: "replace",
            content: "1. do it",
            base_revision: art.revision,
        })
        expect(r.revision).not.toBe(art.revision)
        expect(await section("Plan")).toBe("1. do it")
    })

    test("section names", async () => {
        await expectError(
            tools.cc_update_artifact({
                task_id: id,
                section: "## Plan",
                op: "append",
                content: "x",
            }),
            "validation",
            400
        )
        await expectError(
            tools.cc_update_artifact({
                task_id: id,
                section: "a\nb",
                op: "append",
                content: "x",
            }),
            "validation",
            400
        )
    })
})

describe("cc_log_decision", () => {
    test("appends a dated one-line entry to Decisions", async () => {
        const r = await tools.cc_log_decision(
            {
                task_id: id,
                decision: "use  exponential\nbackoff",
                rationale: "fewer retries",
            },
            { agent: "t1-a" }
        )
        expect(r.line).toBe(
            "- 2026-11-07 · agent:t1-a · use exponential backoff · fewer retries"
        )
        expect(await section("Decisions")).toContain(r.line)
    })
})

describe("cc_add_link: branch", () => {
    test("requires repo and a valid name", async () => {
        await expectError(
            tools.cc_add_link({ task_id: id, type: "branch", url: "b" }),
            "validation",
            400
        )
        await expectError(
            tools.cc_add_link({
                task_id: id,
                type: "branch",
                url: "-bad",
                repo: "aws-lambda",
            }),
            "validation",
            400
        )
    })

    test("no identity service -> 503", async () => {
        const t = createAgentTools(makeDeps({ identity: null }))
        await expectError(
            t.cc_add_link({
                task_id: id,
                type: "branch",
                url: "b",
                repo: "aws-lambda",
            }),
            "unavailable",
            503
        )
    })

    test("conflict flags the task and returns the suggestion", async () => {
        deps.identity.checkBranch.mockResolvedValueOnce({
            ok: false,
            reason: "used by T-9",
            suggestion: "t1-other",
        })
        const r = await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "feature/x",
            repo: "aws-lambda",
        })
        expect(r).toEqual({
            ok: false,
            conflict: "used by T-9",
            suggestion: "t1-other",
        })
        expect(deps.identity.checkBranch).toHaveBeenCalledWith(
            "aws-lambda",
            "feature/x",
            id
        )
        const t = await getTask()
        expect(t.branch).toBe(BRANCH)
        expect(t.flags.now).toBe(true)
        expect(t.flags.now_reason).toMatch(/Branch conflict/)
        expect(t.links).toEqual([])
    })

    test("conflict with an empty answer", async () => {
        deps.identity.checkBranch.mockResolvedValueOnce(null)
        const r = await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "x",
            repo: "aws-lambda",
        })
        expect(r).toEqual({
            ok: false,
            conflict: "branch rejected",
            suggestion: null,
        })
    })

    test("ok on the main repo sets task.branch and the deliverable", async () => {
        const r = await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "feature/t1-upload",
            repo: "aws-lambda",
        })
        expect(r.ok).toBe(true)
        expect(r.link).toMatchObject({
            type: "branch",
            url: "feature/t1-upload",
            label: "aws-lambda",
            added_by: `agent:${SESSION}`,
        })
        const t = await getTask()
        expect(t.branch).toBe("feature/t1-upload")
        expect(t.deliverables[0].branch).toBe("feature/t1-upload")
        expect(t.links).toHaveLength(1)
        // same link again: updated, not duplicated; label stays the repo
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "feature/t1-upload",
            repo: "aws-lambda",
            label: "main",
        })
        const t2 = await getTask()
        expect(t2.links).toHaveLength(1)
        expect(t2.links[0].label).toBe("aws-lambda")
    })

    test("ok on another repo leaves task.branch alone", async () => {
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "infra-branch",
            repo: "infrastructure",
        })
        const t = await getTask()
        expect(t.branch).toBe(BRANCH)
        expect(t.deliverables[0].branch).toBe(BRANCH)
    })
})

describe("cc_add_link: branch of a claimed PR", () => {
    const owning = () =>
        makeDeps({
            prWatcher: {
                claim: jest.fn(),
                roundResolved: jest.fn(),
                ownsBranch: jest.fn(
                    (taskId, repo, branch) =>
                        taskId === id &&
                        repo === "aws-lambda" &&
                        branch === "fix/existing"
                ),
            },
        })

    test("the head of a claimed PR skips the remote check and clears the conflict flag", async () => {
        const d = owning()
        const t = createAgentTools(d)
        await store.updateTask(
            id,
            {
                flags: {
                    now: true,
                    now_reason: "Branch conflict: fix/existing in aws-lambda",
                },
            },
            { actor: "me" }
        )
        const r = await t.cc_add_link({
            task_id: id,
            type: "branch",
            url: "fix/existing",
            repo: "aws-lambda",
        })
        expect(r).toMatchObject({ ok: true, branch: "fix/existing" })
        expect(d.identity.checkBranch).not.toHaveBeenCalled()
        const task = await getTask()
        expect(task.branch).toBe("fix/existing")
        expect(task.deliverables[0].branch).toBe("fix/existing")
        expect(task.flags).toMatchObject({ now: false, now_reason: null })
    })

    test("other branches still go through the checks; other flags stay", async () => {
        const d = owning()
        const t = createAgentTools(d)
        await store.updateTask(
            id,
            { flags: { now: true, now_reason: "Ready for PR" } },
            { actor: "me" }
        )
        await t.cc_add_link({
            task_id: id,
            type: "branch",
            url: "fix/other",
            repo: "aws-lambda",
        })
        expect(d.identity.checkBranch).toHaveBeenCalledWith(
            "aws-lambda",
            "fix/other",
            id
        )
        expect((await getTask()).flags.now_reason).toBe("Ready for PR")
    })

    test("a conflict flag for another repo stays", async () => {
        await store.updateTask(
            id,
            {
                flags: {
                    now: true,
                    now_reason: "Branch conflict: x in infrastructure",
                },
            },
            { actor: "me" }
        )
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "fix/ok",
            repo: "aws-lambda",
        })
        expect((await getTask()).flags.now_reason).toBe(
            "Branch conflict: x in infrastructure"
        )
    })

    test("a new branch next to an open PR is a pending follow-up; the PR keeps its head", async () => {
        const merged = {
            repo: "aws-lambda",
            branch: BRANCH,
            role: "work",
            created_at: "2026-11-07T11:00:00.000Z",
            disposition: "pr",
            pr: "https://github.com/acme/aws-lambda/pull/1",
            claimed_at: "2026-11-07T12:00:00.000Z",
            merged_at: "2026-11-08T12:00:00.000Z",
        }
        const open = {
            ...merged,
            pr: "https://github.com/acme/aws-lambda/pull/2",
            merged_at: null,
        }
        await store.updateTask(
            id,
            { deliverables: [merged, open] },
            { actor: "me" }
        )
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "fix/next",
            repo: "aws-lambda",
        })
        let t = await getTask()
        expect(
            t.deliverables.map((d) => [d.pr, d.branch, d.disposition])
        ).toEqual([
            [merged.pr, BRANCH, "pr"],
            [open.pr, BRANCH, "pr"],
            [null, "fix/next", "pending"],
        ])
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: "fix/later",
        })
        expect(r.ok).toBe(true)
        // the pending follow-up is the one in work: it moves
        expect(r.deliverable).toMatchObject({
            pr: null,
            branch: "fix/later",
        })
        t = await getTask()
        expect(t.deliverables.map((d) => [d.pr, d.branch])).toEqual([
            [merged.pr, BRANCH],
            [open.pr, BRANCH],
            [null, "fix/later"],
        ])
    })

    test("a work folder on a new branch next to an open PR adds a pending follow-up", async () => {
        const open = {
            repo: "aws-lambda",
            branch: BRANCH,
            role: "work",
            created_at: "2026-11-07T11:00:00.000Z",
            disposition: "pr",
            pr: "https://github.com/acme/aws-lambda/pull/2",
            claimed_at: "2026-11-07T12:00:00.000Z",
            merged_at: null,
        }
        await store.updateTask(id, { deliverables: [open] }, { actor: "me" })
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--fix-mirror--k7q2`,
            role: "work",
            branch: "fix/mirror",
        })
        expect(r.ok).toBe(true)
        expect(r.deliverable).toMatchObject({
            pr: null,
            branch: "fix/mirror",
            disposition: "pending",
        })
        const t = await getTask()
        expect(t.deliverables.map((d) => [d.pr, d.branch])).toEqual([
            [open.pr, BRANCH],
            [null, "fix/mirror"],
        ])
        // a folder without a branch named falls to the repo's current
        // deliverable: the pending follow-up
        const again = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
        })
        expect(again.ok).toBe(true)
        expect(again.deliverable).toMatchObject({
            pr: null,
            branch: "fix/mirror",
        })
    })

    test("merged deliverables keep their branch; a new branch after them is a pending follow-up", async () => {
        const merged = {
            repo: "aws-lambda",
            branch: BRANCH,
            role: "work",
            created_at: "2026-11-07T11:00:00.000Z",
            disposition: "pr",
            pr: "https://github.com/acme/aws-lambda/pull/1",
            claimed_at: "2026-11-07T12:00:00.000Z",
            merged_at: "2026-11-08T12:00:00.000Z",
            closed_at: null,
        }
        await store.updateTask(id, { deliverables: [merged] }, { actor: "me" })
        const folder = (branch) =>
            tools.cc_add_link({
                task_id: id,
                type: "folder",
                url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
                role: "work",
                ...(branch ? { branch } : {}),
            })
        // the merged one's own branch, or none named: nothing new
        for (const b of [BRANCH, null]) {
            const r = await folder(b)
            expect(r.ok).toBe(true)
            expect(r.deliverable).toEqual(merged)
        }
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: BRANCH,
            repo: "aws-lambda",
        })
        expect((await getTask()).deliverables).toEqual([merged])
        // a new branch: a pending deliverable next to the merged one
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "fix/next",
            repo: "aws-lambda",
        })
        let t = await getTask()
        expect(t.deliverables).toEqual([
            merged,
            expect.objectContaining({
                repo: "aws-lambda",
                branch: "fix/next",
                disposition: "pending",
                pr: null,
            }),
        ])
        // the folder on it finds that one
        const r = await folder("fix/next")
        expect(r.deliverable).toMatchObject({
            branch: "fix/next",
            disposition: "pending",
        })
        expect((await getTask()).deliverables).toHaveLength(2)
    })

    test("no follow-up deliverable on a done or cancelled task", async () => {
        const merged = {
            repo: "aws-lambda",
            branch: BRANCH,
            role: "work",
            created_at: "2026-11-07T11:00:00.000Z",
            disposition: "pr",
            pr: "https://github.com/acme/aws-lambda/pull/1",
            claimed_at: "2026-11-07T12:00:00.000Z",
            merged_at: "2026-11-08T12:00:00.000Z",
            closed_at: null,
        }
        const t1 = await seedTask({
            status: "cancelled",
            deliverables: [merged],
        })
        const t2 = await seedTask({ status: "inbox", deliverables: [merged] })
        await tools.cc_add_link({
            task_id: t2,
            type: "branch",
            url: "fix/other",
            repo: "aws-lambda",
        })
        expect((await store.getTask(t2)).task.deliverables).toEqual([merged])
        await tools.cc_add_link({
            task_id: t1,
            type: "branch",
            url: "fix/next",
            repo: "aws-lambda",
        })
        const r = await tools.cc_add_link({
            task_id: t1,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: "fix/later",
        })
        expect(r.deliverable).toEqual(merged)
        expect((await store.getTask(t1)).task.deliverables).toEqual([merged])
    })

    test("a folder on a new branch after every PR merged adds a pending follow-up", async () => {
        const merged = {
            repo: "aws-lambda",
            branch: BRANCH,
            role: "work",
            created_at: "2026-11-07T11:00:00.000Z",
            disposition: "pr",
            pr: "https://github.com/acme/aws-lambda/pull/1",
            claimed_at: "2026-11-07T12:00:00.000Z",
            merged_at: "2026-11-08T12:00:00.000Z",
            closed_at: null,
        }
        await store.updateTask(id, { deliverables: [merged] }, { actor: "me" })
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: "fix/later",
        })
        expect(r.ok).toBe(true)
        expect(r.deliverable).toMatchObject({
            branch: "fix/later",
            disposition: "pending",
        })
        const t = await getTask()
        expect(t.deliverables.map((d) => [d.branch, d.disposition])).toEqual([
            [BRANCH, "pr"],
            ["fix/later", "pending"],
        ])
        // the main repo's follow-up: the task works on its branch now
        expect(t.branch).toBe("fix/later")
    })

    test("a repo only marked no change gets no follow-up from a new branch", async () => {
        const noChange = {
            repo: "aws-lambda",
            branch: BRANCH,
            role: "work",
            created_at: "2026-11-07T11:00:00.000Z",
            disposition: "no_change",
        }
        await store.updateTask(
            id,
            { deliverables: [noChange] },
            { actor: "me" }
        )
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "fix/next",
            repo: "aws-lambda",
        })
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: "fix/later",
        })
        expect(r.deliverable).toMatchObject({ disposition: "no_change" })
        expect((await getTask()).deliverables).toEqual([
            expect.objectContaining({
                disposition: "no_change",
                branch: BRANCH,
            }),
        ])
    })

    test("a folder or branch on an older open PR's branch moves nothing", async () => {
        const older = {
            repo: "aws-lambda",
            branch: "fix/one",
            role: "work",
            created_at: "2026-11-07T11:00:00.000Z",
            disposition: "pr",
            pr: "https://github.com/acme/aws-lambda/pull/1",
            claimed_at: "2026-11-07T12:00:00.000Z",
            merged_at: null,
            closed_at: null,
        }
        const newer = {
            ...older,
            branch: "fix/two",
            created_at: "2026-11-08T11:00:00.000Z",
            pr: "https://github.com/acme/aws-lambda/pull/2",
        }
        await store.updateTask(
            id,
            { deliverables: [older, newer] },
            { actor: "me" }
        )
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--fix-one--k7q2`,
            role: "work",
            branch: "fix/one",
        })
        expect(r.deliverable).toEqual(older)
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "fix/one",
            repo: "aws-lambda",
        })
        expect((await getTask()).deliverables).toEqual([older, newer])
    })

    test("folder with a different branch moves the existing deliverable", async () => {
        const d = owning()
        const t = createAgentTools(d)
        await store.updateTask(
            id,
            {
                flags: {
                    now: true,
                    now_reason: "Branch conflict: fix/existing in aws-lambda",
                },
            },
            { actor: "me" }
        )
        const r = await t.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: "fix/existing",
        })
        expect(r.ok).toBe(true)
        expect(r.deliverable.branch).toBe("fix/existing")
        const task = await getTask()
        expect(task.deliverables).toHaveLength(1)
        expect(task.deliverables[0].branch).toBe("fix/existing")
        expect(task.branch).toBe("fix/existing")
        expect(task.flags.now).toBe(false)
    })

    test("folder with the deliverable's branch clears that repo's conflict", async () => {
        await store.updateTask(
            id,
            {
                flags: {
                    now: true,
                    now_reason: `Branch conflict: ${BRANCH} in aws-lambda`,
                },
            },
            { actor: "me" }
        )
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: BRANCH,
        })
        expect(r.ok).toBe(true)
        expect(deps.identity.checkBranch).not.toHaveBeenCalled()
        expect((await getTask()).flags.now).toBe(false)
    })

    test("folder with a rejected branch flags and leaves the deliverable", async () => {
        deps.identity.checkBranch.mockResolvedValueOnce({
            ok: false,
            reason: "exists on remote",
            suggestion: "t1-x",
        })
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: "fix/taken",
        })
        expect(r).toEqual({
            ok: false,
            conflict: "exists on remote",
            suggestion: "t1-x",
        })
        const task = await getTask()
        expect(task.deliverables[0].branch).toBe(BRANCH)
        expect(task.flags.now_reason).toBe(
            "Branch conflict: fix/taken in aws-lambda"
        )
        expect(task.links).toEqual([])
    })

    test("folder with the same branch runs no checks", async () => {
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/Users/me/work/tree/aws-lambda--${BRANCH}--k7q2`,
            role: "work",
            branch: BRANCH,
        })
        expect(r.ok).toBe(true)
        expect(deps.identity.checkBranch).not.toHaveBeenCalled()
    })
})

describe("cc_add_link: folder", () => {
    test("work folder adds a deliverable and promotes the repo", async () => {
        const folder = `/Users/me/work/tree/infrastructure--${BRANCH}--k7q2/`
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: folder,
            role: "work",
        })
        expect(r.deliverable).toMatchObject({
            repo: "infrastructure",
            branch: BRANCH,
            disposition: "pending",
            created_at: "2026-11-07T12:00:00.000Z",
        })
        const t = await getTask()
        expect(t.deliverables.map((d) => d.repo)).toEqual([
            "aws-lambda",
            "infrastructure",
        ])
        expect(t.repos.find((x) => x.name === "infrastructure").role).toBe(
            "work"
        )
        expect(t.links[0]).toMatchObject({
            type: "folder",
            role: "work",
            label: "infrastructure",
        })
        // again: no duplicate deliverable
        const again = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: folder,
            role: "work",
        })
        expect(again.deliverable.repo).toBe("infrastructure")
        expect((await getTask()).deliverables).toHaveLength(2)
    })

    test("work folder for a repo not in task.repos", async () => {
        await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: "/tmp/somewhere",
            role: "work",
            repo: "web-app",
        })
        const t = await getTask()
        expect(t.repos.at(-1)).toEqual({ name: "web-app", role: "work" })
        expect(t.deliverables.at(-1)).toMatchObject({
            repo: "web-app",
            branch: BRANCH,
        })
    })

    test("work folder of the main repo keeps repos", async () => {
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `aws-lambda--${BRANCH}--k7q2`,
            role: "work",
        })
        expect(r.deliverable.repo).toBe("aws-lambda")
        expect((await getTask()).repos[0]).toEqual({
            name: "aws-lambda",
            role: "main",
        })
    })

    test("work folder errors", async () => {
        await expectError(
            tools.cc_add_link({
                task_id: id,
                type: "folder",
                url: "/tmp/x",
                role: "work",
            }),
            "validation",
            400
        )
        const other = await seedTask({ branch: null, deliverables: [] })
        await expectError(
            tools.cc_add_link({
                task_id: other,
                type: "folder",
                url: "/tmp/x",
                role: "work",
                repo: "aws-lambda",
            }),
            "validation",
            400
        )
    })

    test("slashed task branch: never inferred from the folder name", async () => {
        const other = await seedTask({
            branch: "feature/upload",
            deliverables: [],
        })
        const r = await tools.cc_add_link({
            task_id: other,
            type: "folder",
            url: "/tree/infra--feature-upload--k7q2",
            role: "work",
        })
        expect(r.deliverable).toMatchObject({
            repo: "infra",
            branch: "feature/upload",
        })
    })

    test("the repo's registered branch wins over task.branch", async () => {
        await tools.cc_add_link({
            task_id: id,
            type: "branch",
            url: "infra/t1-x",
            repo: "infrastructure",
        })
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: `/tree/infrastructure--infra-t1-x--k7q2`,
            role: "work",
        })
        expect(r.deliverable.branch).toBe("infra/t1-x")
    })

    test("an inherited task branch taken in the new repo is a conflict", async () => {
        deps.identity.checkBranch.mockResolvedValueOnce({
            ok: false,
            reason: "branch used by T-7 in infra",
            suggestion: `${BRANCH}-2`,
        })
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: "/tree/infra--x--k7q2",
            role: "work",
        })
        expect(r).toMatchObject({
            ok: false,
            conflict: "branch used by T-7 in infra",
            suggestion: `${BRANCH}-2`,
        })
        const { task } = await deps.store.getTask(id)
        expect(task.deliverables.some((d) => d.repo === "infra")).toBe(false)
        expect(task.flags.now_reason).toBe(
            `Branch conflict: ${BRANCH} in infra`
        )
    })

    test("explicit branch argument", async () => {
        const same = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: "/tree/web--x--k7q2",
            role: "work",
            branch: BRANCH,
        })
        expect(same.deliverable.branch).toBe(BRANCH)
        // the task branch is new for repo "web": checked for that repo
        expect(deps.identity.checkBranch).toHaveBeenCalledWith(
            "web",
            BRANCH,
            id
        )

        const fresh = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: "/tree/infra--feat-y--k7q2",
            role: "work",
            branch: "feat/y",
        })
        expect(fresh.deliverable.branch).toBe("feat/y")
        expect(deps.identity.checkBranch).toHaveBeenCalledWith(
            "infra",
            "feat/y",
            id
        )

        deps.identity.checkBranch.mockResolvedValueOnce({
            ok: false,
            reason: "taken",
            suggestion: "t1-z",
        })
        const bad = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: "/tree/api--z--k7q2",
            role: "work",
            branch: "z",
        })
        expect(bad).toEqual({
            ok: false,
            conflict: "taken",
            suggestion: "t1-z",
        })
        const t = await getTask()
        expect(t.deliverables.map((d) => d.repo)).not.toContain("api")
        expect(t.flags.now_reason).toBe("Branch conflict: z in api")

        deps.identity.checkBranch.mockResolvedValueOnce(null)
        const rejected = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: "/tree/api--z--k7q2",
            role: "work",
            branch: "z",
        })
        expect(rejected).toMatchObject({
            ok: false,
            conflict: "branch rejected",
            suggestion: null,
        })

        await expectError(
            tools.cc_add_link({
                task_id: id,
                type: "folder",
                url: "/tree/x",
                role: "work",
                repo: "api",
                branch: "bad branch",
            }),
            "validation",
            400
        )
        const noId = createAgentTools(makeDeps({ identity: null }))
        await expectError(
            noId.cc_add_link({
                task_id: id,
                type: "folder",
                url: "/tree/api--z--k7q2",
                role: "work",
                branch: "z",
            }),
            "unavailable",
            503
        )
    })

    test("task note branch (scanFolders) when nothing else is known", async () => {
        const other = await seedTask({
            branch: null,
            slug: "ab12",
            deliverables: [],
        })
        const folder = "/tree/infra--feature-upload--ab12"
        const add = (t) =>
            t.cc_add_link({
                task_id: other,
                type: "folder",
                url: folder,
                role: "work",
            })
        const withScan = (impl) =>
            createAgentTools(
                makeDeps({
                    identity: {
                        checkBranch: jest.fn(async () => ({ ok: true })),
                        scanFolders: jest.fn(impl),
                    },
                })
            )
        // name fallback (no note): rejected
        await expectError(
            add(
                withScan(async () => [
                    {
                        folder: "infra--feature-upload--ab12",
                        repo: "infra",
                        branch: "feature-upload",
                    },
                ])
            ),
            "validation",
            400
        )
        // scan failure, or folder missing from the scan: rejected
        await expectError(
            add(
                withScan(async () => {
                    throw new Error("io")
                })
            ),
            "validation",
            400
        )
        await expectError(add(withScan(async () => null)), "validation", 400)
        // note branch with slashes
        const t = withScan(async (slug) =>
            slug === "ab12"
                ? [
                      {
                          folder: "infra--feature-upload--ab12",
                          repo: "infra",
                          branch: "feature/upload",
                      },
                  ]
                : []
        )
        const r = await add(t)
        expect(r.deliverable.branch).toBe("feature/upload")
    })

    test("a note branch equal to the name part counts when the note was read", async () => {
        const other = await seedTask({
            branch: null,
            slug: "ab12",
            deliverables: [],
        })
        const t = createAgentTools(
            makeDeps({
                identity: {
                    checkBranch: jest.fn(async () => ({ ok: true })),
                    scanFolders: () => [
                        {
                            folder: "infra--t9-x--ab12",
                            repo: "infra",
                            branch: "t9-x",
                            status: "in-progress",
                        },
                    ],
                },
            })
        )
        const r = await t.cc_add_link({
            task_id: other,
            type: "folder",
            url: "infra--t9-x--ab12",
            role: "work",
        })
        expect(r.deliverable.branch).toBe("t9-x")
    })

    test("no slug: no scan", async () => {
        const other = await seedTask({
            branch: null,
            slug: null,
            deliverables: [],
        })
        const scanFolders = jest.fn()
        const t = createAgentTools(
            makeDeps({ identity: { checkBranch: jest.fn(), scanFolders } })
        )
        await expectError(
            t.cc_add_link({
                task_id: other,
                type: "folder",
                url: "/tree/infra--a--zz99",
                role: "work",
            }),
            "validation",
            400
        )
        expect(scanFolders).not.toHaveBeenCalled()
    })

    test("ref folder is a link only", async () => {
        const r = await tools.cc_add_link({
            task_id: id,
            type: "folder",
            url: "/tmp/plain",
            role: "ref",
        })
        expect(r.deliverable).toBeNull()
        expect(r.link).toMatchObject({ role: "ref", label: null })
        expect((await getTask()).deliverables).toHaveLength(1)
    })
})

describe("cc_add_link: pr and others", () => {
    test("pr goes through the watcher's claim", async () => {
        const r = await tools.cc_add_link({ task_id: id, type: "pr", url: PR })
        expect(r).toEqual({ ok: true, deliverable: {} })
        expect(deps.prWatcher.claim).toHaveBeenCalledWith(id, PR, {
            manual: false,
            reported: true,
            actor: expect.stringMatching(/^agent:/),
        })
        const t = createAgentTools(makeDeps({ prWatcher: null }))
        await expectError(
            t.cc_add_link({ task_id: id, type: "pr", url: PR }),
            "unavailable",
            503
        )
    })

    test("doc is a plain link", async () => {
        const r = await tools.cc_add_link({
            task_id: id,
            type: "doc",
            url: "https://example.com/spec",
            label: "Spec",
        })
        expect(r.ok).toBe(true)
        expect((await getTask()).links[0]).toMatchObject({
            type: "doc",
            label: "Spec",
            role: null,
        })
    })
})

describe("cc_report", () => {
    test("progress appends and keeps status", async () => {
        const r = await tools.cc_report({
            task_id: id,
            status: "progress",
            summary: "wired the retry\nadded tests",
            checks: ["unit ok", "lint ok"],
            next_steps: "review",
        })
        expect(r).toMatchObject({ ok: true, status: "active" })
        const body = await section("Progress")
        expect(body).toContain(
            `- 2026-11-07T12:00:00.000Z · agent:${SESSION} · progress: wired the retry\n  added tests`
        )
        expect(body).toContain("  - Checks: unit ok; lint ok")
        expect(body).toContain("  - Next steps: review")
        const events = await store.listEvents(id)
        expect(events[0]).toMatchObject({
            type: "agent_report",
            data: { status: "progress" },
        })
    })

    test("ready_for_pr requires work_repos", async () => {
        await expectError(
            tools.cc_report({
                task_id: id,
                status: "ready_for_pr",
                summary: "done",
            }),
            "validation",
            400
        )
    })

    test("ready_for_pr with matching repos", async () => {
        const r = await tools.cc_report({
            task_id: id,
            status: "ready_for_pr",
            summary: "done",
            work_repos: ["aws-lambda"],
            checks: "tests pass, review GOOD_TO_GO",
        })
        expect(r).toMatchObject({ ok: true, status: "ready_for_pr" })
        const t = await getTask()
        expect(t.status).toBe("ready_for_pr")
        expect(t.flags).toMatchObject({ now: true, now_reason: "Ready for PR" })
        expect(deps.notifier.notify).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Ready for PR", url: `/t/${id}` })
        )
        const body = await section("Progress")
        expect(body).toContain("  - Work repos: aws-lambda")
        expect(body).toContain("  - Checks: tests pass, review GOOD_TO_GO")
    })

    test("review on a SOC2 task reminds about a missing change record", async () => {
        await store.updateTask(id, { area: "access" }, { actor: "me" })
        const r = await tools.cc_report({
            task_id: id,
            status: "review",
            summary: "granted",
        })
        expect(r).toMatchObject({
            ok: true,
            status: "review",
            change_record_missing: [
                "what",
                "why",
                "risk",
                "rollback",
                "tested",
            ],
        })
        expect(r.note).toContain(
            'fill what, why, risk, rollback, tested in "Change record (SOC2)"'
        )
        const { content, revision } = await store.getArtifact(id)
        await store.writeArtifact(
            id,
            content
                .replace("- What:", "- What: a")
                .replace("- Why:", "- Why: b")
                .replace("- Risk:", "- Risk: c")
                .replace("- Rollback:", "- Rollback: d")
                .replace("- Tested:", "- Tested: e"),
            { actor: "me", baseRevision: revision }
        )
        const r2 = await tools.cc_report({
            task_id: id,
            status: "review",
            summary: "again",
        })
        expect(r2.change_record_missing).toBeUndefined()
        expect(r2.note).toBeUndefined()
        // progress reports never carry it
        const fresh = await seedTask({ area: "security" })
        const r3 = await tools.cc_report({
            task_id: fresh,
            status: "progress",
            summary: "x",
        })
        expect(r3.change_record_missing).toBeUndefined()
    })

    test("ready_for_pr ignores deliverables Leo marked no_change", async () => {
        const mixed = await seedTask({
            deliverables: [
                {
                    repo: "aws-lambda",
                    branch: BRANCH,
                    role: "work",
                    created_at: "2026-11-07T11:00:00.000Z",
                    disposition: "pending",
                },
                {
                    repo: "infrastructure",
                    branch: BRANCH,
                    role: "work",
                    created_at: "2026-11-07T11:00:00.000Z",
                    disposition: "no_change",
                },
            ],
        })
        const r = await tools.cc_report({
            task_id: mixed,
            status: "ready_for_pr",
            summary: "done",
            work_repos: ["aws-lambda"],
        })
        expect(r).toMatchObject({ ok: true, status: "ready_for_pr" })
        expect((await store.getTask(mixed)).task.status).toBe("ready_for_pr")
        // reporting the no_change repo as changed is now a mismatch
        const again = await seedTask({
            deliverables: [
                {
                    repo: "aws-lambda",
                    branch: BRANCH,
                    role: "work",
                    created_at: "2026-11-07T11:00:00.000Z",
                    disposition: "no_change",
                },
            ],
        })
        const r2 = await tools.cc_report({
            task_id: again,
            status: "ready_for_pr",
            summary: "done",
            work_repos: ["aws-lambda"],
        })
        expect(r2).toMatchObject({ ok: false })
    })

    test("ready_for_pr with different repos flags Now and keeps status", async () => {
        const r = await tools.cc_report({
            task_id: id,
            status: "ready_for_pr",
            summary: "done",
            work_repos: ["aws-lambda", "infrastructure"],
        })
        expect(r).toMatchObject({
            ok: false,
            status: "active",
            mismatch: {
                reported: ["aws-lambda", "infrastructure"],
                deliverables: ["aws-lambda"],
            },
        })
        const t = await getTask()
        expect(t.status).toBe("active")
        expect(t.flags.now_reason).toMatch(/^Work repos differ/)
    })

    test("ready_for_pr with no deliverables", async () => {
        const other = await seedTask({ deliverables: [] })
        const r = await tools.cc_report({
            task_id: other,
            status: "ready_for_pr",
            summary: "done",
            work_repos: ["aws-lambda"],
        })
        expect(r.ok).toBe(false)
        expect((await store.getTask(other)).task.flags.now_reason).toMatch(
            /deliverables none/
        )
    })

    test("review moves to review and Now", async () => {
        const r = await tools.cc_report({
            task_id: id,
            status: "review",
            summary: "wrote the doc",
        })
        expect(r.status).toBe("review")
        expect((await getTask()).flags.now).toBe(true)
    })

    const dlv = (repo, disposition = "pending", over = {}) => ({
        repo,
        branch: BRANCH,
        role: "work",
        created_at: "2026-11-07T11:00:00.000Z",
        disposition,
        ...over,
    })

    test("review again from pr_open (more work after review, PR still open)", async () => {
        const t1 = await seedTask({
            status: "pr_open",
            deliverables: [
                dlv("aws-lambda", "pr", {
                    pr: "https://github.com/acme/aws-lambda/pull/9",
                }),
            ],
        })
        const r = await tools.cc_report({
            task_id: t1,
            status: "review",
            summary: "answered the follow-up",
        })
        expect(r).toMatchObject({ ok: true, status: "review" })
        expect((await store.getTask(t1)).task.flags.now_reason).toBe(
            "Ready for review"
        )
    })

    test("review with no_change_repos marks those deliverables no_change", async () => {
        const t1 = await seedTask({ deliverables: [dlv("aws-lambda")] })
        const r = await tools.cc_report({
            task_id: t1,
            status: "review",
            summary: "investigated: nothing to change",
            no_change_repos: ["AWS-Lambda"],
        })
        expect(r).toMatchObject({ ok: true, status: "review" })
        const t = (await store.getTask(t1)).task
        expect(t.deliverables[0].disposition).toBe("no_change")
        const events = await store.listEvents(t1, { limit: 50 })
        expect(
            events.find((e) => e.type === "deliverable_no_change")
        ).toMatchObject({
            data: { repo: "aws-lambda" },
            actor: `agent:${SESSION}`,
        })
        expect(
            events.find((e) => e.type === "agent_report").data
        ).toMatchObject({
            no_change_repos: ["AWS-Lambda"],
        })
        const body = (await store.getArtifact(t1)).content
        expect(body).toContain("  - No change needed: AWS-Lambda")
        // again: already no_change, nothing new
        await tools.cc_report({
            task_id: t1,
            status: "review",
            summary: "still nothing",
            no_change_repos: ["aws-lambda"],
        })
        const again = await store.listEvents(t1, { limit: 50 })
        expect(
            again.filter((e) => e.type === "deliverable_no_change")
        ).toHaveLength(1)
    })

    test("no_change_repos marks a follow-up, not the merged PR before it", async () => {
        const merged = dlv("aws-lambda", "pr", {
            pr: "https://github.com/acme/aws-lambda/pull/1",
            merged_at: "2026-11-08T12:00:00.000Z",
        })
        const t1 = await seedTask({
            status: "pr_open",
            deliverables: [
                merged,
                dlv("aws-lambda", "pending", { branch: "fix/next" }),
            ],
        })
        await tools.cc_report({
            task_id: t1,
            status: "review",
            summary: "follow-up not needed",
            no_change_repos: ["aws-lambda"],
        })
        let t = (await store.getTask(t1)).task
        expect(t.deliverables.map((d) => d.disposition)).toEqual([
            "pr",
            "no_change",
        ])
        expect(t.deliverables[0]).toMatchObject({ pr: merged.pr })
        // done already: nothing more, no error
        await tools.cc_report({
            task_id: t1,
            status: "review",
            summary: "again",
            no_change_repos: ["aws-lambda"],
        })
        // a merged PR alone, or an open one, still refuses
        const t2 = await seedTask({ status: "pr_open", deliverables: [merged] })
        await expect(
            tools.cc_report({
                task_id: t2,
                status: "review",
                summary: "x",
                no_change_repos: ["aws-lambda"],
            })
        ).rejects.toMatchObject({ code: "invalid_state" })
        const t3 = await seedTask({
            status: "pr_open",
            deliverables: [
                merged,
                {
                    ...merged,
                    pr: "https://github.com/acme/aws-lambda/pull/2",
                    merged_at: null,
                },
            ],
        })
        await expect(
            tools.cc_report({
                task_id: t3,
                status: "review",
                summary: "x",
                no_change_repos: ["aws-lambda"],
            })
        ).rejects.toMatchObject({ code: "invalid_state" })
        // a new branch after the no-change follow-up: pending again
        await tools.cc_add_link({
            task_id: t1,
            type: "branch",
            url: "fix/third",
            repo: "aws-lambda",
        })
        t = (await store.getTask(t1)).task
        expect(t.deliverables.map((d) => [d.branch, d.disposition])).toEqual([
            [BRANCH, "pr"],
            ["fix/next", "no_change"],
            ["fix/third", "pending"],
        ])
    })

    test("ready_for_pr: work_repos + no_change_repos cover the deliverables", async () => {
        const t2 = await seedTask({
            deliverables: [dlv("aws-lambda"), dlv("infrastructure")],
        })
        const r = await tools.cc_report({
            task_id: t2,
            status: "ready_for_pr",
            summary: "lambda changed, infra untouched",
            work_repos: ["aws-lambda"],
            no_change_repos: ["infrastructure"],
        })
        expect(r).toMatchObject({ ok: true, status: "ready_for_pr" })
        const t = (await store.getTask(t2)).task
        expect(t.deliverables.map((d) => d.disposition)).toEqual([
            "pending",
            "no_change",
        ])
    })

    test("ready_for_pr: a follow-up marked no change takes its repo out of the work repos", async () => {
        const t2 = await seedTask({
            status: "active",
            deliverables: [
                dlv("aws-lambda", "pr", {
                    pr: "https://github.com/acme/aws-lambda/pull/1",
                    merged_at: "2026-11-08T12:00:00.000Z",
                }),
                dlv("aws-lambda", "pending", { branch: "fix/next" }),
                dlv("infrastructure"),
            ],
        })
        const r = await tools.cc_report({
            task_id: t2,
            status: "ready_for_pr",
            summary: "infra changed, lambda follow-up not needed",
            work_repos: ["infrastructure"],
            no_change_repos: ["aws-lambda"],
        })
        expect(r).toMatchObject({ ok: true, status: "ready_for_pr" })
        const t = (await store.getTask(t2)).task
        expect(t.flags.now_reason).not.toMatch(/Work repos differ/)
        expect(t.deliverables.map((d) => d.disposition)).toEqual([
            "pr",
            "no_change",
            "pending",
        ])
    })

    test("no_change_repos skips a repo whose deliverable Leo dropped", async () => {
        const t4 = await seedTask({ deliverables: [dlv("aws-lambda")] })
        await store.appendEvent(
            t4,
            {
                type: "deliverable_dropped",
                data: { repo: "mobile-old", reason: "repo removed" },
            },
            "me"
        )
        const r = await tools.cc_report({
            task_id: t4,
            status: "ready_for_pr",
            summary: "done",
            work_repos: ["aws-lambda"],
            no_change_repos: ["Mobile-Old"],
        })
        expect(r.ok).toBe(true)
        // a repo never on the task is still an error
        await expectError(
            tools.cc_report({
                task_id: t4,
                status: "ready_for_pr",
                summary: "done",
                work_repos: ["aws-lambda"],
                no_change_repos: ["web-trace"],
            }),
            "validation",
            400
        )
    })

    test("no_change_repos is rejected for other statuses, unknown repos, overlaps and PRs", async () => {
        const t3 = await seedTask({
            deliverables: [
                dlv("aws-lambda"),
                dlv("infrastructure", "pr", {
                    pr: "https://github.com/o/infrastructure/pull/1",
                }),
            ],
        })
        const base = { task_id: t3, summary: "x" }
        await expectError(
            tools.cc_report({
                ...base,
                status: "progress",
                no_change_repos: ["aws-lambda"],
            }),
            "validation",
            400
        )
        await expectError(
            tools.cc_report({
                ...base,
                status: "review",
                no_change_repos: ["web-trace"],
            }),
            "validation",
            400
        )
        await expectError(
            tools.cc_report({
                ...base,
                status: "ready_for_pr",
                work_repos: ["aws-lambda"],
                no_change_repos: ["aws-lambda"],
            }),
            "validation",
            400
        )
        await expectError(
            tools.cc_report({
                ...base,
                status: "review",
                no_change_repos: ["infrastructure"],
            }),
            "invalid_state",
            409
        )
        // nothing was changed by the rejected reports
        const t = (await store.getTask(t3)).task
        expect(t.status).toBe("active")
        expect(t.deliverables.map((d) => d.disposition)).toEqual([
            "pending",
            "pr",
        ])
    })

    test("blocked flags Now and notifies; notifier failures are logged", async () => {
        deps.notifier.notify.mockRejectedValueOnce(new Error("no herdr"))
        const r = await tools.cc_report({
            task_id: id,
            status: "blocked",
            summary: "need AWS access",
        })
        expect(r.status).toBe("active")
        expect((await getTask()).flags.now_reason).toBe(
            "Agent blocked: need AWS access"
        )
        expect(deps.log.warn).toHaveBeenCalled()
        const quiet = createAgentTools(makeDeps({ notifier: null }))
        await quiet.cc_report({
            task_id: id,
            status: "blocked",
            summary: "again",
        })
    })
})

describe("cc_feedback", () => {
    const item = (over) => ({
        pr: PR,
        round: 1,
        url: `${PR}#x`,
        actionable: true,
        status: "open",
        ...over,
    })

    beforeEach(async () => {
        await store.appendFeedback(
            id,
            item({ id: "gh-rc-1", kind: "review_comment", path: "a.js" })
        )
        await store.appendFeedback(
            id,
            item({ id: "ci-unit-abc1234", kind: "ci_failure" })
        )
        await store.appendFeedback(
            id,
            item({ id: "gh-ic-3", kind: "issue_comment", status: "no_action" })
        )
        await store.appendFeedback(
            id,
            item({ id: "gh-rv-9", kind: "review", round: 2 })
        )
    })

    const fb = (args, ctx) => tools.cc_feedback({ task_id: id, ...args }, ctx)

    test("item must exist and be open", async () => {
        await expectError(
            fb({ item_id: "nope", status: "fixed", commit: "abc1234" }),
            "not_found",
            404
        )
        const err = await fb({
            item_id: "gh-ic-3",
            status: "answered",
            reply_url: "https://github.com/x",
        }).catch((e) => e)
        expect(err).toMatchObject({ code: "item_not_open", status: 409 })
        expect(err.details).toEqual({ status: "no_action" })
    })

    test("required fields by kind", async () => {
        await expectError(
            fb({
                item_id: "gh-rc-1",
                status: "fixed",
                reply_url: "https://g/x",
            }),
            "validation",
            400
        )
        const e = await fb({
            item_id: "gh-rc-1",
            status: "fixed",
            commit: "abc1234",
        }).catch((x) => x)
        expect(e.message).toBe("review_comment fixed requires reply_url")
        await expectError(
            fb({ item_id: "gh-rv-9", status: "answered" }),
            "validation",
            400
        )
        await expectError(
            fb({ item_id: "ci-unit-abc1234", status: "answered" }),
            "validation",
            400
        )
        await expectError(
            fb({ item_id: "ci-unit-abc1234", status: "declined" }),
            "validation",
            400
        )
        await expectError(
            fb({
                item_id: "gh-rc-1",
                status: "answered",
                reply_url: "javascript:alert(1)",
            }),
            "validation",
            400
        )
        await expectError(
            fb({ item_id: "gh-rc-1", status: "no_action" }),
            "validation",
            400
        )
        await expectError(
            fb({ item_id: "gh-rc-1", status: "fixed", commit: "zzz" }),
            "validation",
            400
        )
    })

    test("round_resolved is per PR: another PR's open item in the round does not count", async () => {
        await store.appendFeedback(
            id,
            item({
                id: "gh-rc-77",
                kind: "review_comment",
                pr: "https://github.com/acme/other/pull/5",
                url: "https://github.com/acme/other/pull/5#x",
            })
        )
        await fb({
            item_id: "ci-unit-abc1234",
            status: "fixed",
            commit: "abc1234",
        })
        const r = await fb({
            item_id: "gh-rc-1",
            status: "answered",
            reply_url: "https://github.com/x#r2",
        })
        expect(r.round_resolved).toBe(true)
        expect(deps.prWatcher.roundResolved).toHaveBeenCalledWith(id)
    })

    test("resolving the last open item of a round calls roundResolved", async () => {
        const r1 = await fb({
            item_id: "ci-unit-abc1234",
            status: "fixed",
            commit: "abc1234",
        })
        expect(r1).toMatchObject({ ok: true, round: 1, round_resolved: false })
        // refresh event even though the round is still open
        expect(deps.bus.emit).toHaveBeenCalledTimes(1)
        expect(deps.bus.emit).toHaveBeenCalledWith("feedback.updated", {
            task_id: id,
            data: {},
        })
        expect(r1.item).toMatchObject({
            status: "fixed",
            commit: "abc1234",
            reply_url: null,
            verified: false,
            kind: "ci_failure",
        })
        expect(deps.prWatcher.roundResolved).not.toHaveBeenCalled()
        const r2 = await fb({
            item_id: "gh-rc-1",
            status: "answered",
            reply_url: "https://github.com/x#r2",
            note: "explained",
        })
        expect(r2.round_resolved).toBe(true)
        expect(deps.prWatcher.roundResolved).toHaveBeenCalledWith(id)
        expect(deps.bus.emit).toHaveBeenCalledTimes(2)
        const latest = await store.listFeedback(id)
        expect(latest.find((i) => i.id === "gh-rc-1")).toMatchObject({
            status: "answered",
            note: "explained",
            path: "a.js",
            at: "2026-11-07T12:00:00.000Z",
        })
    })

    test("declined flags Now and notifies", async () => {
        const r = await fb({
            item_id: "ci-unit-abc1234",
            status: "declined",
            reply_url: "https://github.com/x#c",
            note: "flaky",
        })
        expect(r.ok).toBe(true)
        expect((await getTask()).flags.now_reason).toBe(
            "Agent declined feedback ci-unit-abc1234"
        )
        expect(deps.notifier.notify).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Agent declined PR feedback" })
        )
        // declined without a note
        const r2 = await fb({
            item_id: "gh-rv-9",
            status: "declined",
            reply_url: "https://github.com/x#d",
        })
        expect(r2.round_resolved).toBe(true)
    })

    test("no_action: only a bot's item or the agent's own comment, with a note", async () => {
        await store.appendFeedback(
            id,
            item({
                id: "gh-rv-20",
                kind: "review",
                author: "review-bot",
                from_bot: true,
            })
        )
        // recorded before from_bot existed: a [bot] login counts
        await store.appendFeedback(
            id,
            item({ id: "gh-rv-21", kind: "review", author: "tracebot[bot]" })
        )
        await store.appendFeedback(
            id,
            item({
                id: "gh-ic-22",
                kind: "issue_comment",
                author: "leok",
                from_pr_author: true,
            })
        )
        await store.appendFeedback(
            id,
            item({ id: "gh-rc-23", kind: "review_comment", author: "ron" })
        )
        // a person's comment, a check: refused
        const e = await fb({
            item_id: "gh-rc-23",
            status: "no_action",
            note: "meh",
        }).catch((x) => x)
        expect(e).toMatchObject({ code: "validation", status: 400 })
        expect(e.message).toMatch(/only for an item from a bot or your own/)
        await expectError(
            fb({ item_id: "ci-unit-abc1234", status: "no_action", note: "x" }),
            "validation",
            400
        )
        // the note is required
        const e2 = await fb({ item_id: "gh-rv-20", status: "no_action" }).catch(
            (x) => x
        )
        expect(e2.message).toBe("review no_action requires note")
        await expectError(
            fb({ item_id: "gh-rv-20", status: "no_action", note: "   " }),
            "validation",
            400
        )
        // no reply, no Now flag, no notification
        const r = await fb({
            item_id: "gh-rv-20",
            status: "no_action",
            note: "No open findings at this head",
        })
        expect(r.item).toMatchObject({
            status: "no_action",
            reply_url: null,
            note: "No open findings at this head",
        })
        await fb({ item_id: "gh-rv-21", status: "no_action", note: "same" })
        expect(deps.notifier.notify).not.toHaveBeenCalled()
        // a comment from Leo's account: he hears of it (it may be his own request)
        await fb({ item_id: "gh-ic-22", status: "no_action", note: "mine" })
        expect((await getTask()).flags.now).toBeFalsy()
        expect(deps.notifier.notify).toHaveBeenCalledTimes(1)
        expect(deps.notifier.notify).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Agent set a comment from your account to no action",
                body: expect.stringContaining("gh-ic-22: mine"),
            })
        )
        const latest = await store.listFeedback(id)
        expect(
            latest
                .filter((i) =>
                    ["gh-rv-20", "gh-rv-21", "gh-ic-22"].includes(i.id)
                )
                .map((i) => i.status)
        ).toEqual(["no_action", "no_action", "no_action"])
    })

    test("no event on a rejected resolution; emit failures are logged", async () => {
        await fb({ item_id: "gh-rc-1", status: "fixed" }).catch(() => {})
        expect(deps.bus.emit).not.toHaveBeenCalled()
        deps.bus.emit.mockImplementationOnce(() => {
            throw new Error("bus down")
        })
        const r = await fb({
            item_id: "gh-rv-9",
            status: "fixed",
            commit: "abcdef1",
            reply_url: "https://github.com/x#f",
        })
        expect(r.ok).toBe(true)
        expect(deps.log.warn).toHaveBeenCalled()
    })

    test("works without a PR watcher or bus", async () => {
        const t = createAgentTools(makeDeps({ prWatcher: null, bus: null }))
        const r = await t.cc_feedback({
            task_id: id,
            item_id: "gh-rv-9",
            status: "fixed",
            commit: "abcdef1",
            reply_url: "https://github.com/x#e",
        })
        expect(r.round_resolved).toBe(true)
    })
})

describe("cc_schedule", () => {
    const sch = (args) => tools.cc_schedule({ task_id: id, ...args })

    test("prompt is required for prompt_agent and center_job", async () => {
        await expectError(
            sch({ at: "in 30m", action: "prompt_agent" }),
            "validation",
            400
        )
        await expectError(
            sch({ at: "in 30m", action: "center_job" }),
            "validation",
            400
        )
    })

    test("ISO time", async () => {
        const r = await sch({
            at: "2026-11-08T09:00:00+01:00",
            action: "prompt_agent",
            prompt: "re-check CI",
        })
        expect(deps.dateParser.parseWhen).not.toHaveBeenCalled()
        expect(deps.scheduler.add).toHaveBeenCalledWith({
            task_id: id,
            fire_at: "2026-11-08T08:00:00.000Z",
            action: "prompt_agent",
            payload: {
                prompt: "re-check CI",
                requested_by: `agent:${SESSION}`,
            },
            note: `requested by agent:${SESSION}`,
        })
        expect(r.ok).toBe(true)
        expect(r.schedule.id).toBe(5)
    })

    test("phrase, surface payloads", async () => {
        await sch({ at: "in 30m", action: "surface" })
        expect(deps.scheduler.add.mock.calls[0][0]).toMatchObject({
            fire_at: "2026-11-07T12:30:00.000Z",
            payload: { reason: "Agent follow-up" },
        })
        await sch({ at: "in 30m", action: "surface", prompt: "look\nat PR" })
        expect(deps.scheduler.add.mock.calls[1][0].payload.reason).toBe(
            "Follow-up: look at PR"
        )
    })

    test("center_job runs an assist ask", async () => {
        await sch({
            at: "in 30m",
            action: "center_job",
            prompt: "summarize PR changes",
        })
        expect(deps.scheduler.add.mock.calls[0][0].payload).toEqual({
            job_type: "assist",
            input: {
                intent: "ask",
                message: `Scheduled request from agent:${SESSION}: summarize PR changes`,
            },
            requested_by: `agent:${SESSION}`,
        })
    })

    test("unparseable time", async () => {
        await expectError(
            sch({ at: "whenever", action: "surface" }),
            "validation",
            400
        )
    })
})

describe("cc_create_task", () => {
    test("spin-off with an explicit parent", async () => {
        const r = await tools.cc_create_task(
            {
                title: "Clean up old retries",
                details: "found while fixing T-1",
                parent_id: id,
            },
            { callerTaskId: String(id) }
        )
        expect(r.ok).toBe(true)
        const { task } = await store.getTask(r.task.id)
        expect(task).toMatchObject({
            title: "Clean up old retries",
            status: "inbox",
            source: {
                type: "manual",
                text: "Clean up old retries\n\nfound while fixing T-1",
            },
        })
        expect(task.links[0]).toMatchObject({
            type: "doc",
            url: `/t/${id}`,
            label: `spun off from T-${id}`,
            role: "parent",
            added_by: `agent:${SESSION}`,
        })
        // the parent lists it
        expect((await getTask()).links).toContainEqual(
            expect.objectContaining({
                type: "doc",
                url: `/t/${r.task.id}`,
                label: `T-${r.task.id}: Clean up old retries`,
                role: "spin_off",
            })
        )
        const events = await store.listEvents(id)
        expect(events[0]).toMatchObject({
            type: "spun_off",
            data: { task_id: r.task.id },
        })
    })

    test("an agent may file a spin-off under its own parent", async () => {
        const child = await tools.cc_create_task(
            { title: "Child" },
            { callerTaskId: String(id) }
        )
        const cid = child.task.id
        const r = await tools.cc_create_task(
            { title: "Sibling", parent_id: `T-${id}` },
            { callerTaskId: String(cid) }
        )
        const { task } = await store.getTask(r.task.id)
        expect(task.links[0]).toMatchObject({
            url: `/t/${id}`,
            label: `spun off from T-${cid}, under T-${id}`,
            role: "parent",
        })
        const events = await store.listEvents(id)
        expect(events[0]).toMatchObject({
            type: "spun_off",
            data: { task_id: r.task.id, by: cid },
        })
        // outside the family: refused
        const other = await seedTask({ title: "Other", branch: "t9-other" })
        await expectError(
            tools.cc_create_task(
                { title: "x", parent_id: other },
                { callerTaskId: String(cid) }
            ),
            "wrong_task",
            403
        )
    })

    test("parent defaults to the caller's task", async () => {
        const r = await tools.cc_create_task(
            { title: "Follow-up" },
            { callerTaskId: `T-${id}` }
        )
        const { task } = await store.getTask(r.task.id)
        expect(task.links[0].url).toBe(`/t/${id}`)
        expect(task.source.text).toBe("Follow-up")
    })

    test("no parent", async () => {
        const r = await tools.cc_create_task({ title: "Standalone" })
        const { task } = await store.getTask(r.task.id)
        expect(task.links).toEqual([])
        expect(task.links).toHaveLength(0)
    })

    test("parent mismatch and unknown parent", async () => {
        await expectError(
            tools.cc_create_task(
                { title: "x", parent_id: id },
                { callerTaskId: "999" }
            ),
            "wrong_task",
            403
        )
        await expectError(
            tools.cc_create_task({ title: "x", parent_id: 999 }),
            "not_found",
            404
        )
        await expectError(tools.cc_create_task({}), "validation", 400)
    })
})

describe("cc_reparent_task", () => {
    const spinOff = async (title, parent, caller = parent) =>
        (
            await tools.cc_create_task(
                { title, parent_id: parent },
                { callerTaskId: String(caller) }
            )
        ).task.id
    const links = async (tid) => (await store.getTask(tid)).task.links

    test("moves a spin-off of the caller up under the caller's parent", async () => {
        const mid = await spinOff("Middle", id)
        const leaf = await spinOff("Leaf", mid)
        const r = await tools.cc_reparent_task(
            { task_id: leaf, parent_id: id },
            { callerTaskId: `T-${mid}` }
        )
        expect(r).toEqual({
            ok: true,
            task_id: leaf,
            parent_id: id,
            previous_parent_id: mid,
        })
        const leafLinks = await links(leaf)
        expect(leafLinks.filter((l) => l.role === "parent")).toEqual([
            expect.objectContaining({
                url: `/t/${id}`,
                label: `spun off from T-${mid}, under T-${id}`,
            }),
        ])
        expect((await links(mid)).some((l) => l.url === `/t/${leaf}`)).toBe(
            false
        )
        expect(
            (await links(id)).filter((l) => l.role === "spin_off")
        ).toHaveLength(2)
        expect((await store.listEvents(leaf))[0]).toMatchObject({
            type: "reparented",
            data: { from: mid, to: id },
        })
        expect((await store.listEvents(id))[0]).toMatchObject({
            type: "spun_off",
            data: { task_id: leaf, moved_from: mid },
        })
        expect((await store.listEvents(mid))[0]).toMatchObject({
            type: "spin_off_moved",
            data: { task_id: leaf },
        })
    })

    test("the same parent again repairs a missing spin-off link", async () => {
        // a spin-off from before the roles: legacy parent link only
        const old = await seedTask({ title: "Old", branch: "t5-old" })
        await store.updateTask(
            old,
            {
                links: [
                    {
                        id: "l_legacy",
                        type: "doc",
                        url: `/t/${id}`,
                        label: `spun off from T-${id}`,
                        role: null,
                        added_by: "agent:x",
                        at: "2026-11-07T11:00:00.000Z",
                    },
                ],
            },
            { actor: "me" }
        )
        const r = await tools.cc_reparent_task({ task_id: old, parent_id: id })
        expect(r).toMatchObject({ ok: true, unchanged: true })
        expect((await links(id)).map((l) => l.url)).toContain(`/t/${old}`)
        // again: nothing to change
        const before = (await store.listEvents(id)).length
        await tools.cc_reparent_task({ task_id: old, parent_id: id })
        expect(await store.listEvents(id)).toHaveLength(before)
    })

    test("a task without a parent gets one; the owner may move any", async () => {
        const loose = await seedTask({ title: "Loose", branch: "t6-loose" })
        // a plain link to the new parent already there
        await store.updateTask(
            loose,
            {
                links: [
                    {
                        id: "l_see",
                        type: "doc",
                        url: `/t/${id}`,
                        label: "see also",
                        role: null,
                        added_by: "me",
                        at: "2026-11-07T11:00:00.000Z",
                    },
                ],
            },
            { actor: "me" }
        )
        const r = await tools.cc_reparent_task({
            task_id: `T-${loose}`,
            parent_id: id,
        })
        expect(await links(loose)).toHaveLength(1)
        expect(r.previous_parent_id).toBeNull()
        expect((await links(loose))[0]).toMatchObject({
            label: `spun off from T-${id}`,
            role: "parent",
        })
    })

    test("refuses loops, itself, strangers and unknown tasks", async () => {
        const mid = await spinOff("Middle", id)
        const leaf = await spinOff("Leaf", mid)
        await expectError(
            tools.cc_reparent_task({ task_id: id, parent_id: leaf }),
            "cycle",
            409
        )
        await expectError(
            tools.cc_reparent_task({ task_id: id, parent_id: id }),
            "validation",
            400
        )
        const other = await seedTask({ title: "Other", branch: "t9-other" })
        await expectError(
            tools.cc_reparent_task(
                { task_id: other, parent_id: id },
                { callerTaskId: String(mid) }
            ),
            "wrong_task",
            403
        )
        await expectError(
            tools.cc_reparent_task(
                { task_id: leaf, parent_id: other },
                { callerTaskId: String(mid) }
            ),
            "wrong_task",
            403
        )
        await expectError(
            tools.cc_reparent_task({ task_id: 999, parent_id: id }),
            "not_found",
            404
        )
        await expectError(tools.cc_reparent_task({}), "validation", 400)
    })

    test("concurrent moves can't make a loop", async () => {
        const [b, c, d] = [
            await spinOff("B", id),
            await spinOff("C", id),
            await spinOff("D", id),
        ]
        const results = await Promise.allSettled([
            tools.cc_reparent_task({ task_id: b, parent_id: c }),
            tools.cc_reparent_task({ task_id: c, parent_id: d }),
            tools.cc_reparent_task({ task_id: d, parent_id: b }),
        ])
        expect(results.map((r) => r.status)).toEqual([
            "fulfilled",
            "fulfilled",
            "rejected",
        ])
        expect(results[2].reason).toMatchObject({ code: "cycle", status: 409 })
        // the queue keeps working after a refusal
        const r = await tools.cc_reparent_task({ task_id: d, parent_id: id })
        expect(r).toMatchObject({ ok: true, unchanged: true })
    })

    test("an old parent that is gone is skipped", async () => {
        const mid = await spinOff("Middle", id)
        const leaf = await spinOff("Leaf", mid)
        const getTaskOrig = store.getTask.bind(store)
        const { NotFoundError } = await import("../util/errors.js")
        store.getTask = async (tid) => {
            if (tid === mid) throw new NotFoundError(`task ${tid}`)
            return getTaskOrig(tid)
        }
        const r = await tools.cc_reparent_task({ task_id: leaf, parent_id: id })
        expect(r).toMatchObject({ ok: true, previous_parent_id: mid })
    })
})

describe("cc_attach_file", () => {
    test("copies an allowed file into the task and lists it in the brief", async () => {
        const { createTaskFiles } = await import("../files/taskFiles.js")
        const tree = path.join(root, "tree")
        fs.mkdirSync(tree, { recursive: true })
        const shot = path.join(tree, "shot.png")
        fs.writeFileSync(shot, "png")
        const taskFiles = createTaskFiles({
            tasksDir: path.join(root, "tasks"),
            store,
            allowedRoots: [tree],
            clock,
        })
        const withFiles = createAgentTools({ ...deps, taskFiles })
        const r = await withFiles.cc_attach_file({
            task_id: id,
            path: shot,
            label: "Login screen",
        })
        expect(r).toMatchObject({
            ok: true,
            file: { name: "shot.png", label: "Login screen", kind: "image" },
        })
        expect(await section("Attachments")).toBe(
            "- ![Login screen](files/shot.png)"
        )
        const brief = await withFiles.cc_get_task({ task_id: id })
        expect(brief.files).toHaveLength(1)
        expect(brief.files[0].path).toBe(
            path.join(root, "tasks", "T-0001", "files", "shot.png")
        )
        await expectError(
            withFiles.cc_attach_file({ task_id: id, path: "/etc/hosts" }),
            "path_not_allowed",
            403
        )
    })

    test("without taskFiles: 503, and the brief has no files", async () => {
        await expectError(
            tools.cc_attach_file({ task_id: id, path: "/tmp/x" }),
            "unavailable",
            503
        )
        expect((await tools.cc_get_task({ task_id: id })).files).toEqual([])
    })

    test("cc_add_link does not take type file", async () => {
        await expectError(
            tools.cc_add_link({ task_id: id, type: "file", url: "files/x" }),
            "validation",
            400
        )
    })
})

describe("family tools", () => {
    let child
    let other
    const asChild = () => ({ callerTaskId: `T-${child}` })

    beforeEach(async () => {
        child = (
            await tools.cc_create_task(
                { title: "Child", parent_id: id },
                { callerTaskId: String(id) }
            )
        ).task.id
        other = await seedTask({ title: "Other", branch: "t9-other" })
    })

    test("read and write the parent; another family is refused", async () => {
        const brief = await tools.cc_get_task({ task_id: id }, asChild())
        expect(brief.task.id).toBe(id)
        await tools.cc_update_artifact(
            {
                task_id: id,
                section: "Progress",
                op: "append",
                content: "- logic changed in the child",
            },
            asChild()
        )
        expect(await section("Progress")).toMatch(/logic changed in the child/)
        const d = await tools.cc_log_decision(
            { task_id: id, decision: "use v2", rationale: "simpler" },
            asChild()
        )
        expect(d.line).toMatch(/agent:t1-fix-upload-retry · use v2/)
        const link = await tools.cc_add_link(
            { task_id: id, type: "doc", url: "https://example.com/spec" },
            asChild()
        )
        expect(link.ok).toBe(true)
        // folders and branches: own task only
        await expectError(
            tools.cc_add_link(
                { task_id: id, type: "folder", url: "/tmp/x", role: "ref" },
                asChild()
            ),
            "wrong_task",
            403
        )
        await expectError(
            tools.cc_get_task({ task_id: other }, asChild()),
            "wrong_task",
            403
        )
        await expectError(
            tools.cc_update_task({ task_id: other, title: "x" }, asChild()),
            "wrong_task",
            403
        )
        // an unknown caller task has no family
        await expectError(
            tools.cc_get_task({ task_id: id }, { callerTaskId: "T-999" }),
            "wrong_task",
            403
        )
        // own-task tools stay own-task
        await expectError(
            tools.cc_report(
                { task_id: id, status: "progress", summary: "x" },
                asChild()
            ),
            "wrong_task",
            403
        )
    })

    test("cc_update_task renames, once", async () => {
        const r = await tools.cc_update_task(
            { task_id: id, title: "  Broader:   upload retry and resume " },
            asChild()
        )
        expect(r).toMatchObject({ ok: true, changed: true })
        expect((await getTask()).title).toBe("Broader: upload retry and resume")
        expect((await store.listEvents(id))[0]).toMatchObject({
            type: "renamed",
            actor: "agent:t1-fix-upload-retry",
            data: {
                from: "Fix upload retry",
                to: "Broader: upload retry and resume",
            },
        })
        const again = await tools.cc_update_task(
            { task_id: id, title: "Broader: upload retry and resume" },
            asChild()
        )
        expect(again.changed).toBe(false)
        await expectError(
            tools.cc_update_task({ task_id: id }),
            "validation",
            400
        )
    })

    test("cc_remove_link removes by id or url; protected links stay", async () => {
        const a = await tools.cc_add_link(
            { task_id: id, type: "doc", url: "https://example.com/a" },
            {}
        )
        await tools.cc_add_link(
            { task_id: id, type: "doc", url: "https://example.com/b" },
            {}
        )
        const r1 = await tools.cc_remove_link(
            { task_id: id, link_id: a.link.id },
            asChild()
        )
        expect(r1.removed.map((l) => l.url)).toEqual(["https://example.com/a"])
        await tools.cc_remove_link(
            { task_id: id, url: "https://example.com/b" },
            asChild()
        )
        const urls = (await getTask()).links.map((l) => l.url)
        expect(urls).not.toContain("https://example.com/a")
        expect(urls).not.toContain("https://example.com/b")
        await expectError(
            tools.cc_remove_link({ task_id: id, url: "https://nope" }, {}),
            "not_found",
            404
        )
        await expectError(
            tools.cc_remove_link({ task_id: id }, {}),
            "validation",
            400
        )
        // the child's parent link: reparent instead
        await expectError(
            tools.cc_remove_link(
                { task_id: child, url: `/t/${id}` },
                asChild()
            ),
            "protected_link",
            409
        )
        const stamp = "2026-11-07T11:00:00.000Z"
        await store.updateTask(
            id,
            {
                links: [
                    {
                        id: "l1",
                        type: "file",
                        url: "files/a.png",
                        label: null,
                        role: null,
                        added_by: "me",
                        at: stamp,
                    },
                    {
                        id: "l2",
                        type: "pr",
                        url: PR,
                        label: null,
                        role: null,
                        added_by: "me",
                        at: stamp,
                    },
                    {
                        id: "l3",
                        type: "folder",
                        url: "/w/x",
                        label: null,
                        role: "work",
                        added_by: "me",
                        at: stamp,
                    },
                    {
                        id: "l4",
                        type: "branch",
                        url: BRANCH,
                        label: null,
                        role: null,
                        added_by: "me",
                        at: stamp,
                    },
                    {
                        id: "l5",
                        type: "folder",
                        url: "/w/ref",
                        label: null,
                        role: "ref",
                        added_by: "me",
                        at: stamp,
                    },
                ],
            },
            { actor: "me" }
        )
        for (const [lid, why] of [
            ["l1", /attachment/],
            ["l2", /cc_remove_pr/],
            ["l3", /work folder/],
            ["l4", /branch of a deliverable/],
        ])
            await expect(
                tools.cc_remove_link({ task_id: id, link_id: lid }, {})
            ).rejects.toMatchObject({ code: "protected_link", message: why })
        // a family member's folder or branch reservation: own task only
        await store.updateTask(
            id,
            {
                links: [
                    ...(await getTask()).links,
                    {
                        id: "l6",
                        type: "branch",
                        url: "t1-spare",
                        label: "aws-lambda",
                        role: null,
                        added_by: "me",
                        at: stamp,
                    },
                ],
            },
            { actor: "me" }
        )
        for (const lid of ["l5", "l6"])
            await expectError(
                tools.cc_remove_link({ task_id: id, link_id: lid }, asChild()),
                "wrong_task",
                403
            )
        const ok = await tools.cc_remove_link(
            { task_id: id, link_id: "l5" },
            {}
        )
        expect(ok.ok).toBe(true)
        const ok6 = await tools.cc_remove_link(
            { task_id: id, link_id: "l6" },
            { callerTaskId: String(id) }
        )
        expect(ok6.ok).toBe(true)
    })

    test("cc_remove_pr goes through the watcher; the reason goes to Progress", async () => {
        deps.prWatcher.unclaim = jest.fn(async () => ({
            ok: true,
            deliverable: null,
        }))
        const r = await tools.cc_remove_pr(
            { task_id: id, url: PR, reason: "belongs to T-9" },
            asChild()
        )
        expect(r).toEqual({ ok: true, deliverable: null })
        expect(deps.prWatcher.unclaim).toHaveBeenCalledWith(id, PR, {
            actor: "agent:t1-fix-upload-retry",
        })
        expect(await section("Progress")).toMatch(
            /PR removed from the task: .*pull\/812 \(belongs to T-9\)/
        )
        deps.prWatcher.unclaim.mockResolvedValueOnce({
            ok: false,
            reason: "merged",
        })
        expect(
            await tools.cc_remove_pr({ task_id: id, url: PR, reason: "x" }, {})
        ).toEqual({ ok: false, reason: "merged" })
        const bare = createAgentTools(makeDeps({ prWatcher: null }))
        await expectError(
            bare.cc_remove_pr({ task_id: id, url: PR }, {}),
            "unavailable",
            503
        )
    })

    test("cc_send_message delivers to the other agent and records it on both tasks", async () => {
        deps.workerService.deliver = jest.fn(async () => ({
            status: "sent",
            outbox_id: 3,
        }))
        const r = await tools.cc_send_message(
            { task_id: id, message: "The API moved to v2; update the plan." },
            asChild()
        )
        expect(r).toMatchObject({ ok: true, delivery: "sent" })
        const [tid, prompt, opts] = deps.workerService.deliver.mock.calls[0]
        expect(tid).toBe(id)
        expect(opts).toEqual({ reason: "agent_message" })
        expect(prompt).toMatch(
            new RegExp(
                `^Message for T-${id} from the T-${child} agent \\(t1-fix-upload-retry\\), working on "Child"`
            )
        )
        expect(prompt).toMatch(/The API moved to v2; update the plan\./)
        expect(prompt).toMatch(
            new RegExp(
                `reply with cc_send_message\\(task_id=${child}, message\\)`
            )
        )
        const threads = await store.listComments(id)
        const c = threads.find((t) => t.id === r.comment_id)
        expect(c).toMatchObject({
            author: "agent:t1-fix-upload-retry",
            intent: "note",
            status: "resolved",
        })
        expect(c.body).toMatch(new RegExp(`^Message from the T-${child} agent`))
        expect((await store.listEvents(id))[0]).toMatchObject({
            type: "agent_message",
            data: {
                from_task: child,
                comment_id: r.comment_id,
                delivery: "sent",
            },
        })
        expect((await store.listEvents(child))[0]).toMatchObject({
            type: "agent_message_sent",
            data: { to_task: id, delivery: "sent" },
        })
    })

    test("cc_send_message: no agent yet, own task, closed task, no worker service, owner", async () => {
        deps.workerService.agentState = jest.fn(async (tid) =>
            tid === id ? null : { name: SESSION }
        )
        deps.workerService.deliver = jest.fn()
        const r = await tools.cc_send_message(
            { task_id: id, message: "heads up" },
            asChild()
        )
        expect(r).toMatchObject({ delivery: "no_agent" })
        expect(r.note).toMatch(/no agent yet/)
        expect(deps.workerService.deliver).not.toHaveBeenCalled()
        const c = (await store.listComments(id)).find(
            (t) => t.id === r.comment_id
        )
        expect(c.status).toBe("open")
        await expectError(
            tools.cc_send_message({ task_id: child, message: "x" }, asChild()),
            "validation",
            400
        )
        await store.updateTask(child, { status: "cancelled" }, { actor: "me" })
        await expectError(
            tools.cc_send_message({ task_id: child, message: "x" }, {}),
            "invalid_state",
            409
        )
        const bare = createAgentTools(makeDeps({ workerService: null }))
        expect(
            (await bare.cc_send_message({ task_id: id, message: "x" }, {}))
                .delivery
        ).toBe("unavailable")
        // a failed delivery leaves the note open for the agent to read
        deps.workerService.agentState = jest.fn(async () => ({ name: SESSION }))
        deps.workerService.deliver = jest.fn(async () => ({ status: "failed" }))
        const failed = await tools.cc_send_message(
            { task_id: id, message: "lost?" },
            asChild()
        )
        expect(failed.delivery).toBe("failed")
        expect(
            (await store.listComments(id)).find(
                (t) => t.id === failed.comment_id
            ).status
        ).toBe("open")
        // the owner (no caller): from the command center, no reply hint
        deps.workerService.agentState = jest.fn(async () => ({ name: SESSION }))
        deps.workerService.deliver = jest.fn(async () => ({ status: "queued" }))
        await tools.cc_send_message(
            { task_id: id, message: "from Leo's tools" },
            {}
        )
        const prompt = deps.workerService.deliver.mock.calls[0][1]
        expect(prompt).toMatch(/from the command center/)
        const owned = (await store.listComments(id)).find((t) =>
            t.body.includes("from Leo's tools")
        )
        expect(owned.author).toBe("me")
        expect(owned.body).toMatch(/^Message from the command center:/)
        expect(prompt).not.toMatch(/cc_send_message/)
    })
})
