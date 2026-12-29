import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  deepMerge,
  expandHome,
  interpolateEnv,
  isPlainObject,
  pathExists
} from "./utils.js";

export const DEFAULT_CONFIG = {
  stateDir: "~/.ai-bridge",
  pingcode: {
    baseUrl: "https://open.pingcode.com",
    tokenPath: "/v2/auth/token",
    tokenMethod: "GET",
    enterpriseHeader: "",
    auth: {
      accessToken: "",
      clientId: "",
      clientSecret: "",
      enterpriseId: "",
      tokenHeader: "authorization",
      tokenScheme: "Bearer"
    },
    endpoints: {
      listProjects: "/v2/pjm/projects",
      listWorkItemTypes: "/v2/pjm/workitem/workitem_types",
      listWorkItemStates: "/v2/pjm/workitem/workitem_states",
      listWorkItemPriorities: "/v2/pjm/workitem/workitem_priorities",
      listReleases: "/v2/pjm/releases",
      currentUser: "/v2/myself",
      listWorkItems: "/v2/pjm/workitems",
      updateWorkItem: "/v2/pjm/workitems/{itemId}",
      createComment: "/v2/comments"
    },
    pagination: {
      pageParam: "page_index",
      pageSizeParam: "page_size",
      pageSize: 100,
      startPage: 0,
      pageIncrement: 1,
      maxPages: 50,
      itemsPaths: ["values", "items", "data.values", "data.items", "data", "result.values", "result.items"]
    },
    projects: []
  },
  codeup: {
    endpoint: "devops.cn-hangzhou.aliyuncs.com",
    regionId: "cn-hangzhou",
    apiVersion: "2021-06-25",
    accessKeyId: "",
    accessKeySecret: "",
    securityToken: "",
    organizationId: "",
    timeoutMs: 30000,
    operations: {
      createMergeRequest: {
        method: "POST",
        path: "/api/v4/projects/{repositoryId}/merge_requests",
        action: "CreateMergeRequest"
      },
      createBranch: {
        method: "POST",
        path: "/repository/{repositoryId}/branches",
        action: "CreateBranch"
      },
      listRepositories: {
        method: "GET",
        path: "/repository/list",
        action: "ListRepositories"
      },
      listMergeRequests: {
        method: "GET",
        path: "/api/v4/projects/merge_requests/advanced_search",
        action: "ListMergeRequests"
      }
    }
  },
  repositories: {},
  runner: {
    type: "claude",
    command: "claude",
    model: "",
    effort: "high",
    timeoutMs: 3600000,
    maxTurns: 150,
    maxBudgetUsd: 0,
    sandbox: true,
    extraArgs: []
  },
  workflow: {
    externalWrites: false,
    requirePlanApproval: true,
    requireTests: true,
    maxAttempts: 2,
    maxItemsPerCycle: 1,
    pollIntervalMs: 60000,
    createMergeRequest: false,
    pushBranch: false,
    updatePingCodeStatus: true,
    commentOnPingCode: true,
    fetchBeforeRun: false,
    keepWorktreeOnSuccess: false,
    branchPrefix: "ai/"
  }
};

export const DEFAULT_REPOSITORY_CONFIG = {
  path: "",
  remote: "origin",
  baseBranch: "main",
  codeupRepositoryId: "",
  codeupProjectId: "",
  codeupWebUrl: "",
  branchPrefix: "",
  instructions: "",
  setupCommands: [],
  verifyCommands: [],
  env: {},
  commandTimeoutMs: 900000
};

export const DEFAULT_PROJECT_CONFIG = {
  id: "",
  name: "",
  repository: "",
  triggerStatuses: [],
  workingStatusId: "",
  reviewStatusId: "",
  needsAttentionStatusId: "",
  handoffStatusId: "",
  typeStatusMap: {},
  requirementTypeId: "",
  workItemTypeIds: [],
  releaseStageTypes: [],
  routingTextRequired: false,
  statusField: "state_id",
  statusUpdateMethod: "PATCH",
  commentField: "content",
  commentPrincipalType: "workitem",
  excludedPriorityIds: [],
  assigneeIds: [],
  query: {}
};

export function parseEnvText(text) {
  const values = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      continue;
    }
    let value = match[2].trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

async function readOptionalEnvFile(configDir, rawConfig, options) {
  if (options.loadEnvFile === false || rawConfig.envFile === false) {
    return { variables: {}, path: "" };
  }
  const configured = rawConfig.envFile || ".env";
  const envPath = path.resolve(configDir, expandHome(String(configured)));
  try {
    const text = await readFile(envPath, "utf8");
    return { variables: parseEnvText(text), path: envPath };
  } catch (error) {
    if (error.code === "ENOENT") {
      return { variables: {}, path: envPath };
    }
    throw new Error(`Could not read env file ${envPath}: ${error.message}`);
  }
}

