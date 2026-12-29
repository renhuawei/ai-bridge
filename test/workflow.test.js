import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { assertCommand, runCommand } from "../src/process.js";
import { StateStore, acquireProcessLock } from "../src/state.js";
import { pathExists } from "../src/utils.js";
import {
  Bridge,
  PLAN_COMMENT_FORMAT_VERSION,
  buildPlanComment,
  splitCommentParts
} from "../src/workflow.js";

async function gitCommand(args, cwd) {
  const result = await runCommand("git", args, { cwd, timeoutMs: 30000 });
  assertCommand(result, "git");
  return result.stdout.trim();
}

class FakePingCode {
  constructor() {
    this.statusUpdates = [];
    this.comments = [];
    this.items = [
      {
        id: "req-1",
        code: "REQ-1",
        projectId: "p1",
        projectName: "Project",
        title: "Return 42",
        description: "Make answer() return 42.",
        statusId: "ready",
        statusName: "Ready",
        typeId: "story",
        typeName: "Story",
        assigneeId: "u1",
        assigneeName: "Alice",
        priorityId: "high",
        priorityName: "High",
        url: "https://pingcode.example/REQ-1"
      }
    ];
  }

  async listWorkItems(project) {
    return this.items.map((item) => ({ ...item, projectId: String(project.id) }));
  }

  async updateStatus(project, itemId, statusId) {
    this.statusUpdates.push({ projectId: project.id, itemId, statusId });
    const item = this.items.find((entry) => entry.id === itemId);
    if (item) {
      item.statusId = statusId;
      item.statusName = statusId;
    }
  }

  async createComment(project, itemId, content) {
    this.comments.push({ projectId: project.id, itemId, content });
  }
}

class FakeCodeup {
  constructor() {
    this.mergeRequests = [];
    this.existingMr = null;
  }

  async findOpenMergeRequest() {
    return this.existingMr;
  }

  async createMergeRequest(repository, input) {
    const mr = {
      id: String(this.mergeRequests.length + 1),
      url: `https://codeup.example/mr/${this.mergeRequests.length + 1}`,
      ...input
    };
    this.mergeRequests.push(mr);
    return mr;
  }
}

class ConfigurableRunner {
  constructor(behavior) {
    this.behavior = behavior || "pass";
    this.planCalls = 0;
    this.planContexts = [];
    this.developCalls = [];
    this.alwaysFail = false;
  }

  async plan(context) {
    this.planCalls += 1;
    this.planContexts.push(context);
    const revised = Boolean(context.previousPlan);
    return {
      summary: revised ? "Revised implementation plan" : "Implement answer()",
      technicalApproach: "Update index.js and run the test.",
      analysis: {
        requirementUnderstanding: "Make answer() return 42 and cover the behavior with a test.",
        searchedScope: ["package.json", "index.js", "test.js"],
        problemAnalysis: "The current implementation returns -1 while the test expects 42.",
        rootCause: "现象：测试断言 42 但实现返回 -1。原因：index.js 中的 answer() 尚未改为目标值。证据：index.js 与 test.js 的断言不一致。",
        additionalIssues: revised ? ["Keep the revised plan scoped to index.js."] : []
      },
      solution: {
        overallApproach: "Change answer() to return 42 and verify it with the repository test command.",
        fileChanges: {
          added: [],
          modified: [{ path: "index.js", changes: "Return 42 from answer()." }],
          deleted: []
        },
        compatibilityImpact: ["保持现有 CommonJS 导出和 Node.js 测试入口兼容，不新增 any。"],
        risks: []
      },
      tasks: [
        {
          id: "T1",
          title: revised ? "Implement answer (revised)" : "Implement answer",
          description: "Return 42 from answer().",
          acceptanceCriteria: ["answer() returns 42"],
          testPlan: ["Run npm test"]
        }
      ],
      risks: []
    };
  }

  async develop(context) {
    this.developCalls.push(context);
    const value = this.alwaysFail || (this.behavior === "retry" && context.attempt === 1)
      ? 0
      : 42;
    await writeFile(
      path.join(context.repository.path, "index.js"),
      `'use strict';\nexports.answer = () => ${value};\n`,
      "utf8"
    );
    if (this.behavior === "blocked") {
      return {
        status: "blocked",
        summary: "Need a product decision",
        changes: [],
        tests: [],
        risks: [],
        blockers: ["Unclear acceptance criteria"]
      };
    }
    return {
      status: "implemented",
      summary: "Implemented answer()",
      changes: [{ path: "index.js", description: `Return ${value}` }],
      tests: [{ command: "npm test", status: value === 42 ? "passed" : "failed", notes: "" }],
      risks: [],
      blockers: []
    };
  }
}

