import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { runCommand, assertCommand } from "./process.js";
import { StateStore } from "./state.js";
import { Bridge } from "./workflow.js";

async function command(commandName, args, cwd, env) {
  const result = await runCommand(commandName, args, { cwd, env, timeoutMs: 60000 });
  assertCommand(result, commandName);
  return result.stdout.trim();
}

class FakePingCode {
  constructor() {
    this.statusUpdates = [];
    this.comments = [];
    this.items = [
      {
        id: "demo-requirement-1",
        code: "DEMO-1",
        projectId: "demo-project",
        projectName: "Demo",
        title: "Return the configured answer",
        description: "Provide an answer() function that returns 42 and cover it with an automated test.",
        statusId: "ready",
        statusName: "Ready",
        typeId: "story",
        typeName: "Story",
        assigneeId: "demo-user",
        assigneeName: "Demo User",
        priorityId: "high",
        priorityName: "High",
        url: "https://pingcode.com/demo/DEMO-1"
      }
    ];
  }

  async listWorkItems(project) {
    return this.items.map((item) => ({ ...item, projectId: String(project.id), projectName: project.name }));
  }

  async updateStatus(project, itemId, statusId) {
    this.statusUpdates.push({ projectId: project.id, itemId, statusId });
    const item = this.items.find((entry) => entry.id === itemId);
    if (item) {
      item.statusId = statusId;
      item.statusName = statusId;
    }
    return { id: itemId, state_id: statusId };
  }

  async createComment(project, itemId, content) {
    this.comments.push({ projectId: project.id, itemId, content });
    return { id: `comment-${this.comments.length}` };
  }
}

class FakeCodeup {
  constructor() {
    this.mergeRequests = [];
  }

  async createMergeRequest(repository, input) {
    const mr = {
      id: String(this.mergeRequests.length + 1),
      url: `https://codeup.aliyun.com/demo/${repository.codeupRepositoryId}/merge_request/${this.mergeRequests.length + 1}`,
      ...input
    };
    this.mergeRequests.push(mr);
    return mr;
  }
}

class DemoRunner {
  async plan() {
    return {
      summary: "Add answer() returning 42 and verify it with the test suite.",
      technicalApproach: "Create a small CommonJS module and assert its return value in test.js.",
      analysis: {
        requirementUnderstanding: "Provide answer() returning 42 and cover it with an automated test.",
        searchedScope: ["package.json", "index.js", "test.js"],
        problemAnalysis: "The demo repository test requires ./index.js, but no module exporting answer() exists.",
        rootCause: "现象：require('./index.js') 失败。原因：index.js 尚未实现 answer()。证据：初始仓库存在 test.js，但没有 index.js。",
        additionalIssues: []
      },
      solution: {
        overallApproach: "Implement the minimal CommonJS module and keep the existing test command as the verification gate.",
        fileChanges: {
          added: [{ path: "index.js", purpose: "Export answer() returning 42." }],
          modified: [{ path: "test.js", changes: "Assert that answer() returns 42." }],
          deleted: []
        },
        compatibilityImpact: [
          "不涉及浏览器 API 或前端框架变更。",
          "保持 Node.js CommonJS 兼容，不新增依赖或类型风险。"
        ],
        risks: []
      },
      tasks: [
        {
          id: "T1",
          title: "Implement answer()",
          description: "Export a function returning 42.",
          acceptanceCriteria: ["answer() returns 42"],
          testPlan: ["Call answer() from test.js"]
        },
        {
          id: "T2",
          title: "Add regression test",
          description: "Cover the answer function in the repository test suite.",
          acceptanceCriteria: ["npm test passes", "Test fails if the answer changes"],
          testPlan: ["Run npm test"]
        }
      ],
      risks: []
    };
  }

  async develop({ repository }) {
    await writeFile(
      path.join(repository.path, "index.js"),
      "'use strict';\n\nfunction answer() {\n  return 42;\n}\n\nmodule.exports = { answer };\n",
      "utf8"
    );
    await writeFile(
      path.join(repository.path, "test.js"),
      [
        "'use strict';",
        "",
        "const assert = require('node:assert/strict');",
        "const { answer } = require('./index.js');",
        "",
        "assert.equal(answer(), 42);",
        "console.log('answer() test passed');",
        ""
      ].join("\n"),
      "utf8"
    );
    return {
      status: "implemented",
      summary: "Implemented answer() and added an automated assertion.",
      changes: [
        { path: "index.js", description: "Added answer() returning 42." },
        { path: "test.js", description: "Added test coverage for answer()." }
      ],
      tests: [{ command: "npm test", status: "passed", notes: "Verified locally." }],
      risks: [],
      blockers: []
    };
  }
}

