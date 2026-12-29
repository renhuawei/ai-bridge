import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { loadConfig, writeExampleConfig } from "./config.js";
import { runDemo } from "./demo.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { createLogger } from "./logger.js";
import { createRuntime } from "./runtime.js";
import { PingCodeClient } from "./pingcode.js";
import {
  configurePingCodeProject,
  inspectPingCodeProject,
  writeConfigFile
} from "./pingcode-onboarding.js";
import { StateStore } from "./state.js";
import { findRecordByItemSelector, planHash } from "./workflow.js";
import { SPEC_FILES, specDirFor } from "./spec.js";
import { expandHome, redactSecrets } from "./utils.js";
import { runCommand } from "./process.js";

export const VERSION = "0.1.0";

const VALUE_FLAGS = new Set([
  "config",
  "repository",
  "base-branch",
  "item",
  "limit",
  "interval",
  "log-level",
  "project",
  "requirement-type",
  "trigger",
  "working",
  "attention",
  "assignee",
  "exclude-priority",
  "feedback",
  "feedback-file",
  "file",
  "plan-version"
]);

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "force",
  "retry",
  "dry-run",
  "watch",
  "external-writes",
  "no-external-writes",
  "keep",
  "codeup",
  "write",
  "prune-placeholders"
]);

export function parseArgs(argv) {
  const options = { _: [] };
  let command = "";
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "-v") {
      options.version = true;
      continue;
    }
    if (argument.startsWith("--")) {
      const equals = argument.indexOf("=");
      const name = argument.slice(2, equals === -1 ? undefined : equals);
      if (VALUE_FLAGS.has(name)) {
        const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
        if (value === undefined || value.startsWith("--")) {
          throw new Error(`Flag --${name} requires a value`);
        }
        options[name] = value;
        continue;
      }
      if (BOOLEAN_FLAGS.has(name)) {
        options[name] = true;
        continue;
      }
      throw new Error(`Unknown flag: --${name}`);
    }
    if (!command) {
      command = argument;
    } else {
      options._.push(argument);
    }
  }
  return { command, options };
}

function usage() {
  return `ai-bridge ${VERSION}

PingCode 需求 -> AI 计划/开发/测试 -> 本地分支交付（可选 PingCode 回写）

用法:
  ai-bridge init [--repository PATH] [--base-branch BRANCH] [--force]
  ai-bridge pingcode test [--config FILE] [--json]
  ai-bridge pingcode projects [--config FILE] [--json]
  ai-bridge pingcode inspect --project ID_OR_NAME [--config FILE] [--json]
  ai-bridge pingcode configure --project ID_OR_NAME --repository REPO
                --requirement-type ID_OR_NAME
                --trigger STATUS_1,STATUS_2 --working STATUS
                [--attention STATUS] [--assignee ID_1,ID_2]
                [--exclude-priority LOWEST,LOW]
                [--prune-placeholders] [--write] [--config FILE]
  ai-bridge plan ID_OR_CODE [--config FILE] [--external-writes]
  ai-bridge plan show ID_OR_CODE [--plan-version N] [--json] [--config FILE]
  ai-bridge plan revise ID_OR_CODE (--feedback TEXT | --feedback-file FILE)
                [--external-writes] [--config FILE]
  ai-bridge plan edit ID_OR_CODE [--file PLAN_JSON] [--external-writes]
  ai-bridge plan approve ID_OR_CODE [--plan-version N] [--config FILE]
  ai-bridge doctor [--config FILE] [--json]
  ai-bridge sync [--config FILE] [--item ID_OR_CODE]
  ai-bridge run [--config FILE] [--item ID_OR_CODE] [--limit N]
                [--dry-run] [--force] [--retry] [--no-external-writes]
  ai-bridge run --watch [--interval MS] [--config FILE]
  ai-bridge status [--config FILE] [--json]
  ai-bridge demo [--keep] [--codeup]

关键环境变量:
  PINGCODE_ACCESS_TOKEN
  PINGCODE_CLIENT_ID / PINGCODE_CLIENT_SECRET
  ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN（Claude CLI 认证；已用 claude 登录过时可省略）
  ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET / ALIYUN_ORGANIZATION_ID（仅在启用 Codeup 自动推送/MR 时需要）
  AI_BRIDGE_CONFIG (可选，默认 ai-bridge.config.json)
  AI_BRIDGE_LOG_LEVEL (debug|info|warn|error|silent)

安全默认:
  默认只生成可人工检查的本地分支、提交与验证结果。
  配置示例关闭 externalWrites 时不回写 PingCode；Codeup 自动推送和 MR 默认关闭。
`;
}