async function createFixture(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-workflow-"));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const project = path.join(root, "project");
  await mkdir(seed, { recursive: true });
  await gitCommand(["init", "--bare", "--initial-branch=main", remote], root);
  await gitCommand(["init", "--initial-branch=main"], seed);
  await gitCommand(["config", "user.name", "Test User"], seed);
  await gitCommand(["config", "user.email", "test@example.invalid"], seed);
  await gitCommand(["config", "commit.gpgsign", "false"], seed);
  await writeFile(
    path.join(seed, "package.json"),
    JSON.stringify({ name: "fixture", private: true, scripts: { test: "node test.js" } }),
    "utf8"
  );
  await writeFile(
    path.join(seed, "index.js"),
    "'use strict';\nexports.answer = () => -1;\n",
    "utf8"
  );
  await writeFile(
    path.join(seed, "test.js"),
    "const assert = require('node:assert/strict');\nconst { answer } = require('./index');\nassert.equal(answer(), 42);\n",
    "utf8"
  );
  await gitCommand(["add", "-A"], seed);
  await gitCommand(["commit", "-m", "chore: fixture"], seed);
  await gitCommand(["remote", "add", "origin", remote], seed);
  await gitCommand(["push", "--set-upstream", "origin", "main"], seed);
  await gitCommand(["clone", remote, project], root);
  await gitCommand(["config", "user.name", "Test User"], project);
  await gitCommand(["config", "user.email", "test@example.invalid"], project);
  await gitCommand(["config", "commit.gpgsign", "false"], project);

  const rawConfig = {
    stateDir: path.join(root, "state"),
    pingcode: {
      baseUrl: "https://pingcode.invalid",
      auth: { accessToken: "token" },
      projects: [
        {
          id: "p1",
          name: "Project",
          repository: "demo",
          triggerStatuses: ["Ready"],
          workingStatusId: "doing",
          reviewStatusId: "review",
          needsAttentionStatusId: "blocked"
        }
      ]
    },
    ...(options.codeup === false
      ? {}
      : {
          codeup: {
            accessKeyId: "ak",
            accessKeySecret: "sk",
            organizationId: "org"
          }
        }),
    repositories: {
      demo: {
        path: project,
        baseBranch: "main",
        remote: "origin",
        codeupRepositoryId: "123",
        codeupProjectId: 123,
        verifyCommands: [{ name: "tests", command: "npm test" }]
      }
    },
    workflow: {
      externalWrites: options.externalWrites ?? true,
      requirePlanApproval: options.requirePlanApproval ?? false,
      requireTests: true,
      maxAttempts: options.maxAttempts ?? 2,
      maxItemsPerCycle: 1,
      createMergeRequest: options.createMergeRequest ?? true,
      pushBranch: options.pushBranch ?? true,
      updatePingCodeStatus: true,
      commentOnPingCode: true
    }
  };
  const config = normalizeConfig(rawConfig, {
    configPath: path.join(root, "ai-bridge.config.json"),
    cwd: root,
    env: {}
  });
  const pingcode = new FakePingCode();
  const codeup = new FakeCodeup();
  const runner = new ConfigurableRunner(options.behavior);
  const stateStore = new StateStore(path.join(root, "state"));
  const bridge = new Bridge(config, {
    pingcode,
    codeup,
    runner,
    stateStore,
    logger: createLogger({ level: "silent" })
  });
  return {
    root,
    remote,
    project,
    config,
    pingcode,
    codeup,
    runner,
    stateStore,
    bridge,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    }
  };
}

