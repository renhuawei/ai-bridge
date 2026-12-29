import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ClaudeRunner,
  buildDevelopmentPrompt,
  buildPlanPrompt,
  parseAgentJson,
  parseClaudeEnvelope,
  validateDevelopment,
  validatePlan
} from "../src/agent.js";

const validPlan = {
  summary: "Add feature",
  technicalApproach: "Update module and tests",
  analysis: {
    requirementUnderstanding: "Expose a feature that returns the expected value.",
    searchedScope: ["index.js", "test.js"],
    problemAnalysis: "The current implementation returns an incorrect value.",
    rootCause: "现象：结果不符合预期。原因：实现仍返回旧值。证据：现有测试与 index.js 实现不一致。",
    additionalIssues: []
  },
  solution: {
    overallApproach: "Update index.js and extend tests without changing the public API.",
    fileChanges: {
      added: [],
      modified: [{ path: "index.js", changes: "Return the expected value." }],
      deleted: []
    },
    compatibilityImpact: ["保持现有 Node.js 与公共 API 兼容，不新增 any。"],
    risks: []
  },
  tasks: [
    {
      id: "T1",
      title: "Implement",
      description: "Add the feature",
      acceptanceCriteria: ["Feature works"],
      testPlan: ["Run tests"]
    }
  ],
  risks: []
};

const validDevelopment = {
  status: "implemented",
  summary: "Done",
  changes: [{ path: "index.js", description: "Changed behavior" }],
  tests: [{ command: "npm test", status: "passed", notes: "" }],
  risks: [],
  blockers: []
};

test("parseAgentJson accepts plain and fenced JSON", () => {
  assert.deepEqual(parseAgentJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseAgentJson('Result:\n```json\n{"a":2}\n```'), { a: 2 });
  assert.throws(() => parseAgentJson("not json"), /not valid JSON/);
});

test("parseClaudeEnvelope finds the JSON result envelope in stdout", () => {
  const single = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    structured_output: { summary: "ok" }
  });
  assert.equal(parseClaudeEnvelope(single).structured_output.summary, "ok");
  assert.equal(parseClaudeEnvelope(`noise line\n${single}\n`).subtype, "success");
  assert.equal(parseClaudeEnvelope("not json"), null);
  assert.equal(parseClaudeEnvelope(""), null);
});

test("agent response validators reject incomplete structured output", () => {
  assert.equal(validatePlan(validPlan), validPlan);
  assert.equal(validateDevelopment(validDevelopment), validDevelopment);
  assert.throws(
    () => validatePlan({ ...validPlan, tasks: [] }),
    /non-empty array/
  );
  assert.throws(
    () =>
      validatePlan({
        ...validPlan,
        analysis: { ...validPlan.analysis, searchedScope: [] }
      }),
    /at least 1/
  );
  assert.throws(
    () =>
      validatePlan({
        ...validPlan,
        solution: {
          ...validPlan.solution,
          fileChanges: { ...validPlan.solution.fileChanges, modified: [{ path: "index.js" }] }
        }
      }),
    /solution\.fileChanges\.modified\[0\]\.changes/
  );
  assert.throws(
    () =>
      validatePlan({
        ...validPlan,
        technicalApproach: "pending",
        tasks: [{ ...validPlan.tasks[0], testPlan: ["pending"] }]
      }),
    /too short|placeholder|actionable/
  );
  assert.throws(
    () =>
      validatePlan({
        ...validPlan,
        tasks: [{ ...validPlan.tasks[0], testPlan: [] }]
      }),
    /at least 1/
  );
  assert.throws(
    () => validateDevelopment({ ...validDevelopment, status: "maybe" }),
    /must be "implemented" or "blocked"/
  );
});

test("plan prompt requires repository-grounded AGENTS analysis and solution fields", () => {
  const prompt = buildPlanPrompt({
    workItem: {
      id: "1",
      code: "REQ-1",
      title: "Fix output",
      description: "Must equal 42",
      projectId: "p1"
    },
    repository: {
      path: "/tmp/repo",
      baseBranch: "main",
      instructions: "Follow repository AGENTS.md."
    },
    repositoryName: "demo"
  });
  assert.match(prompt, /Follow repository AGENTS\.md/);
  assert.match(prompt, /analysis: requirementUnderstanding/);
  assert.match(prompt, /solution: overallApproach/);
  assert.match(prompt, /现象、原因、证据/);
  assert.match(prompt, /framework, runtime, browser, and type-safety impact/);
});