async function detectBaseBranch(repositoryPath) {
  const remoteHead = await runCommand(
    "git",
    ["-C", repositoryPath, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    { timeoutMs: 5000 }
  );
  if (remoteHead.ok) {
    return remoteHead.stdout.trim().replace(/^origin\//, "");
  }
  const current = await runCommand(
    "git",
    ["-C", repositoryPath, "branch", "--show-current"],
    { timeoutMs: 5000 }
  );
  if (current.ok && current.stdout.trim()) {
    return current.stdout.trim();
  }
  return "main";
}

async function handleInit(options) {
  const configPath = path.resolve(expandHome(options.config || "ai-bridge.config.json"));
  const repositoryPath = path.resolve(expandHome(options.repository || process.cwd()));
  const baseBranch = options["base-branch"] || await detectBaseBranch(repositoryPath);
  await writeExampleConfig(configPath, {
    repositoryPath,
    baseBranch,
    force: Boolean(options.force)
  });
  process.stdout.write(`Created ${configPath}\n`);
  process.stdout.write(`Repository: ${repositoryPath} (base branch: ${baseBranch})\n`);
  process.stdout.write("Next: set PingCode credentials and run ai-bridge pingcode test.\n");
}

function formatReference(reference) {
  const identifier = reference.identifier ? `, identifier=${reference.identifier}` : "";
  return `${reference.name} (id=${reference.id}${identifier})`;
}

async function handlePingCode(options, configPath) {
  const subcommand = options._[0] || "test";
  const config = await loadConfig(configPath);
  const client = new PingCodeClient(config);

  if (subcommand === "test") {
    const projects = await client.listProjects({ pageSize: 100, maxPages: 20 });
    let currentUser = null;
    let accountWarning = "";
    try {
      currentUser = await client.getCurrentUser();
    } catch (error) {
      accountWarning = "Current user profile is unavailable; project access is still valid.";
    }
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, currentUser, projectCount: projects.length, projects }, null, 2)}\n`
      );
    } else {
      process.stdout.write(`PingCode connection OK: authenticated and listed ${projects.length} project(s).\n`);
      if (currentUser) {
        process.stdout.write(`Current user: ${formatReference(currentUser)}\n`);
      } else if (accountWarning) {
        process.stdout.write(`${accountWarning}\n`);
      }
      process.stdout.write(`Environment file: ${config.__envFile}${config.__envFileLoaded ? " (loaded)" : " (not found)"}\n`);
    }
    return;
  }

  if (subcommand === "projects") {
    const projects = await client.listProjects({ pageSize: 100, maxPages: 20 });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(projects, null, 2)}\n`);
      return;
    }
    if (!projects.length) {
      process.stdout.write("No visible PingCode projects.\n");
      return;
    }
    for (const project of projects) {
      process.stdout.write(`- ${formatReference(project)}\n`);
    }
    return;
  }

  if (subcommand === "inspect") {
    if (!options.project) {
      throw new Error("pingcode inspect requires --project ID_OR_NAME");
    }
    const inspection = await inspectPingCodeProject(client, options.project);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`);
      return;
    }
    process.stdout.write(`Project: ${formatReference(inspection.project)}\n`);
    for (const type of inspection.types) {
      process.stdout.write(`\nWork item type: ${formatReference(type)}\n`);
      for (const state of type.states) {
        const stateType = state.type ? ` [${state.type}]` : "";
        process.stdout.write(`  - ${formatReference(state)}${stateType}\n`);
      }
    }
    return;
  }

  if (subcommand === "configure") {
    const rawConfig = JSON.parse(await readFile(config.__configPath, "utf8"));
    const result = await configurePingCodeProject(client, rawConfig, {
      project: options.project,
      repository: options.repository,
      requirementType: options["requirement-type"],
      trigger: options.trigger,
      working: options.working,
      attention: options.attention,
      assignee: options.assignee,
      excludePriority: options["exclude-priority"],
      prunePlaceholders: Boolean(options["prune-placeholders"])
    });
    process.stdout.write(`Project: ${formatReference(result.discovery.project)} -> repository ${result.entry.repository}\n`);
    process.stdout.write(`Requirement type: ${formatReference(result.mapping.requirementType)}\n`);
    process.stdout.write(`Triggers: ${result.mapping.triggers.map(formatReference).join(", ")}\n`);
    process.stdout.write(`Working status: ${formatReference(result.mapping.working)}\n`);
    if (result.mapping.attention) {
      process.stdout.write(`Needs-attention status: ${formatReference(result.mapping.attention)}\n`);
    }
    if (result.mapping.excludedPriorities?.length) {
      process.stdout.write(
        `Excluded priorities: ${result.mapping.excludedPriorities.map(formatReference).join(", ")}\n`
      );
    }
    if (options.write) {
      await writeConfigFile(config.__configPath, result.rawConfig);
      process.stdout.write(`Saved: ${config.__configPath}\n`);
      if (result.remainingPlaceholders) {
        process.stdout.write(
          `Remaining placeholder project entries: ${result.remainingPlaceholders} (configure or remove them before doctor).\n`
        );
      }
    } else {
      process.stdout.write("Preview only. Re-run with --write to update the configuration.\n");
    }
    return;
  }

  throw new Error(`Unknown pingcode command: ${subcommand}`);
}

function externalWritesOption(options) {
  if (options["no-external-writes"]) {
    return false;
  }
  if (options["external-writes"]) {
    return true;
  }
  return undefined;
}

function safePlanFileName(value) {
  return String(value || "plan").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
}

function selectPlanVersion(record, requestedVersion) {
  const version =
    requestedVersion === undefined ? record.planVersion : Number(requestedVersion);
  if (!Number.isInteger(version) || version < 1) {
    throw new Error("--plan-version must be a positive integer");
  }
  if (version === record.planVersion) {
    return {
      version,
      plan: record.plan,
      hash: record.planHash || (record.plan ? planHash(record.plan) : ""),
      source: record.planSource || "",
      feedback: record.planFeedback || "",
      createdAt: record.planCreatedAt || "",
      current: true
    };
  }
  const historical = (record.planHistory || []).find((entry) => entry.version === version);
  if (!historical) {
    throw new Error(`Plan version v${version} was not found for ${record.code}`);
  }
  return { ...historical, current: false };
}

function formatPlanRecord(record, selected, specDir = "") {
  const plan = selected.plan;
  if (!plan) {
    return `${record.code}: no plan exists (phase=${record.phase})`;
  }
  const approved =
    selected.current &&
    record.planApproved?.version === record.planVersion &&
    record.planApproved?.planHash === selected.hash;
  const lines = [
    `${record.code}: plan v${selected.version}${selected.current ? "" : " (historical)"}`,
    `Status: ${approved ? "approved" : record.phase}`,
    `Hash: ${selected.hash}`,
    `Repository: ${record.repositoryName || "-"}`,
    `Target branch: ${record.targetBranch || "-"}`,
    `Source: ${selected.source || "claude"}`,
    `Summary: ${plan.summary}`,
    ...(specDir ? [`Spec directory: ${specDir}`] : []),
    ""
  ];
  for (const { field, file } of SPEC_FILES) {
    lines.push(`## ${file}`, "", String(plan[field] || "-").trim(), "");
  }
  lines.push("Tasks:");
  for (const [index, task] of (plan.tasks || []).entries()) {
    lines.push(
      `${index + 1}. ${task.id}: ${task.title}`,
      `   ${task.description}`,
      `   Acceptance: ${(task.acceptanceCriteria || []).join("; ")}`,
      `   Tests: ${(task.testPlan || []).join("; ") || "-"}`
    );
  }
  if (plan.risks?.length) {
    lines.push("", "Risks:", ...plan.risks.map((risk) => `- ${risk}`));
  }
  if (selected.feedback) {
    lines.push("", "Revision feedback:", selected.feedback);
  }
  if (approved) {
    lines.push("", `Approved at: ${record.planApproved.approvedAt}`);
  }
  if (record.lastError?.message) {
    lines.push("", `Last error: ${record.lastError.message}`);
  }
  return lines.join("\n");
}