test("workflow delivers end to end and is idempotent on the next cycle", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.cleanup());
  const first = await fixture.bridge.runOnce({ externalWrites: true });
  assert.deepEqual(first.errors, []);
  assert.equal(first.processed[0].phase, "reported");
  assert.deepEqual(fixture.pingcode.statusUpdates.map((entry) => entry.statusId), ["doing", "review"]);
  assert.equal(fixture.pingcode.comments.length, 2);
  const planComment = fixture.pingcode.comments[0].content;
  assert.match(planComment, /【分析问题】/);
  assert.match(planComment, /需求理解：/);
  assert.match(planComment, /已搜索范围：/);
  assert.match(planComment, /问题分析：/);
  assert.match(planComment, /根因：/);
  assert.match(planComment, /发现的额外问题：/);
  assert.match(planComment, /【制定方案】/);
  assert.match(planComment, /总体方案：/);
  assert.match(planComment, /变更文件：/);
  assert.match(planComment, /兼容性影响：/);
  assert.match(planComment, /风险：/);
  assert.match(planComment, /【确认执行】/);
  assert.match(planComment, /Return 42 from answer\(\)/);
  assert.match(planComment, /验收标准/);
  assert.match(planComment, /测试计划/);
  const deliveryComment = fixture.pingcode.comments[1].content;
  assert.match(deliveryComment, /【执行方案】/);
  assert.match(deliveryComment, /已完成：/);
  assert.match(deliveryComment, /修改文件：/);
  assert.match(deliveryComment, /验证结果：/);
  assert.equal(fixture.codeup.mergeRequests.length, 1);
  const record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "reported");
  assert.match(record.commit.sha, /^[0-9a-f]{40}$/);
  assert.equal(record.worktreeCleaned, true);
  const remoteRef = await runCommand(
    "git",
    ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${record.branch}`]
  );
  assert.equal(remoteRef.ok, true);

  const second = await fixture.bridge.runOnce({ externalWrites: true });
  assert.equal(second.eligible, 0);
  assert.equal(second.processed.length, 0);
  assert.equal(fixture.runner.planCalls, 1);
  assert.equal(fixture.runner.developCalls.length, 1);
  assert.equal(fixture.codeup.mergeRequests.length, 1);
  assert.equal(fixture.pingcode.comments.length, 2);
});

test("workflow feeds failed verification back to the agent and retries", async (t) => {
  const fixture = await createFixture({ behavior: "retry", maxAttempts: 2 });
  t.after(() => fixture.cleanup());
  const summary = await fixture.bridge.runOnce({ externalWrites: true });
  assert.deepEqual(summary.errors, []);
  assert.equal(fixture.runner.planCalls, 1);
  assert.equal(fixture.runner.developCalls.length, 2);
  assert.match(fixture.runner.developCalls[1].previousFailure, /AssertionError|expected 0 to equal 42/);
  const record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.attempts, 2);
  assert.equal(record.lastVerification.passed, true);
  assert.equal(record.phase, "reported");
  assert.equal(fixture.codeup.mergeRequests.length, 1);
});

test("local-only run commits and a later external run resumes without redeveloping", async (t) => {
  const fixture = await createFixture({ externalWrites: false });
  t.after(() => fixture.cleanup());
  const local = await fixture.bridge.runOnce({ externalWrites: false });
  assert.deepEqual(local.errors, []);
  let record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "locally_verified");
  assert.ok(record.commit.sha);
  assert.equal(record.pushed, false);
  assert.equal(fixture.codeup.mergeRequests.length, 0);
  assert.equal(fixture.pingcode.statusUpdates.length, 0);
  assert.equal(fixture.pingcode.comments.length, 0);
  const remoteBefore = await runCommand(
    "git",
    ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${record.branch}`]
  );
  assert.equal(remoteBefore.ok, false);

  const external = await fixture.bridge.runOnce({ externalWrites: true });
  assert.deepEqual(external.errors, []);
  record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "reported");
  assert.equal(fixture.runner.planCalls, 1);
  assert.equal(fixture.runner.developCalls.length, 1);
  assert.equal(fixture.codeup.mergeRequests.length, 1);
  assert.equal(fixture.pingcode.comments.length, 2);
  assert.match(fixture.pingcode.comments[0].content, /【制定方案】/);
  assert.match(fixture.pingcode.comments[1].content, /【执行方案】/);
  const remoteAfter = await runCommand(
    "git",
    ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${record.branch}`]
  );
  assert.equal(remoteAfter.ok, true);
});

test("failed items stay parked until a retry or content change", async (t) => {
  const fixture = await createFixture({ behavior: "pass", maxAttempts: 1, externalWrites: false });
  t.after(() => fixture.cleanup());
  fixture.runner.alwaysFail = true;
  const failed = await fixture.bridge.runOnce({ externalWrites: false });
  assert.equal(failed.errors.length, 1);
  let record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "needs_attention");
  assert.equal(record.attempts, 1);

  const parked = await fixture.bridge.runOnce({ externalWrites: false });
  assert.equal(parked.eligible, 0);
  assert.equal(parked.processed.length, 0);

  fixture.runner.alwaysFail = false;
  const retried = await fixture.bridge.runOnce({ externalWrites: false, retry: true });
  assert.deepEqual(retried.errors, []);
  record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "locally_verified");
  assert.equal(record.attempts, 1);
});

test("needs_attention items resume automatically when the work item content changes", async (t) => {
  const fixture = await createFixture({ behavior: "pass", maxAttempts: 1, externalWrites: false });
  t.after(() => fixture.cleanup());
  fixture.runner.alwaysFail = true;
  const failed = await fixture.bridge.runOnce({ externalWrites: false });
  assert.equal(failed.errors.length, 1);
  let record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "needs_attention");

  fixture.runner.alwaysFail = false;
  fixture.pingcode.items[0].description = "Make answer() return 42. Updated requirement details.";
  const resumed = await fixture.bridge.runOnce({ externalWrites: false });
  assert.deepEqual(resumed.errors, []);
  assert.equal(resumed.processed.length, 1);
  record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "locally_verified");
  assert.equal(record.runNumber, 2);
});

test("a per-item process lock prevents concurrent processing", async (t) => {
  const fixture = await createFixture({ behavior: "pass", maxAttempts: 1, externalWrites: false });
  t.after(() => fixture.cleanup());
  const lock = await acquireProcessLock(fixture.config.stateDir, "p1:req-1");
  assert.ok(lock);
  const blocked = await fixture.bridge.runOnce({ externalWrites: false });
  assert.equal(blocked.processed.length, 0);
  assert.equal(blocked.errors.length, 1);
  assert.match(blocked.errors[0].message, /another ai-bridge process is already working/);
  assert.equal(await fixture.stateStore.getItem("p1:req-1"), undefined);

  await lock.release();
  const resumed = await fixture.bridge.runOnce({ externalWrites: false });
  assert.deepEqual(resumed.errors, []);
  assert.equal(resumed.processed.length, 1);
  const record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "locally_verified");
  assert.equal(await pathExists(lock.lockPath), false);
});

test("plans can only be approved while awaiting approval", async (t) => {
  const fixture = await createFixture({ behavior: "pass", maxAttempts: 1, externalWrites: false });
  t.after(() => fixture.cleanup());
  const summary = await fixture.bridge.runOnce({ externalWrites: false });
  assert.deepEqual(summary.errors, []);
  await assert.rejects(
    () => fixture.bridge.approvePlan("REQ-1", { version: 1 }),
    /cannot be approved in phase "locally_verified"/
  );
});

test("workflow reuses an already-open merge request after an interrupted save", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.cleanup());
  fixture.codeup.existingMr = {
    id: "existing-9",
    url: "https://codeup.example/mr/existing-9",
    sourceBranch: "ai/REQ-1"
  };
  const summary = await fixture.bridge.runOnce({ externalWrites: true });
  assert.deepEqual(summary.errors, []);
  assert.equal(fixture.codeup.mergeRequests.length, 0);
  assert.equal(fixture.codeup.existingMr.id, "existing-9");
  const record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.mr.id, "existing-9");
  assert.equal(record.phase, "reported");
  assert.ok(record.events.some((entry) => entry.type === "merge_request_reused"));
});

test("handoff mode develops and tests locally without Codeup credentials, push, or MR", async (t) => {
  const fixture = await createFixture({
    codeup: false,
    createMergeRequest: false,
    pushBranch: false
  });
  t.after(() => fixture.cleanup());
  const summary = await fixture.bridge.runOnce({ externalWrites: true });
  assert.deepEqual(summary.errors, []);
  assert.equal(fixture.runner.planCalls, 1);
  assert.equal(fixture.runner.developCalls.length, 1);
  assert.deepEqual(fixture.pingcode.statusUpdates.map((entry) => entry.statusId), ["doing"]);
  assert.equal(fixture.pingcode.comments.length, 2);
  assert.match(fixture.pingcode.comments[0].content, /【分析问题】/);
  assert.match(fixture.pingcode.comments[0].content, /【制定方案】/);
  assert.match(fixture.pingcode.comments[0].content, /【确认执行】/);
  assert.match(fixture.pingcode.comments[1].content, /本地分支已准备，等待人工提交到 Codeup/);
  assert.equal(fixture.codeup.mergeRequests.length, 0);

  const record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "reported");
  assert.equal(record.pushed, false);
  assert.equal(record.mr, null);
  assert.ok(record.commit.sha);
  assert.equal(record.worktreeCleaned, true);

  const localBranch = await runCommand(
    "git",
    ["-C", fixture.project, "show-ref", "--verify", `refs/heads/${record.branch}`]
  );
  assert.equal(localBranch.ok, true);
  const remoteBranch = await runCommand(
    "git",
    ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${record.branch}`]
  );
  assert.equal(remoteBranch.ok, false);
});