test("development prompt includes previous failures and repository rules", () => {
  const prompt = buildDevelopmentPrompt({
    workItem: {
      id: "1",
      code: "REQ-1",
      title: "Fix output",
      description: "Must equal 42",
      projectId: "p1"
    },
    plan: validPlan,
    repository: {
      path: "/tmp/worktree",
      baseBranch: "main",
      instructions: "Do not edit generated files.",
      verifyCommands: ["npm test"]
    },
    repositoryName: "demo",
    previousFailure: "AssertionError: expected 0 to equal 42",
    attempt: 2,
    maxAttempts: 2
  });
  assert.match(prompt, /attempt 2 of 2/);
  assert.match(prompt, /Do not edit generated files/);
  assert.match(prompt, /AssertionError: expected 0 to equal 42/);
  assert.match(prompt, /1\. npm test/);
});

test("ClaudeRunner invokes the configured CLI and reads the structured result", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-runner-"));
  try {
    const fakeClaude = path.join(root, "fake-claude.mjs");
    await writeFile(
      fakeClaude,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf("--json-schema") + 1]);
if (schema.$schema) {
  throw new Error("schema must not declare a draft URL");
}
const input = readFileSync(0, "utf8");
writeFileSync(path.join(process.cwd(), "received-prompt.txt"), input);
writeFileSync(path.join(process.cwd(), "received-args.json"), JSON.stringify(args));
const structured = schema.properties && schema.properties.technicalApproach
  ? ${JSON.stringify(validPlan)}
  : ${JSON.stringify(validDevelopment)};
process.stdout.write(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "",
  session_id: "test-session",
  structured_output: structured
}) + "\\n");
process.stderr.write("fake claude stderr line\\n");
`,
      "utf8"
    );
    await chmod(fakeClaude, 0o755);
    const runner = new ClaudeRunner({
      runner: {
        type: "claude",
        command: fakeClaude,
        model: "sonnet",
        effort: "high",
        timeoutMs: 15000,
        maxTurns: 50,
        maxBudgetUsd: 2,
        extraArgs: ["--test-extra"]
      }
    });
    const outputDir = path.join(root, "output");
    const repository = { path: root, baseBranch: "main", verifyCommands: ["npm test"] };
    const workItem = {
      id: "1",
      code: "REQ-1",
      title: "Add feature",
      description: "Description",
      projectId: "p1"
    };
    const plan = await runner.plan({
      workItem,
      repository,
      repositoryName: "demo",
      outputDir,
      timeoutMs: 15000
    });
    assert.equal(plan.summary, "Add feature");
    const planArgs = JSON.parse(await readFile(path.join(root, "received-args.json"), "utf8"));
    assert.ok(planArgs.includes("--print"));
    assert.equal(planArgs[planArgs.indexOf("--output-format") + 1], "json");
    assert.equal(planArgs[planArgs.indexOf("--tools") + 1], "Read,Glob,Grep");
    assert.equal(planArgs[planArgs.indexOf("--model") + 1], "sonnet");
    assert.equal(planArgs[planArgs.indexOf("--effort") + 1], "high");
    assert.equal(planArgs[planArgs.indexOf("--permission-prompts") + 1], "none");
    assert.ok(planArgs.includes("--no-session-persistence"));
    assert.ok(planArgs.includes("--strict-mcp-config"));
    assert.ok(planArgs.includes("--test-extra"));
    assert.equal(planArgs[planArgs.indexOf("--max-turns") + 1], "50");
    assert.equal(planArgs[planArgs.indexOf("--max-budget-usd") + 1], "2");
    assert.ok(!planArgs.includes("--permission-mode"));
    assert.ok(!planArgs.includes("--settings"));

    const development = await runner.develop({
      workItem,
      plan,
      repository,
      repositoryName: "demo",
      previousFailure: "old failure",
      attempt: 1,
      maxAttempts: 2,
      outputDir,
      timeoutMs: 15000
    });
    assert.equal(development.status, "implemented");
    const developArgs = JSON.parse(await readFile(path.join(root, "received-args.json"), "utf8"));
    assert.equal(developArgs[developArgs.indexOf("--permission-mode") + 1], "acceptEdits");
    assert.equal(developArgs[developArgs.indexOf("--allowedTools") + 1], "Bash");
    assert.equal(
      developArgs[developArgs.indexOf("--tools") + 1],
      "Bash,Read,Edit,Write,Glob,Grep"
    );
    const settings = JSON.parse(developArgs[developArgs.indexOf("--settings") + 1]);
    assert.equal(settings.sandbox.enabled, true);
    assert.equal(settings.sandbox.allowUnsandboxedCommands, false);

    const noSandbox = new ClaudeRunner({
      runner: { command: fakeClaude, model: "", effort: "", timeoutMs: 15000, sandbox: false }
    });
    await noSandbox.develop({
      workItem,
      plan,
      repository,
      repositoryName: "demo",
      previousFailure: "old failure",
      attempt: 2,
      maxAttempts: 2,
      outputDir,
      timeoutMs: 15000
    });
    const noSandboxArgs = JSON.parse(await readFile(path.join(root, "received-args.json"), "utf8"));
    assert.ok(!noSandboxArgs.includes("--settings"));

    const receivedPrompt = await readFile(path.join(root, "received-prompt.txt"), "utf8");
    assert.match(receivedPrompt, /REQ-1/);
    assert.match(receivedPrompt, /old failure/);
    const log = await readFile(path.join(outputDir, "develop-attempt-1.log"), "utf8");
    assert.match(log, /fake claude stderr line/);
    const result = JSON.parse(
      await readFile(path.join(outputDir, "develop-attempt-1.result.json"), "utf8")
    );
    assert.equal(result.status, "implemented");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ClaudeRunner surfaces error envelopes and missing structured output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-runner-error-"));
  try {
    const fakeClaude = path.join(root, "fake-claude-error.mjs");
    await writeFile(
      fakeClaude,
      `#!/usr/bin/env node
