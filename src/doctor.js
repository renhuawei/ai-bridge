import path from "node:path";
import { validateConfig } from "./config.js";
import { isGitRepository, resolveBaseRef } from "./git.js";
import { runCommand } from "./process.js";
import { pathExists } from "./utils.js";

async function inspectCommand(command, args) {
  const result = await runCommand(command, args, { timeoutMs: 15000 });
  return {
    ok: result.ok,
    version: result.ok ? (result.stdout || result.stderr).trim().split("\n")[0] : result.error?.message || `exit ${result.code}`
  };
}

function versionOlderThan(text, minimum) {
  const match = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return false;
  }
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index += 1) {
    if (parts[index] !== minimum[index]) {
      return parts[index] < minimum[index];
    }
  }
  return false;
}

export async function runDoctor(config, options = {}) {
  const externalWrites = options.externalWrites ?? config.workflow.externalWrites;
  const validation = await validateConfig(config, { externalWrites, checkCredentials: false });
  const checks = [];

  checks.push({
    name: "node",
    status: Number(process.versions.node.split(".")[0]) >= 20 ? "ok" : "error",
    detail: process.version
  });
  checks.push({
    name: "config",
    status: "ok",
    detail: config.__configPath || "(in-memory)"
  });

  const runner = await inspectCommand(config.runner.command, ["--version"]);
  checks.push({
    name: "runner",
    status: runner.ok ? "ok" : "error",
    detail: runner.ok ? `${config.runner.command}: ${runner.version}` : `${config.runner.command} unavailable: ${runner.version}`
  });
  if (runner.ok && config.runner.type === "claude" && versionOlderThan(runner.version, [2, 1, 259])) {
    checks.push({
      name: "runner-version",
      status: "warn",
      detail: `Claude Code ${runner.version} is older than 2.1.259; upgrade for --permission-prompts support`
    });
  }

  const pingcodeAuth = config.pingcode.auth;
  const hasPingCodeAuth = Boolean(
    pingcodeAuth.accessToken || (pingcodeAuth.clientId && pingcodeAuth.clientSecret)
  );
  checks.push({
    name: "pingcode-auth",
    status: hasPingCodeAuth ? "ok" : "error",
    detail: hasPingCodeAuth
      ? (pingcodeAuth.accessToken ? "access token present" : "client credentials present")
      : "PINGCODE_ACCESS_TOKEN or client credentials not set"
  });

  if (externalWrites && config.workflow.createMergeRequest) {
    const codeupAuth = Boolean(config.codeup.accessKeyId && config.codeup.accessKeySecret);
    checks.push({
      name: "codeup-auth",
      status: codeupAuth ? "ok" : "error",
      detail: codeupAuth ? "Alibaba Cloud AccessKey pair present" : "ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET not set"
    });
    checks.push({
      name: "codeup-org",
      status: config.codeup.organizationId ? "ok" : "error",
      detail: config.codeup.organizationId ? "organization id present" : "ALIYUN_ORGANIZATION_ID not set"
    });
  }
  checks.push({
    name: "external-writes",
    status: "ok",
    detail: externalWrites ? "enabled" : "disabled (local implementation only)"
  });

  for (const [name, repository] of Object.entries(config.repositories)) {
    const exists = Boolean(repository.path) && await pathExists(repository.path);
    const gitOk = exists && await isGitRepository(repository.path);
    checks.push({
      name: `repo:${name}`,
      status: gitOk ? "ok" : "error",
      detail: gitOk ? repository.path : `not a Git repository: ${repository.path || "(empty)"}`
    });
    if (gitOk) {
      try {
        const base = await resolveBaseRef(repository.path, repository);
        checks.push({
          name: `base:${name}`,
          status: "ok",
          detail: `${base.ref} (${base.sha.slice(0, 12)})`
        });
      } catch (error) {
        checks.push({
          name: `base:${name}`,
          status: "error",
          detail: error.message
        });
      }
      checks.push({
        name: `verify:${name}`,
        status: repository.verifyCommands?.length ? "ok" : (config.workflow.requireTests ? "error" : "warn"),
        detail: repository.verifyCommands?.length
          ? `${repository.verifyCommands.length} command(s)`
          : "no verifyCommands configured"
      });
    }
  }

  const knownDetails = new Set(checks.map((check) => check.detail));
  for (const error of validation.errors) {
    if (!knownDetails.has(error)) {
      checks.push({ name: "validation", status: "error", detail: error });
    }
  }
  for (const warning of validation.warnings) {
    if (!knownDetails.has(warning)) {
      checks.push({ name: "validation", status: "warn", detail: warning });
    }
  }

  const errors = checks.filter((check) => check.status === "error");
  const warnings = checks.filter((check) => check.status === "warn");
  return {
    ok: errors.length === 0,
    configPath: config.__configPath,
    stateDir: path.resolve(config.stateDir),
    checks,
    errors: errors.length,
    warnings: warnings.length
  };
}

export function formatDoctorReport(report) {
  const lines = [`Configuration: ${report.configPath}`, `State: ${report.stateDir}`, ""];
  for (const check of report.checks) {
    const marker = check.status === "ok" ? "[OK]" : check.status === "warn" ? "[WARN]" : "[ERROR]";
    lines.push(`${marker} ${check.name}: ${check.detail}`);
  }
  lines.push("", `Result: ${report.errors} error(s), ${report.warnings} warning(s)`);
  return lines.join("\n");
}