test("workflow excludes configured low-priority items and matches assignee display names", async (t) => {
  const fixture = await createFixture({ externalWrites: false });
  t.after(() => fixture.cleanup());
  fixture.config.pingcode.projects[0].excludedPriorityIds = ["priority-low", "priority-lowest"];
  fixture.config.pingcode.projects[0].assigneeIds = ["huawei"];
  fixture.pingcode.items[0].assigneeId = "account-186";
  fixture.pingcode.items[0].assigneeName = "huawei";
  fixture.pingcode.items[0].assigneeAccountName = "account-186";
  fixture.pingcode.items[0].priorityId = "priority-low";
  fixture.pingcode.items[0].priorityName = "较低";

  const excluded = await fixture.bridge.runOnce({ externalWrites: false, dryRun: true });
  assert.equal(excluded.discovered, 1);
  assert.equal(excluded.candidates.length, 0);

  fixture.pingcode.items[0].priorityId = "priority-normal";
  fixture.pingcode.items[0].priorityName = "普通";
  const included = await fixture.bridge.runOnce({ externalWrites: false, dryRun: true });
  assert.equal(included.candidates.length, 1);
  assert.equal(included.candidates[0].code, "REQ-1");
});

test("workflow discovery filters work item types and active releases", async (t) => {
  const fixture = await createFixture({ externalWrites: false });
  t.after(() => fixture.cleanup());
  fixture.config.pingcode.projects[0].workItemTypeIds = ["story-type"];
  fixture.config.pingcode.projects[0].releaseStageTypes = ["in_progress"];
  fixture.pingcode.items[0].typeId = "story-type";
  fixture.pingcode.items[0].releaseIds = ["release-active"];
  fixture.pingcode.items[0].releases = [{ id: "release-active", name: "IWS_2026.0201.dl" }];
  fixture.pingcode.listReleases = async () => [
    { id: "release-active", name: "IWS_2026.0201.dl", stageType: "in_progress" },
    { id: "release-old", name: "IWS_2025_old", stageType: "published" }
  ];

  const first = await fixture.bridge.runOnce({ externalWrites: false, dryRun: true });
  assert.equal(first.discovered, 1);
  assert.equal(first.candidates.length, 1);

  fixture.pingcode.listReleases = async () => [
    { id: "release-active", name: "IWS_2026.0201.dl", stageType: "published" }
  ];
  const second = await fixture.bridge.runOnce({ externalWrites: false, dryRun: true });
  assert.equal(second.discovered, 0);

  fixture.pingcode.listReleases = async () => [
    { id: "release-active", name: "IWS_2026.0201.dl", stageType: "in_progress" }
  ];
  fixture.pingcode.items[0].typeId = "bug-type";
  const third = await fixture.bridge.runOnce({ externalWrites: false, dryRun: true });
  assert.equal(third.discovered, 0);
});