import { readFileSync } from "node:fs";
readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({
  type: "result",
  subtype: "error_max_structured_output_retries",
  is_error: true,
  result: "could not satisfy the schema",
  errors: ["validation failed"]
}) + "\\n");
process.exit(1);
`,
      "utf8"
    );
    await chmod(fakeClaude, 0o755);
    const runner = new ClaudeRunner({
      runner: { command: fakeClaude, model: "", effort: "", timeoutMs: 15000 }
    });
    await assert.rejects(
      () =>
        runner.plan({
          workItem: { id: "1", code: "REQ-1", title: "Add feature", description: "Description" },
          repository: { path: root, baseBranch: "main" },
          repositoryName: "demo",
          outputDir: path.join(root, "out"),
          timeoutMs: 15000
        }),
      /Claude plan failed with code 1[\s\S]*error_max_structured_output_retries[\s\S]*could not satisfy the schema/
    );

    const softErrorClaude = path.join(root, "fake-claude-soft-error.mjs");
    await writeFile(
      softErrorClaude,
      `#!/usr/bin/env node
import { readFileSync } from "node:fs";
readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: true,
  result: "credit balance is too low"
}) + "\\n");
`,
      "utf8"
    );
    await chmod(softErrorClaude, 0o755);
    const softRunner = new ClaudeRunner({
      runner: { command: softErrorClaude, model: "", effort: "", timeoutMs: 15000 }
    });
    await assert.rejects(
      () =>
        softRunner.develop({
          workItem: { id: "1", code: "REQ-1", title: "Add feature", description: "Description" },
          plan: validPlan,
          repository: { path: root, baseBranch: "main", verifyCommands: [] },
          repositoryName: "demo",
          attempt: 1,
          maxAttempts: 2,
          outputDir: path.join(root, "out"),
          timeoutMs: 15000
        }),
      /Claude develop-attempt-1 reported an error \(success\)[\s\S]*credit balance is too low/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