function resolveFrom(baseDir, input) {
  const expanded = expandHome(input);
  if (!expanded) {
    return expanded;
  }
  return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
}

export function normalizeConfig(rawConfig = {}, options = {}) {
  const configPath = options.configPath || path.join(options.cwd || process.cwd(), "ai-bridge.config.json");
  const configDir = options.cwd || path.dirname(configPath);
  const injectedEnv = options.env || process.env;
  const env = { ...process.env, ...injectedEnv };
  const expanded = interpolateEnv(rawConfig, env);
  const merged = deepMerge(DEFAULT_CONFIG, expanded);

  merged.stateDir = resolveFrom(configDir, merged.stateDir || "~/.ai-bridge");
  merged.pingcode.projects = (merged.pingcode.projects || []).map((project) => ({
    ...DEFAULT_PROJECT_CONFIG,
    ...project,
    query: { ...(project.query || {}) }
  }));

  const repositories = {};
  for (const [name, repository] of Object.entries(merged.repositories || {})) {
    if (!isPlainObject(repository)) {
      continue;
    }
    const normalized = {
      ...DEFAULT_REPOSITORY_CONFIG,
      ...repository,
      env: { ...(repository.env || {}) },
      setupCommands: repository.setupCommands || [],
      verifyCommands: repository.verifyCommands || []
    };
    normalized.path = resolveFrom(configDir, normalized.path);
    normalized.branchPrefix = normalized.branchPrefix || merged.workflow.branchPrefix || "ai/";
    repositories[name] = normalized;
  }
  merged.repositories = repositories;
  merged.runner.extraArgs = merged.runner.extraArgs || [];
  merged.__configPath = configPath;
  merged.__configDir = configDir;
  return merged;
}

export async function loadConfig(configPath = "ai-bridge.config.json", options = {}) {
  const absolutePath = path.resolve(options.cwd || process.cwd(), expandHome(configPath));
  const configDir = path.dirname(absolutePath);
  let rawText;
  try {
    rawText = await readFile(absolutePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Config file not found: ${absolutePath}. Run "ai-bridge init" or pass --config.`);
    }
    throw error;
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${absolutePath}: ${error.message}`);
  }
  const envFile = await readOptionalEnvFile(configDir, raw, options);
  const config = normalizeConfig(raw, {
    configPath: absolutePath,
    cwd: configDir,
    env: { ...envFile.variables, ...process.env, ...(options.env || {}) }
  });
  config.__envFile = envFile.path;
  config.__envFileLoaded = Object.keys(envFile.variables).length > 0;
  return config;
}

export function findProjectConfig(config, projectId) {
  return config.pingcode.projects.find((project) => String(project.id) === String(projectId));
}

export function getRepositoryConfig(config, repositoryName) {
  return config.repositories?.[repositoryName];
}

export function secretValues(config) {
  return [
    config.pingcode?.auth?.accessToken,
    config.pingcode?.auth?.clientSecret,
    config.codeup?.accessKeyId,
    config.codeup?.accessKeySecret,
    config.codeup?.securityToken
  ].filter(Boolean);
}

function placeholder(value) {
  return !value || /^REPLACE_WITH_|^\/absolute\/path\//.test(String(value));
}