test("workflow routes repository and branch from description text", async (t) => {
  const fixture = await createFixture({ externalWrites: false });
  t.after(() => fixture.cleanup());
  fixture.config.pingcode.projects[0].workItemTypeIds = ["story"];
  fixture.config.pingcode.projects[0].releaseStageTypes = ["in_progress"];
  fixture.config.pingcode.projects[0].routingTextRequired = true;
  fixture.config.repositories.AdminWorkbench = {
    ...fixture.config.repositories.demo
  };
  fixture.pingcode.items[0].releaseIds = ["release-active"];
  fixture.pingcode.listReleases = async () => [
    { id: "release-active", name: "IWS_2026.0201.dl", stageType: "in_progress" }
  ];
  fixture.pingcode.items[0].description = [
    "【AI路由】",
    "AI已就绪：是",
    "代码库：AdminWorkbench",
    "功能模块：system-authority",
    "目标分支：main"
  ].join("\n");

  const discovered = await fixture.bridge.discover({});
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].repositoryName, "AdminWorkbench");
  assert.equal(discovered[0].targetBranch, "main");
  assert.equal(discovered[0].route.module, "system-authority");

  fixture.pingcode.items[0].description = [
    "【AI路由】",
    "AI已就绪：否",
    "代码库：iws-web"
  ].join("\n");
  const blocked = await fixture.bridge.discover({});
  assert.equal(blocked.length, 0);
});