export async function runDemo(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-demo-"));
  const includeCodeup = Boolean(options.includeCodeup);
  try {
    const remote = path.join(root, "remote.git");
    const seed = path.join(root, "seed");
    const project = path.join(root, "project");
    await mkdir(seed, { recursive: true });
    await command("git", ["init", "--bare", "--initial-branch=main", remote], root);
    await command("git", ["init", "--initial-branch=main"], seed);
    await command("git", ["config", "user.name", "AI Bridge Demo"], seed);
    await command("git", ["config", "user.email", "ai-bridge@example.invalid"], seed);
    await command("git", ["config", "commit.gpgsign", "false"], seed);
    await writeFile(
      path.join(seed, "package.json"),
      JSON.stringify(
        {
          name: "ai-bridge-demo-project",
          private: true,
          scripts: { test: "node test.js" }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(seed, "test.js"),
      "require('./index.js');\n",
      "utf8"
    );
    await writeFile(path.join(seed, ".gitignore"), "node_modules/\n", "utf8");
    await command("git", ["add", "-A"], seed);
    await command("git", ["commit", "-m", "chore: initialize demo project"], seed);
    await command("git", ["remote", "add", "origin", remote], seed);
    await command("git", ["push", "--set-upstream", "origin", "main"], seed);
    await command("git", ["clone", remote, project], root);
    await command("git", ["config", "user.name", "AI Bridge Demo"], project);
    await command("git", ["config", "user.email", "ai-bridge@example.invalid"], project);
    await command("git", ["config", "commit.gpgsign", "false"], project);

    const rawConfig = {
      stateDir: path.join(root, "state"),
      pingcode: {
        baseUrl: "https://pingcode.invalid",
        auth: { accessToken: "demo-token" },
        projects: [
          {
            id: "demo-project",
            name: "Demo",
            repository: "demo",
            triggerStatuses: ["Ready"],
            workingStatusId: "doing",
            reviewStatusId: "review"
          }
        ]
      },
      ...(includeCodeup
        ? {
            codeup: {
              endpoint: "devops.invalid",
              accessKeyId: "demo-key",
              accessKeySecret: "demo-secret",
              organizationId: "demo-org"
            }
          }
        : {}),
      repositories: {
        demo: {
          path: project,
          baseBranch: "main",
          remote: "origin",
          ...(includeCodeup ? { codeupRepositoryId: "123", codeupProjectId: 123 } : {}),
          verifyCommands: [{ name: "tests", command: "npm test" }]
        }
      },
      workflow: {
        externalWrites: true,
        requirePlanApproval: false,
        requireTests: true,
        maxAttempts: 2,
        maxItemsPerCycle: 1,
        createMergeRequest: includeCodeup,
        pushBranch: includeCodeup,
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
    const stateStore = new StateStore(config.stateDir);
    const logger = createLogger({ level: "silent" });
    const bridge = new Bridge(config, {
      pingcode,
      codeup,
      runner: new DemoRunner(),
      stateStore,
      logger
    });
    const summary = await bridge.runOnce({ externalWrites: true });
    if (summary.errors.length) {
      throw new Error(`Demo workflow failed: ${JSON.stringify(summary.errors, null, 2)}`);
    }
    if (summary.processed.length !== 1 || summary.processed[0].phase !== "reported") {
      throw new Error("Demo workflow did not reach the reported phase");
    }
    const record = await stateStore.getItem(summary.processed[0].key);
    if (!record.commit?.sha || !record.worktreeCleaned) {
      throw new Error("Demo workflow did not commit and clean up its worktree");
    }
    if (
      pingcode.comments.length !== 2 ||
      !pingcode.comments[0]?.content.includes("【分析问题】") ||
      !pingcode.comments[0]?.content.includes("【制定方案】") ||
      !pingcode.comments[0]?.content.includes("【确认执行】") ||
      !pingcode.comments[1]?.content.includes("【执行方案】") ||
      !pingcode.comments[1]?.content.includes("验证结果：")
    ) {
      throw new Error("Demo workflow did not post plan and delivery comments");
    }
    const remoteBranchRef = `refs/heads/${record.branch}`;
    const branchCheck = await runCommand("git", ["--git-dir", remote, "show-ref", "--verify", remoteBranchRef]);
    if (includeCodeup) {
      if (!record.mr?.url) {
        throw new Error("Optional Codeup demo did not create a merge request");
      }
      if (pingcode.statusUpdates.map((entry) => entry.statusId).join(",") !== "doing,review") {
        throw new Error("Optional Codeup demo did not apply PingCode status transitions");
      }
      if (codeup.mergeRequests.length !== 1) {
        throw new Error("Optional Codeup demo did not create exactly one merge request");
      }
      if (!branchCheck.ok) {
        throw new Error("Optional Codeup demo branch was not pushed to the simulated remote");
      }
    } else {
      if (record.mr || record.pushed) {
        throw new Error("Default demo unexpectedly pushed a branch or created a merge request");
      }
      if (pingcode.statusUpdates.map((entry) => entry.statusId).join(",") !== "doing") {
        throw new Error("Default demo applied an unexpected PingCode status transition");
      }
      if (codeup.mergeRequests.length !== 0 || branchCheck.ok) {
        throw new Error("Default demo unexpectedly touched Codeup");
      }
      if (!pingcode.comments[1]?.content.includes("本地分支已准备，等待人工提交到 Codeup")) {
        throw new Error("Default demo comment did not describe local handoff");
      }
      const localBranch = await runCommand(
        "git",
        ["-C", project, "show-ref", "--verify", `refs/heads/${record.branch}`]
      );
      if (!localBranch.ok) {
        throw new Error("Default demo did not retain the local handoff branch");
      }
    }
    return {
      root,
      kept: Boolean(options.keep),
      mode: includeCodeup ? "codeup" : "local-handoff",
      workItem: "DEMO-1",
      branch: record.branch,
      commit: record.commit.sha,
      mergeRequest: record.mr,
      comments: pingcode.comments.length,
      statusTransitions: pingcode.statusUpdates.map((entry) => entry.statusId),
      verification: record.lastVerification?.results.map((entry) => ({
        command: entry.command,
        ok: entry.ok
      }))
    };
  } finally {
    if (!options.keep) {
      await rm(root, { recursive: true, force: true });
    }
  }
}