function parseEditorCommand() {
  const raw = process.env.VISUAL || process.env.EDITOR || "vi";
  const parts = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || ["vi"];
  return parts.map((part) => part.replace(/^["']|["']$/g, ""));
}

async function readFeedback(options) {
  if (options.feedback !== undefined) {
    return String(options.feedback);
  }
  if (options["feedback-file"]) {
    const feedbackPath = path.resolve(expandHome(options["feedback-file"]));
    return readFile(feedbackPath, "utf8");
  }
  return "";
}

async function handlePlan(options, configPath) {
  const knownSubcommands = new Set(["show", "revise", "edit", "approve"]);
  const first = options._[0];
  const subcommand = knownSubcommands.has(first) ? first : "create";
  const item =
    subcommand === "create"
      ? (first || options.item)
      : (options._[1] || options.item);
  if (!item) {
    throw new Error(`plan ${subcommand === "create" ? "" : `${subcommand} `}requires a work item id or code`.trim());
  }
  const config = await loadConfig(configPath);
  const runtime = createRuntime(config);
  const externalWrites = externalWritesOption(options);

  if (subcommand === "create") {
    const record = await runtime.bridge.planItem(item, { externalWrites });
    process.stdout.write(
      `${formatPlanRecord(record, selectPlanVersion(record), specDirFor(config.stateDir, record.code))}\n\n` +
      "Next commands:\n" +
      `  node bin/ai-bridge.js plan revise ${record.code} --feedback-file feedback.md\n` +
      `  node bin/ai-bridge.js plan edit ${record.code}\n` +
      `  node bin/ai-bridge.js plan approve ${record.code} --plan-version ${record.planVersion}\n`
    );
    return;
  }

  const state = await runtime.stateStore.load();
  if (subcommand === "show") {
    const record = findRecordByItemSelector(state.items, item);
    const selected = selectPlanVersion(record, options["plan-version"]);
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ record, selected }, null, 2)}\n`
      );
    } else {
      process.stdout.write(`${formatPlanRecord(record, selected, specDirFor(config.stateDir, record.code))}\n`);
    }
    return;
  }

  if (subcommand === "revise") {
    const feedback = await readFeedback(options);
    if (!feedback.trim()) {
      throw new Error("plan revise requires --feedback TEXT or --feedback-file FILE");
    }
    const record = await runtime.bridge.revisePlan(item, feedback, {
      externalWrites
    });
    process.stdout.write(
      `Plan revised to v${record.planVersion}; previous approval is invalid.\n\n` +
      `${formatPlanRecord(record, selectPlanVersion(record), specDirFor(config.stateDir, record.code))}\n`
    );
    return;
  }

  if (subcommand === "approve") {
    const record = await runtime.bridge.approvePlan(item, {
      version: options["plan-version"]
    });
    process.stdout.write(
      `Approved ${record.code} plan v${record.planVersion} (${record.planApproved.planHash.slice(0, 12)}).\n` +
      `Next: node bin/ai-bridge.js run --item ${record.code} --no-external-writes\n`
    );
    return;
  }

  if (subcommand === "edit") {
    const record = findRecordByItemSelector(state.items, item);
    if (!record.plan) {
      throw new Error(`No plan exists for ${record.code}`);
    }
    let edited;
    let editedPath;
    if (options.file) {
      editedPath = path.resolve(expandHome(options.file));
    } else {
      const plansDir = path.join(config.stateDir, "plans");
      await mkdir(plansDir, { recursive: true });
      editedPath = path.join(
        plansDir,
        `${safePlanFileName(record.code)}-v${record.planVersion}.edit.json`
      );
      await writeFile(editedPath, `${JSON.stringify(record.plan, null, 2)}\n`, "utf8");
      const [editor, ...editorArgs] = parseEditorCommand();
      const editorResult = spawnSync(editor, [...editorArgs, editedPath], {
        stdio: "inherit"
      });
      if (editorResult.error) {
        throw new Error(`Could not open editor ${editor}: ${editorResult.error.message}`);
      }
      if (editorResult.status !== 0) {
        throw new Error(`Editor exited with status ${editorResult.status}; no plan changes were saved`);
      }
    }
    let editedPlan;
    try {
      editedPlan = JSON.parse(await readFile(editedPath, "utf8"));
    } catch (error) {
      throw new Error(`Could not parse edited plan ${editedPath}: ${error.message}`);
    }
    const updated = await runtime.bridge.importEditedPlan(record.code, editedPlan, {
      externalWrites,
      feedback: options.feedback || "Human-edited structured plan"
    });
    process.stdout.write(
      `Saved edited plan v${updated.planVersion}; approval is required again.\n\n` +
      `${formatPlanRecord(updated, selectPlanVersion(updated), specDirFor(config.stateDir, updated.code))}\n`
    );
    return;
  }

  throw new Error(`Unknown plan command: ${subcommand}`);
}

async function handleDoctor(options, configPath) {
  const config = await loadConfig(configPath);
  const report = await runDoctor(config, {
    externalWrites: options["external-writes"] ? true : undefined
  });
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatDoctorReport(report)}\n`);
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

function formatRunSummary(summary) {
  if (summary.dryRun) {
    const lines = [
      `Dry run: discovered ${summary.discovered}, eligible ${summary.candidates.length}`,
      ...summary.candidates.map(
        (entry) => `- ${entry.code} [${entry.phase}] ${entry.title} -> ${entry.repository}`
      )
    ];
    return lines.join("\n");
  }
  const lines = [
    `Cycle ${summary.cycleStartedAt}: discovered=${summary.discovered} eligible=${summary.eligible} selected=${summary.selected}`
  ];
  for (const entry of summary.processed) {
    lines.push(`- OK ${entry.code} phase=${entry.phase} branch=${entry.branch || "-"} mr=${entry.mr?.url || "-"}`);
  }
  for (const entry of summary.errors) {
    lines.push(`- ERROR ${entry.code}: ${entry.message}`);
  }
  return lines.join("\n");
}

async function handleRun(options, configPath) {
  const config = await loadConfig(configPath);
  const logger = createLogger({
    level: options["log-level"] || process.env.AI_BRIDGE_LOG_LEVEL || "info",
    secrets: [
      config.pingcode.auth.accessToken,
      config.pingcode.auth.clientSecret,
      config.codeup.accessKeyId,
      config.codeup.accessKeySecret,
      config.codeup.securityToken
    ].filter(Boolean)
  });
  const runtime = createRuntime(config, { logger });
  const externalWrites = options["no-external-writes"]
    ? false
    : options["external-writes"]
      ? true
      : undefined;
  const runOptions = {
    item: options.item,
    limit: options.limit ? Number(options.limit) : undefined,
    force: Boolean(options.force),
    retry: Boolean(options.retry),
    dryRun: Boolean(options["dry-run"]),
    externalWrites
  };
  if (Number.isNaN(runOptions.limit) && runOptions.limit !== undefined) {
    throw new Error("--limit must be a number");
  }
  if (options.watch) {
    const intervalMs = options.interval ? Number(options.interval) : undefined;
    if (intervalMs !== undefined && (!Number.isFinite(intervalMs) || intervalMs < 1000)) {
      throw new Error("--interval must be at least 1000 milliseconds");
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    logger.info(`Watching PingCode every ${intervalMs || config.workflow.pollIntervalMs}ms. Press Ctrl+C to stop.`);
    await runtime.bridge.watch({
      ...runOptions,
      intervalMs,
      signal: controller.signal,
      onCycle: (summary) => process.stdout.write(`${formatRunSummary(summary)}\n`)
    });
    return;
  }
  const summary = await runtime.bridge.runOnce(runOptions);
  process.stdout.write(`${formatRunSummary(summary)}\n`);
  if (!summary.dryRun && summary.errors.length) {
    process.exitCode = 1;
  }
}

async function handleSync(options, configPath) {
  const config = await loadConfig(configPath);
  const runtime = createRuntime(config);
  const result = await runtime.bridge.sync({ item: options.item });
  process.stdout.write(
    `Synced ${result.discovered} item(s): ${result.created} new, ${result.updated} existing\n`
  );
  for (const descriptor of result.items) {
    process.stdout.write(
      `- ${descriptor.workItem.code} [${descriptor.existing?.phase || "new"}] ${descriptor.workItem.title}\n`
    );
  }
}

async function handleStatus(options, configPath) {
  const config = await loadConfig(configPath);
  const store = new StateStore(config.stateDir);
  const state = await store.load();
  const records = Object.values(state.items).sort((left, right) =>
    String(left.updatedAt || "").localeCompare(String(right.updatedAt || ""))
  );
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ statePath: store.statePath, items: records, cycles: state.cycles }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`State: ${store.statePath}\n`);
  if (!records.length) {
    process.stdout.write("No tracked work items yet.\n");
    return;
  }
  for (const record of records) {
    process.stdout.write(
      `- ${record.code} phase=${record.phase} branch=${record.branch || "-"} ` +
        `commit=${record.commit?.sha?.slice(0, 12) || "-"} mr=${record.mr?.url || "-"}\n`
    );
    if (record.lastError?.message) {
      process.stdout.write(`  lastError: ${record.lastError.message.split("\n")[0]}\n`);
    }
  }
}