test("terminal records do not rerun when updated into an excluded priority", async (t) => {
  const fixture = await createFixture({ externalWrites: false });
  t.after(() => fixture.cleanup());
  fixture.config.pingcode.projects[0].excludedPriorityIds = ["priority-low"];
  fixture.pingcode.items[0].priorityId = "priority-normal";
  const first = await fixture.bridge.runOnce({ externalWrites: false });
  assert.deepEqual(first.errors, []);
  let record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "locally_verified");

  fixture.pingcode.items[0].priorityId = "priority-low";
  fixture.pingcode.items[0].priorityName = "较低";
  const second = await fixture.bridge.runOnce({ externalWrites: false });
  assert.equal(second.discovered, 1);
  assert.equal(second.eligible, 0);
  assert.equal(second.processed.length, 0);
  record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "locally_verified");
});

test("type-specific status mapping drives working and handoff transitions", async (t) => {
  const fixture = await createFixture({
    codeup: false,
    createMergeRequest: false,
    pushBranch: false
  });
  t.after(() => fixture.cleanup());
  const project = fixture.config.pingcode.projects[0];
  project.workingStatusId = "";
  project.typeStatusMap = {
    story: {
      workingStatusId: "story-doing",
      handoffStatusId: "story-ready"
    }
  };
  const summary = await fixture.bridge.runOnce({ externalWrites: true });
  assert.deepEqual(summary.errors, []);
  assert.deepEqual(
    fixture.pingcode.statusUpdates.map((entry) => entry.statusId),
    ["story-doing", "story-ready"]
  );
});

test("plan approval gate pauses before development and resumes after approval", async (t) => {
  const fixture = await createFixture({
    externalWrites: false,
    requirePlanApproval: true
  });
  t.after(() => fixture.cleanup());
  const planned = await fixture.bridge.runOnce({ externalWrites: false });
  assert.deepEqual(planned.errors, []);
  assert.equal(planned.processed[0].phase, "awaiting_approval");
  assert.equal(fixture.runner.planCalls, 1);
  assert.equal(fixture.runner.developCalls.length, 0);
  assert.equal(fixture.pingcode.statusUpdates.length, 0);
  assert.equal(fixture.pingcode.comments.length, 0);
  let record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.planVersion, 1);
  assert.equal(record.planApproved, null);
  assert.equal(record.worktreeCleaned, true);

  const parked = await fixture.bridge.runOnce({ externalWrites: false });
  assert.equal(parked.eligible, 0);
  assert.equal(parked.processed.length, 0);

  record = await fixture.bridge.approvePlan("REQ-1", { version: 1 });
  assert.equal(record.phase, "plan_approved");
  assert.equal(record.planApproved.version, 1);
  assert.equal(record.planApproved.planHash, record.planHash);

  const executed = await fixture.bridge.runOnce({ externalWrites: false });
  assert.deepEqual(executed.errors, []);
  assert.equal(executed.processed[0].phase, "locally_verified");
  assert.equal(fixture.runner.planCalls, 1);
  assert.equal(fixture.runner.developCalls.length, 1);
  record = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(record.phase, "locally_verified");
  assert.ok(record.commit.sha);
});

test("plan revision versions history, invalidates approval, and posts versioned comments", async (t) => {
  const fixture = await createFixture({
    codeup: false,
    createMergeRequest: false,
    pushBranch: false,
    externalWrites: true,
    requirePlanApproval: true
  });
  t.after(() => fixture.cleanup());
  await fixture.bridge.runOnce({ externalWrites: true });
  assert.equal(fixture.pingcode.comments.length, 1);
  assert.match(fixture.pingcode.comments[0].content, /请审阅计划 v1/);
  assert.equal(fixture.pingcode.statusUpdates.length, 0);

  const revised = await fixture.bridge.revisePlan(
    "REQ-1",
    "Split the implementation and strengthen regression tests.",
    { externalWrites: true }
  );
  assert.equal(revised.planVersion, 2);
  assert.equal(revised.planHistory.length, 1);
  assert.equal(revised.planHistory[0].version, 1);
  assert.equal(revised.planApproved, null);
  assert.equal(revised.phase, "awaiting_approval");
  assert.match(revised.planFeedback, /Split the implementation/);
  assert.equal(revised.tasks[0].title, "Implement answer (revised)");
  assert.equal(fixture.runner.planContexts[1].previousPlan.tasks[0].title, "Implement answer");
  assert.match(fixture.runner.planContexts[1].feedback, /Split the implementation/);
  assert.equal(fixture.pingcode.comments.length, 2);
  assert.match(fixture.pingcode.comments[1].content, /请审阅计划 v2/);
  assert.match(fixture.pingcode.comments[1].content, /本次调整依据：/);

  await assert.rejects(
    () => fixture.bridge.approvePlan("REQ-1", { version: 1 }),
    /Plan version mismatch/
  );
  const approved = await fixture.bridge.approvePlan("REQ-1", { version: 2 });
  assert.equal(approved.phase, "plan_approved");
  assert.equal(approved.planApproved.version, 2);

  fixture.pingcode.items[0].title = "Changed requirement title";
  fixture.config.pingcode.projects[0].routingTextRequired = false;
  const discovered = await fixture.bridge.discover({ externalWrites: true });
  assert.equal(discovered[0].eligible, false);
  const invalidated = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(invalidated.phase, "awaiting_approval");
  assert.equal(invalidated.planApproved, null);
  assert.ok(invalidated.events.some((entry) => entry.type === "approval_invalidated"));
});

