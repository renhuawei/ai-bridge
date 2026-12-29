import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { assertCommand, runCommand } from "./process.js";
import { pathExists, shortHash, slugify } from "./utils.js";

export class GitError extends Error {
  constructor(message, result) {
    super(message);
    this.name = "GitError";
    this.result = result;
  }
}

export async function git(repoPath, args, options = {}) {
  const result = await runCommand("git", ["-C", repoPath, ...args], {
    cwd: options.cwd || repoPath,
    timeoutMs: options.timeoutMs || 300000,
    env: options.env,
    signal: options.signal,
    sanitize: true
  });
  if (!result.ok && !options.allowFailure) {
    try {
      assertCommand(result, "git");
    } catch (error) {
      throw new GitError(error.message, result);
    }
  }
  return result;
}

export async function isGitRepository(repoPath) {
  if (!(await pathExists(repoPath))) {
    return false;
  }
  const result = await git(repoPath, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  return result.ok && result.stdout.trim() === "true";
}

export async function resolveRef(repoPath, ref) {
  const result = await git(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    allowFailure: true
  });
  return result.ok ? result.stdout.trim() : "";
}

export async function resolveBaseRef(repoPath, repositoryConfig) {
  const remote = repositoryConfig.remote || "origin";
  const baseBranch = repositoryConfig.baseBranch || "main";
  const candidates = [
    repositoryConfig.baseRef,
    `refs/remotes/${remote}/${baseBranch}`,
    `refs/heads/${baseBranch}`,
    baseBranch
  ].filter(Boolean);
  for (const candidate of candidates) {
    const sha = await resolveRef(repoPath, candidate);
    if (sha) {
      return { ref: candidate, sha, remote, baseBranch };
    }
  }
  throw new GitError(
    `Could not resolve base ref for ${repoPath}. Tried: ${candidates.join(", ")}. ` +
      `Fetch the repository or set repositories.<name>.baseBranch/baseRef.`
  );
}

export async function branchExists(repoPath, branchName) {
  const result = await git(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
    allowFailure: true
  });
  return result.ok;
}

export async function isValidWorktree(worktreePath) {
  if (!(await pathExists(worktreePath))) {
    return false;
  }
  const result = await git(worktreePath, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  return result.ok && result.stdout.trim() === "true";
}

export async function createWorktree(options) {
  const { repoPath, worktreePath, branchName, baseRef } = options;
  if (await isValidWorktree(worktreePath)) {
    return { created: false, worktreePath, branchName };
  }
  if (await pathExists(worktreePath)) {
    const entries = await stat(worktreePath);
    if (!entries.isDirectory()) {
      throw new GitError(`Worktree path exists and is not a directory: ${worktreePath}`);
    }
    const probe = await git(repoPath, ["worktree", "list", "--porcelain"], { allowFailure: true });
    if (probe.stdout.includes(`worktree ${worktreePath}`)) {
      await git(repoPath, ["worktree", "prune"]);
    }
  }
  await mkdir(path.dirname(worktreePath), { recursive: true });
  if (await branchExists(repoPath, branchName)) {
    await git(repoPath, ["worktree", "add", worktreePath, branchName], {
      timeoutMs: options.timeoutMs
    });
  } else {
    await git(repoPath, ["worktree", "add", "-b", branchName, worktreePath, baseRef], {
      timeoutMs: options.timeoutMs
    });
  }
  return { created: true, worktreePath, branchName };
}

export async function removeWorktree(repoPath, worktreePath) {
  if (!(await pathExists(worktreePath))) {
    await git(repoPath, ["worktree", "prune"], { allowFailure: true });
    return false;
  }
  await git(repoPath, ["worktree", "remove", "--force", worktreePath], { allowFailure: true });
  await git(repoPath, ["worktree", "prune"], { allowFailure: true });
  return !(await pathExists(worktreePath));
}

export async function listChangedFiles(repoPath) {
  const result = await git(repoPath, ["-c", "core.quotepath=false", "status", "--porcelain=v1"]);
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const rawPath = line.slice(3);
      const renamed = rawPath.split(" -> ");
      return renamed[renamed.length - 1].replace(/^"|"$/g, "");
    });
}

export async function commitAll(repoPath, message, options = {}) {
  const changed = await listChangedFiles(repoPath);
  if (!changed.length) {
    return { committed: false, sha: "", files: [] };
  }
  await git(repoPath, ["add", "-A"], { timeoutMs: options.timeoutMs });
  const result = await git(repoPath, ["commit", "-m", message], {
    timeoutMs: options.timeoutMs,
    env: options.env
  });
  const sha = (await git(repoPath, ["rev-parse", "HEAD"])).stdout.trim();
  return {
    committed: true,
    sha,
    files: changed,
    output: `${result.stdout}${result.stderr}`.trim()
  };
}

export async function pushBranch(repoPath, remote, branchName, options = {}) {
  const result = await git(repoPath, ["push", "--set-upstream", remote, branchName], {
    timeoutMs: options.timeoutMs || 600000,
    signal: options.signal
  });
  return `${result.stdout}${result.stderr}`.trim();
}

export async function fetchBase(repoPath, remote, baseBranch, options = {}) {
  const result = await git(repoPath, ["fetch", remote, baseBranch, "--prune"], {
    timeoutMs: options.timeoutMs || 300000,
    signal: options.signal
  });
  return `${result.stdout}${result.stderr}`.trim();
}

export async function fetchRemote(repoPath, remote = "origin", options = {}) {
  const result = await git(repoPath, ["fetch", remote, "--prune"], {
    timeoutMs: options.timeoutMs || 300000,
    signal: options.signal
  });
  return `${result.stdout}${result.stderr}`.trim();
}

export async function diffStat(repoPath, baseRef) {
  const result = await git(repoPath, ["diff", "--stat", `${baseRef}...HEAD`]);
  return result.stdout.trim();
}

export async function listRemoteBranches(repoPath, remote = "origin", options = {}) {
  if (options.refresh) {
    await fetchRemote(repoPath, remote, options);
  }
  const result = await git(repoPath, [
    "for-each-ref",
    "--format=%(refname:lstrip=3)",
    `refs/remotes/${remote}`
  ]);
  return result.stdout
    .split("\n")
    .map((branch) => branch.trim())
    .filter((branch) => branch && branch !== "HEAD");
}

export function makeBranchName(workItem, prefix = "ai/") {
  const code = slugify(workItem.code || workItem.id, 28) || `item-${workItem.id}`;
  const titlePart = slugify(workItem.title, 30);
  const suffix = shortHash(`${workItem.title}\n${workItem.description}`, 6);
  const normalizedPrefix = String(prefix || "ai/").replace(/^\/+/, "");
  const base = titlePart ? `${code}-${titlePart}-${suffix}` : `${code}-${suffix}`;
  return `${normalizedPrefix}${base}`.slice(0, 120).replace(/-+$/g, "");
}

export function makeCommitMessage(workItem) {
  const typeText = `${workItem.typeName || ""} ${workItem.title || ""}`.toLowerCase();
  let conventionalType = "feat";
  if (/bug|缺陷|错误|故障|fix/.test(typeText)) {
    conventionalType = "fix";
  } else if (/refactor|重构/.test(typeText)) {
    conventionalType = "refactor";
  } else if (/test|测试/.test(typeText)) {
    conventionalType = "test";
  } else if (/docs?|文档/.test(typeText)) {
    conventionalType = "docs";
  }
  const code = workItem.code || workItem.id;
  const title = String(workItem.title || "complete work item").replace(/\s+/g, " ").trim();
  return `${conventionalType}(${code}): ${title}`;
}
