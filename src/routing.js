function normalizeKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function cleanValue(value) {
  return String(value || "")
    .trim()
    .replace(/^`|`$/g, "")
    .replace(/^\*+|\*+$/g, "")
    .trim();
}

function parseBoolean(value) {
  const normalized = cleanValue(value).toLowerCase();
  if (["yes", "true", "1", "y", "是", "已就绪"].includes(normalized)) {
    return true;
  }
  return false;
}

function cleanBranch(value) {
  const branch = cleanValue(value);
  if (!branch || ["auto", "自动", "-", "无"].includes(branch.toLowerCase())) {
    return "";
  }
  return branch;
}

const KEY_ALIASES = {
  ai已就绪: "aiReady",
  ai就绪: "aiReady",
  aiready: "aiReady",
  ready: "aiReady",
  代码库: "repository",
  代码仓库: "repository",
  repo: "repository",
  repository: "repository",
  功能模块: "module",
  模块: "module",
  module: "module",
  目标分支: "targetBranch",
  分支: "targetBranch",
  targetbranch: "targetBranch",
  branch: "targetBranch",
  相关路径: "relatedPaths",
  代码路径: "relatedPaths",
  relatedpaths: "relatedPaths",
  paths: "relatedPaths"
};

export function parseRoutingMetadata(description) {
  const lines = String(description || "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^【\s*AI\s*路由\s*】$/i.test(line.trim()));
  const result = {
    present: false,
    aiReady: false,
    repository: "",
    module: "",
    targetBranch: "",
    relatedPaths: []
  };
  if (start < 0) {
    return result;
  }
  result.present = true;
  let parsedFields = 0;
  for (let index = start + 1; index < lines.length; index += 1) {
    const rawLine = lines[index].trim();
    if (!rawLine) {
      if (parsedFields) {
        break;
      }
      continue;
    }
    if (/^【\s*\/?\s*AI\s*路由\s*】$/i.test(rawLine) || /^【.+】$/.test(rawLine)) {
      break;
    }
    const line = rawLine.replace(/^[-*]\s+/, "").replace(/[*`]/g, "");
    const match = line.match(/^([^:：]+)\s*[:：]\s*(.*)$/);
    if (!match) {
      if (parsedFields) {
        break;
      }
      continue;
    }
    const field = KEY_ALIASES[normalizeKey(match[1])];
    const value = match[2];
    if (!field) {
      continue;
    }
    parsedFields += 1;
    if (field === "aiReady") {
      result.aiReady = parseBoolean(value);
    } else if (field === "repository") {
      result.repository = cleanValue(value);
    } else if (field === "module") {
      result.module = cleanValue(value);
    } else if (field === "targetBranch") {
      result.targetBranch = cleanBranch(value);
    } else if (field === "relatedPaths") {
      result.relatedPaths = cleanValue(value)
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    }
  }
  return result;
}

export function resolveRepositoryReference(value, repositories) {
  const wanted = cleanValue(value).toLowerCase();
  if (!wanted) {
    return "";
  }
  return Object.keys(repositories || {}).find((name) => name.toLowerCase() === wanted) || "";
}

export function releaseBranchSuffix(releaseName) {
  const name = String(releaseName || "").trim();
  const separator = name.lastIndexOf(".");
  if (separator === -1) {
    return "";
  }
  const suffix = name.slice(separator + 1).trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]*$/.test(suffix) ? suffix : "";
}

export function matchBranchesForRelease(releaseNames, branches) {
  const candidates = new Set();
  for (const releaseName of releaseNames || []) {
    const suffix = releaseBranchSuffix(releaseName);
    if (!suffix) {
      continue;
    }
    for (const branch of branches || []) {
      if (String(branch).toLowerCase().endsWith(`.${suffix}`)) {
        candidates.add(branch);
      }
    }
  }
  return [...candidates].sort();
}