test("human-edited plans validate, increment versions, and require renewed approval", async (t) => {
  const fixture = await createFixture({
    externalWrites: false,
    requirePlanApproval: true
  });
  t.after(() => fixture.cleanup());
  await fixture.bridge.planItem("REQ-1", { externalWrites: false });
  const current = await fixture.stateStore.getItem("p1:req-1");
  const edited = structuredClone(current.plan);
  edited.tasks[0].title = "Human edited task";
  edited.tasks[0].acceptanceCriteria.push("Keep the public API unchanged");
  const updated = await fixture.bridge.importEditedPlan("REQ-1", edited, {
    externalWrites: false,
    feedback: "Narrowed scope"
  });
  assert.equal(updated.planVersion, 2);
  assert.equal(updated.planHistory.length, 1);
  assert.equal(updated.planSource, "human-edit");
  assert.equal(updated.phase, "awaiting_approval");
  assert.equal(updated.planApproved, null);
  assert.equal(updated.tasks[0].title, "Human edited task");
  await assert.rejects(
    () =>
      fixture.bridge.importEditedPlan(
        "REQ-1",
        { summary: "missing required fields" },
        {}
      ),
    /technicalApproach|tasks/
  );
  const approved = await fixture.bridge.approvePlan("REQ-1");
  assert.equal(approved.planApproved.version, 2);
});

test("plan revision after a failed development keeps the old worktree and starts a new one", async (t) => {
  const fixture = await createFixture({
    behavior: "retry",
    maxAttempts: 1,
    externalWrites: false,
    requirePlanApproval: true
  });
  t.after(() => fixture.cleanup());
  await fixture.bridge.planItem("REQ-1", { externalWrites: false });
  await fixture.bridge.approvePlan("REQ-1");
  const failed = await fixture.bridge.runOnce({ externalWrites: false });
  assert.equal(failed.errors.length, 1);
  const beforeRevision = await fixture.stateStore.getItem("p1:req-1");
  assert.equal(beforeRevision.phase, "needs_attention");
  assert.ok(beforeRevision.worktree);
  assert.equal(
    (await runCommand("git", ["-C", beforeRevision.worktree, "status", "--porcelain"])).ok,
    true
  );

  const revised = await fixture.bridge.revisePlan(
    "REQ-1",
    "Use the original behavior instead of changing it.",
    { externalWrites: false }
  );
  assert.equal(revised.phase, "awaiting_approval");
  assert.equal(revised.planVersion, 2);
  assert.equal(revised.runNumber, 2);
  assert.equal(revised.commit, null);
  assert.equal(revised.previousAttempts.length, 1);
  assert.equal(revised.previousAttempts[0].worktree, beforeRevision.worktree);
  assert.notEqual(revised.worktree, beforeRevision.worktree);
  assert.equal(revised.worktreeCleaned, true);
  assert.equal(await pathExists(revised.worktree), false);
  assert.equal(await pathExists(beforeRevision.worktree), true);
});