async function handleDemo(options) {
  const report = await runDemo({
    keep: Boolean(options.keep),
    includeCodeup: Boolean(options.codeup)
  });
  const lines = [
    "End-to-end demo passed.",
    `- Mode: ${report.mode}`,
    `- Work item: ${report.workItem}`,
    `- Local branch: ${report.branch}`,
    `- Commit: ${report.commit}`,
    `- PingCode statuses: ${report.statusTransitions.join(" -> ")}`,
    `- PingCode comments: ${report.comments} (delivery)`,
    `- Verification: ${report.verification.map((entry) => `${entry.command}=${entry.ok ? "pass" : "fail"}`).join(", ")}`
  ];
  if (report.mergeRequest) {
    lines.push(`- Merge request: ${report.mergeRequest.url}`);
  } else {
    lines.push("- Codeup push / MR: not performed (local handoff only)");
  }
  lines.push(report.kept ? `- Demo directory kept: ${report.root}` : "- Temporary demo directory cleaned up");
  process.stdout.write(
    `${lines.join("\n")}\n`
  );
}

export async function main(argv = process.argv.slice(2)) {
  const { command: parsedCommand, options } = parseArgs(argv);
  const command = parsedCommand || (options.version ? "version" : options.help ? "help" : "");
  if (!command || command === "help" || options.help) {
    process.stdout.write(usage());
    return;
  }
  if (command === "version" || options.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const configPath = options.config || process.env.AI_BRIDGE_CONFIG || "ai-bridge.config.json";
  switch (command) {
    case "init":
      await handleInit(options);
      break;
    case "pingcode":
      await handlePingCode(options, configPath);
      break;
    case "plan":
      await handlePlan(options, configPath);
      break;
    case "doctor":
      await handleDoctor(options, configPath);
      break;
    case "sync":
      await handleSync(options, configPath);
      break;
    case "run":
      await handleRun(options, configPath);
      break;
    case "status":
      await handleStatus(options, configPath);
      break;
    case "demo":
      await handleDemo(options);
      break;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    await main(argv);
  } catch (error) {
    const message = redactSecrets(error.message || String(error));
    process.stderr.write(`Error: ${message}\n`);
    if (process.env.AI_BRIDGE_DEBUG && error.stack) {
      process.stderr.write(`${error.stack}\n`);
    }
    process.exitCode = 1;
  }
}