export async function validateConfig(config, options = {}) {
  const errors = [];
  const warnings = [];
  const externalWrites = options.externalWrites ?? config.workflow.externalWrites;
  const checkCredentials = options.checkCredentials !== false;

  if (config.workflow.createMergeRequest && config.workflow.pushBranch === false) {
    errors.push("workflow.createMergeRequest requires workflow.pushBranch to be true.");
  }

  if (!config.pingcode.projects.length) {
    errors.push("pingcode.projects is empty; configure at least one PingCode project.");
  }
  const seenProjectIds = new Set();
  for (const project of config.pingcode.projects) {
    if (placeholder(project.id)) {
      errors.push(`PingCode project "${project.name || project.repository || "unknown"}" has no real id.`);
    } else if (seenProjectIds.has(project.id)) {
      errors.push(`Duplicate PingCode project id: ${project.id}`);
    }
    seenProjectIds.add(project.id);
    if (!project.repository) {
      errors.push(`PingCode project ${project.id || "(missing id)"} does not map to a repository.`);
    } else if (!config.repositories[project.repository]) {
      errors.push(`PingCode project ${project.id} references unknown repository "${project.repository}".`);
    }
    if (!project.triggerStatuses?.length) {
      warnings.push(`PingCode project ${project.id || "(unknown)"} has no triggerStatuses; every status is eligible.`);
    }
    if (externalWrites && config.workflow.updatePingCodeStatus) {
      const typeIds = project.workItemTypeIds?.length ? project.workItemTypeIds : [""];
      for (const typeId of typeIds) {
        const override = project.typeStatusMap?.[typeId] || {};
        if (!(override.workingStatusId || project.workingStatusId)) {
          warnings.push(
            `PingCode project ${project.id || "(unknown)"}${typeId ? ` type ${typeId}` : ""} has no workingStatusId; status will not move to in-progress.`
          );
        }
      }
    }
    if (externalWrites && config.workflow.updatePingCodeStatus && !project.reviewStatusId) {
      warnings.push(`PingCode project ${project.id || "(unknown)"} has no reviewStatusId; completed work will stay in its current status.`);
    }
  }

  if (checkCredentials) {
    const auth = config.pingcode.auth;
    if (!auth.accessToken && !(auth.clientId && auth.clientSecret)) {
      errors.push("PingCode credentials missing: set PINGCODE_ACCESS_TOKEN or PINGCODE_CLIENT_ID + PINGCODE_CLIENT_SECRET.");
    }
    if (externalWrites && config.workflow.createMergeRequest) {
      if (!config.codeup.accessKeyId || !config.codeup.accessKeySecret) {
        errors.push("Codeup credentials missing: set ALIYUN_ACCESS_KEY_ID and ALIYUN_ACCESS_KEY_SECRET.");
      }
      if (!config.codeup.organizationId) {
        errors.push("Codeup organizationId is missing: set ALIYUN_ORGANIZATION_ID.");
      }
    }
  }

  for (const [name, repository] of Object.entries(config.repositories)) {
    if (!repository.path) {
      errors.push(`Repository ${name} has no local path.`);
    } else if (!(await pathExists(repository.path))) {
      errors.push(`Repository ${name} path does not exist: ${repository.path}`);
    } else if (!(await pathExists(path.join(repository.path, ".git")))) {
      errors.push(`Repository ${name} is not a Git repository: ${repository.path}`);
    }
    if (!repository.baseBranch) {
      errors.push(`Repository ${name} has no baseBranch.`);
    }
    if (config.workflow.requireTests && !repository.verifyCommands?.length) {
      errors.push(`Repository ${name} has no verifyCommands, but workflow.requireTests is true.`);
    }
    if (externalWrites && config.workflow.createMergeRequest && placeholder(repository.codeupRepositoryId)) {
      errors.push(`Repository ${name} has no codeupRepositoryId, required to create merge requests.`);
    }
    if (
      externalWrites &&
      config.workflow.createMergeRequest &&
      !/^\d+$/.test(String(repository.codeupRepositoryId || "")) &&
      !/^\d+$/.test(String(repository.codeupProjectId || ""))
    ) {
      errors.push(
        `Repository ${name} needs a numeric codeupRepositoryId or codeupProjectId for CreateMergeRequest.`
      );
    }
  }

  if (!config.runner?.command) {
    errors.push("runner.command is missing.");
  }
  if (config.workflow.maxAttempts < 1) {
    errors.push("workflow.maxAttempts must be at least 1.");
  }
  if (config.workflow.maxItemsPerCycle < 1) {
    errors.push("workflow.maxItemsPerCycle must be at least 1.");
  }

  return { errors, warnings, externalWrites };
}

export async function writeExampleConfig(targetPath, options = {}) {
  const repositoryPath = options.repositoryPath || process.cwd();
  const baseBranch = options.baseBranch || "main";
  const raw = {
    stateDir: "~/.ai-bridge",
    pingcode: {
      auth: {
        accessToken: "${PINGCODE_ACCESS_TOKEN}",
        clientId: "${PINGCODE_CLIENT_ID}",
        clientSecret: "${PINGCODE_CLIENT_SECRET}"
      },
      projects: [
        {
          id: "REPLACE_WITH_PINGCODE_PROJECT_ID",
          name: path.basename(repositoryPath),
          repository: "project",
          triggerStatuses: ["待处理", "已确认"],
          workingStatusId: "",
          reviewStatusId: ""
        }
      ]
    },
    repositories: {
      project: {
        path: repositoryPath,
        baseBranch,
        verifyCommands: [
          {
            name: "tests",
            command: "npm test"
          }
        ]
      }
    },
    workflow: {
      externalWrites: false,
      requireTests: true,
      maxAttempts: 2,
      maxItemsPerCycle: 1,
      createMergeRequest: false,
      pushBranch: false
    }
  };
  const { writeFile } = await import("node:fs/promises");
  await writeFile(targetPath, `${JSON.stringify(raw, null, 2)}\n`, { flag: options.force ? "w" : "wx" });
  return normalizeConfig(raw, { configPath: targetPath, cwd: path.dirname(targetPath) });
}

export function suggestStateDir() {
  return path.join(os.homedir(), ".ai-bridge");
}