test("legacy plans render AGENTS sections without misclassifying mentioned files", () => {
  const comment = buildPlanComment({
    workItem: {
      code: "REQ-1",
      title: "Fix cursor jump",
      description: "Keep the cursor stable while typing."
    },
    plan: {
      summary: "The asynchronous decorator update overwrites newer editor state.",
      technicalApproach: "Commit editor state atomically and reject stale responses.",
      tasks: [
        {
          id: "T1",
          title: "Fix editor state",
          description:
            "修改 src/models/richEditor.js。新增 reducer 保存最新 EditorState，并更新 src/pages/RichEditInput.js。",
          acceptanceCriteria: ["Cursor remains stable"],
          testPlan: [
            "新增 src/models/richEditor.test.js 覆盖乱序响应。",
            "mock src/services/spellCheck.ts 为可控 Promise。",
            "扩展 src/pages/RichEditInput.test.js 覆盖中文输入。"
          ]
        }
      ],
      risks: ["No browser E2E runner"]
    },
    tasks: null,
    version: 2,
    planHashValue: "0123456789abcdef"
  });

  assert.match(comment, /^【分析问题】/);
  assert.match(comment, /【制定方案】/);
  assert.match(comment, /【确认执行】/);
  const fileChanges = comment.slice(
    comment.indexOf("变更文件："),
    comment.indexOf("兼容性影响：")
  );
  assert.match(fileChanges, /新增文件：\n- src\/models\/richEditor\.test\.js/);
  assert.match(fileChanges, /修改文件：[\s\S]*- src\/models\/richEditor\.js/);
  assert.match(fileChanges, /修改文件：[\s\S]*- src\/pages\/RichEditInput\.test\.js/);
  assert.doesNotMatch(fileChanges, /src\/services\/spellCheck\.ts/);
});

test("long plan comments are split into bounded PingCode-safe parts", async (t) => {
  const longChinese = "中文输入法光标与选区回归验证。".repeat(500);
  const chunks = splitCommentParts(`### 计划\n\n${longChinese}`);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 1500));
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 2800));
  assert.equal(chunks.join("").replace(/\n/g, ""), `### 计划${longChinese}`);

  const fixture = await createFixture({
    externalWrites: false,
    requirePlanApproval: true
  });
  t.after(() => fixture.cleanup());
  await fixture.bridge.planItem("REQ-1", { externalWrites: false });
  const record = await fixture.stateStore.getItem("p1:req-1");
  const edited = structuredClone(record.plan);
  edited.technicalApproach = longChinese;
  edited.tasks[0].description = longChinese;
  const updated = await fixture.bridge.importEditedPlan("REQ-1", edited, {
    externalWrites: true,
    feedback: "Stress test long comment splitting"
  });
  assert.ok(fixture.pingcode.comments.length > 1);
  assert.equal(updated.external.planCommentParts, fixture.pingcode.comments.length);
  assert.match(fixture.pingcode.comments[0].content, /第 1\//);
  assert.ok(
    fixture.pingcode.comments.every((entry) => Buffer.byteLength(entry.content, "utf8") < 3500)
  );
});

test("plan comments republish when the comment format version changes", async (t) => {
  const fixture = await createFixture({
    externalWrites: true,
    requirePlanApproval: true
  });
  t.after(() => fixture.cleanup());

  const planned = await fixture.bridge.planItem("REQ-1", { externalWrites: true });
  assert.equal(planned.external.planCommentVersion, 1);
  assert.equal(planned.external.planCommentFormatVersion, PLAN_COMMENT_FORMAT_VERSION);
  assert.equal(fixture.pingcode.comments.length, 1);
  assert.match(fixture.pingcode.comments[0].content, /【分析问题】/);

  await fixture.stateStore.updateItem("p1:req-1", (current) => ({
    external: {
      ...(current.external || {}),
      planCommentFormatVersion: 0
    }
  }));
  const refreshed = await fixture.bridge.planItem("REQ-1", { externalWrites: true });
  assert.equal(refreshed.external.planCommentFormatVersion, PLAN_COMMENT_FORMAT_VERSION);
  assert.equal(fixture.pingcode.comments.length, 2);
  assert.match(fixture.pingcode.comments[1].content, /【制定方案】/);
  assert.match(fixture.pingcode.comments[1].content, /【确认执行】/);
});

test("failure notifications use the AGENTS execution-report format", async (t) => {
  const fixture = await createFixture({
    behavior: "pass",
    maxAttempts: 1,
    externalWrites: true,
    requirePlanApproval: false
  });
  t.after(() => fixture.cleanup());
  fixture.runner.alwaysFail = true;

  const summary = await fixture.bridge.runOnce({ externalWrites: true });
  assert.equal(summary.errors.length, 1);
  assert.equal(fixture.pingcode.comments.length, 2);
  const failureComment = fixture.pingcode.comments[1].content;
  assert.match(failureComment, /【执行方案】/);
  assert.match(failureComment, /已完成：/);
  assert.match(failureComment, /修改文件：/);
  assert.match(failureComment, /验证结果：\n- 失败/);
  assert.match(failureComment, /原因：/);
});
