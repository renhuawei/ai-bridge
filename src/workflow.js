import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { validateConfig, secretValues } from "./config.js";
import { acquireProcessLock } from "./state.js";
import {
  parseCommandSpec,
  pathExists,
  redactSecrets,
  sha256,
  shortHash,
  sleep,
  stableStringify,
  truncate
} from "./utils.js";
import { runCommand } from "./process.js";
import {
  commitAll,
  createWorktree,
  diffStat,
  fetchBase,
  isValidWorktree,
  listChangedFiles,
  listRemoteBranches,
  makeBranchName,
  makeCommitMessage,
  pushBranch,
  removeWorktree,
  resolveBaseRef
} from "./git.js";
import {
  matchBranchesForRelease,
  parseRoutingMetadata,
  resolveRepositoryReference
} from "./routing.js";
import { validatePlan } from "./agent.js";
import {
  PLAN_COMMENT_FORMAT_VERSION,
  buildMergeRequestDescription,
  buildPingCodeComment,
  buildPlanComment,
  splitCommentParts,
  summarizeVerification
} from "./comments.js";

export { PLAN_COMMENT_FORMAT_VERSION, buildPlanComment, splitCommentParts };

export class NeedsAttentionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "NeedsAttentionError";
    this.details = details;
  }
}

export class ConfigValidationError extends Error {
  constructor(errors) {
    super(`Configuration is invalid:\n- ${errors.join("\n- ")}`);
    this.name = "ConfigValidationError";
    this.errors = errors;
  }
}

const ACTIVE_PHASES = new Set([
  "worktree_ready",
  "planned",
  "tasks_ready",
  "implemented",
  "verified",
  "pushed",
  "review_requested"
]);

const TERMINAL_PHASES = new Set(["reported"]);

export function workItemKey(workItem) {
  return `${workItem.projectId}:${workItem.id}`;
}

export function workItemFingerprint(workItem) {
  return sha256(
    stableStringify({
      projectId: String(workItem.projectId),
      id: String(workItem.id),
      title: workItem.title,
      description: workItem.description,
      typeId: workItem.typeId || "",
      priorityId: workItem.priorityId || "",
      releaseIds: [...(workItem.releaseIds || [])].sort()
    })
  );
}

function matchesStatus(workItem, statuses) {
  if (!statuses?.length) {
    return true;
  }
  const wanted = new Set(statuses.map((entry) => String(entry).trim().toLowerCase()));
  return [workItem.statusId, workItem.statusName]
    .filter(Boolean)
    .some((value) => wanted.has(String(value).trim().toLowerCase()));
}

function matchesAssignee(project, workItem) {
  if (!project.assigneeIds?.length) {
    return true;
  }
  const wanted = new Set(
    project.assigneeIds.map((entry) => String(entry).trim().toLowerCase())
  );
  return [workItem.assigneeId, workItem.assigneeName, workItem.assigneeAccountName]
    .filter(Boolean)
    .some((value) => wanted.has(String(value).trim().toLowerCase()));
}

function matchesPriority(project, workItem) {
  if (!project.excludedPriorityIds?.length || !workItem.priorityId) {
    return true;
  }
  const excluded = new Set(
    project.excludedPriorityIds.map((entry) => String(entry).trim().toLowerCase())
  );
  return ![workItem.priorityId, workItem.priorityName]
    .filter(Boolean)
    .some((value) => excluded.has(String(value).trim().toLowerCase()));
}

function matchesWorkItemType(project, workItem) {
  if (!project.workItemTypeIds?.length) {
    return true;
  }
  return project.workItemTypeIds.map(String).includes(String(workItem.typeId || ""));
}

function matchesWorkItemFilters(project, workItem) {
  return matchesStatus(workItem, project.triggerStatuses) &&
    matchesWorkItemType(project, workItem) &&
    matchesAssignee(project, workItem) &&
    matchesPriority(project, workItem);
}

function statusConfigForWorkItem(project, workItem) {
  const override = project.typeStatusMap?.[String(workItem.typeId || "")] || {};
  return {
    workingStatusId: override.workingStatusId || project.workingStatusId || "",
    reviewStatusId: override.reviewStatusId || project.reviewStatusId || "",
    needsAttentionStatusId:
      override.needsAttentionStatusId || project.needsAttentionStatusId || "",
    handoffStatusId: override.handoffStatusId || project.handoffStatusId || ""
  };
}

function isEligible(descriptor, state, options = {}) {
  const record = state.items[descriptor.key];
  if (!record) {
    return matchesWorkItemFilters(descriptor.project, descriptor.workItem);
  }
  const fingerprintChanged = record.fingerprint !== descriptor.fingerprint;
  const filtersPass = matchesWorkItemFilters(descriptor.project, descriptor.workItem);
  if (record.phase === "awaiting_approval") {
    return false;
  }
  if (record.phase === "plan_approved") {
    return filtersPass && isPlanApprovalValid(record, descriptor);
  }
  if (options.force) {
    return true;
  }
  if (TERMINAL_PHASES.has(record.phase)) {
    return filtersPass && fingerprintChanged;
  }
  if (record.phase === "needs_attention") {
    return Boolean(options.retry) || (filtersPass && fingerprintChanged);
  }
  if (record.phase === "locally_verified") {
    return Boolean(options.retry) || (filtersPass && fingerprintChanged) ||
      (filtersPass && descriptor.workflow.externalWrites && record.commit);
  }
  if (ACTIVE_PHASES.has(record.phase)) {
    return true;
  }
  return matchesWorkItemFilters(descriptor.project, descriptor.workItem);
}

function matchesItem(workItem, itemFilter) {
  if (!itemFilter) {
    return true;
  }
  const wanted = String(itemFilter).toLowerCase();
  return [workItem.id, workItem.code].some((value) => String(value).toLowerCase() === wanted);
}

function safeFilePart(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "item";
}

function makeInitialRecord(descriptor, runNumber = 1) {
  return {
    key: descriptor.key,
    itemId: String(descriptor.workItem.id),
    code: descriptor.workItem.code,
    projectId: String(descriptor.project.id),
    repositoryName: descriptor.repositoryName,
    targetBranch: descriptor.targetBranch || "",
    title: descriptor.workItem.title,
    fingerprint: descriptor.fingerprint,
    phase: "discovered",
    runNumber,
    attempts: 0,
    setupComplete: false,
    plan: null,
    tasks: [],
    planVersion: 0,
    planHash: "",
    planHistory: [],
    planApproved: null,
    planSource: "",
    planFeedback: "",
    planCreatedAt: "",
    branch: null,
    baseRef: null,
    baseSha: null,
    worktree: null,
    worktreeCleaned: false,
    commit: null,
    lastAgentResult: null,
    lastVerification: null,
    pushed: false,
    pushOutput: "",
    mr: null,
    external: {
      workingStatus: false,
      reviewStatus: false,
      planCommentHash: "",
      planCommentFormatVersion: 0,
      commentHash: ""
    },
    lastError: null,
    lastFailureCommentHash: ""
  };
}

export function planHash(plan) {
  return sha256(stableStringify(plan));
}

export function findRecordByItemSelector(records, selector) {
  const raw = String(selector || "").trim();
  const wanted = raw.toLowerCase();
  const list = Array.isArray(records) ? records : Object.values(records || {});
  const exactKey = list.find((record) => String(record.key) === raw);
  if (exactKey) {
    return exactKey;
  }
  const matches = list.filter((record) =>
    [record.code, record.itemId].some((value) => String(value || "").toLowerCase() === wanted)
  );
  if (!matches.length) {
    throw new Error(`No tracked work item matches "${selector}". Run "ai-bridge plan ${selector}" first.`);
  }
  if (matches.length > 1) {
    throw new Error(`Selector "${selector}" matches multiple work items; use a full state key.`);
  }
  return matches[0];
}

function tasksFromPlan(plan) {
  return plan.tasks.map((task, index) => ({
    index,
    id: task.id,
    title: task.title,
    description: task.description,
    acceptanceCriteria: task.acceptanceCriteria,
    testPlan: task.testPlan
  }));
}

function applyNewPlan(record, plan, descriptor, options = {}) {
  const previousVersion = Number(record.planVersion || 0);
  const history = [...(record.planHistory || [])];
  if (record.plan) {
    history.push({
      version: previousVersion || 1,
      hash: record.planHash || planHash(record.plan),
      plan: structuredClone(record.plan),
      source: record.planSource || "",
      feedback: record.planFeedback || "",
      createdAt: record.planCreatedAt || record.updatedAt || "",
      supersededReason: options.source || "revision"
    });
  }
  const version = previousVersion + 1;
  const hash = planHash(plan);
  return {
    plan: structuredClone(plan),
    tasks: tasksFromPlan(plan),
    planVersion: version,
    planHash: hash,
    planHistory: history.slice(-20),
    planApproved: null,
    planSource: options.source || "claude",
    planFeedback: options.feedback || "",
    planCreatedAt: options.at || "",
    fingerprint: descriptor.fingerprint,
    repositoryName: descriptor.repositoryName,
    targetBranch: descriptor.targetBranch || ""
  };
}

export function isPlanApprovalValid(record, descriptor) {
  const approval = record?.planApproved;
  return Boolean(
    approval &&
    record.plan &&
    record.planHash &&
    planHash(record.plan) === record.planHash &&
    approval.version === record.planVersion &&
    approval.planHash === record.planHash &&
    approval.fingerprint === descriptor.fingerprint &&
    approval.repositoryName === descriptor.repositoryName &&
    approval.targetBranch === String(descriptor.targetBranch || "")
  );
}

export class Bridge {
  constructor(config, options = {}) {
    this.config = config;
    this.pingcode = options.pingcode;
    this.codeup = options.codeup;
    this.runner = options.runner;
    this.stateStore = options.stateStore;
    this.logger = options.logger;
    this.clock = options.clock || (() => new Date());
    this.git = {
      resolveBaseRef,
      createWorktree,
      isValidWorktree,
      listChangedFiles,
      listRemoteBranches,
      commitAll,
      pushBranch,
      fetchBase,
      removeWorktree,
      diffStat,
      ...(options.git || {})
    };
    if (!this.pingcode || !this.runner || !this.stateStore) {
      throw new Error("Bridge requires pingcode, runner, and stateStore dependencies");
    }
  }

  async discover(options = {}) {
    const descriptors = [];
    const state = await this.stateStore.load();
    const branchCache = new Map();
    const effectiveExternalWrites =
      options.externalWrites ?? this.config.workflow.externalWrites;
    for (const project of this.config.pingcode.projects) {
      if (!project.id) {
        continue;
      }
      const workItems = await this.pingcode.listWorkItems(project);
      let activeReleaseIds = null;
      let activeReleasesById = null;
      if (project.releaseStageTypes?.length) {
        if (typeof this.pingcode.listReleases !== "function") {
          throw new Error("PingCode client does not support release filtering");
        }
        const releases = await this.pingcode.listReleases(project.id);
        const allowedStages = new Set(project.releaseStageTypes.map(String));
        const activeReleases = releases.filter((release) =>
          allowedStages.has(String(release.stageType || ""))
        );
        activeReleaseIds = new Set(activeReleases.map((release) => String(release.id)));
        activeReleasesById = new Map(
          activeReleases.map((release) => [String(release.id), release])
        );
      }
      for (const workItem of workItems) {
        if (!matchesItem(workItem, options.item)) {
          continue;
        }
        if (!matchesWorkItemType(project, workItem)) {
          continue;
        }
        if (
          activeReleaseIds &&
          !(workItem.releaseIds || []).some((releaseId) => activeReleaseIds.has(String(releaseId)))
        ) {
          continue;
        }
        const route = parseRoutingMetadata(workItem.description);
        if (project.routingTextRequired && !route.aiReady) {
          continue;
        }
        let repositoryName = project.repository;
        if (route.repository) {
          repositoryName = resolveRepositoryReference(
            route.repository,
            this.config.repositories
          );
          if (!repositoryName) {
            this.logger?.warn(
              `${workItem.code} skipped: unknown repository "${route.repository}"`
            );
            continue;
          }
        } else if (project.routingTextRequired) {
          this.logger?.warn(`${workItem.code} skipped: missing "代码库" in 【AI路由】`);
          continue;
        }
        const repositoryConfig = this.config.repositories[repositoryName];
        if (!repositoryConfig) {
          this.logger?.warn(
            `${workItem.code} skipped: repository "${repositoryName}" is not configured`
          );
          continue;
        }
        const linkedActiveReleases = (workItem.releaseIds || [])
          .map((releaseId) => activeReleasesById?.get(String(releaseId)))
          .filter(Boolean);
        const remote = repositoryConfig.remote || "origin";
        const branchCacheKey = `${repositoryName}:${remote}`;
        let branches = branchCache.get(branchCacheKey);
        if (!branches) {
          branches = await this.git.listRemoteBranches(repositoryConfig.path, remote, {
            refresh: Boolean(this.config.workflow.fetchBeforeRun)
          });
          branchCache.set(branchCacheKey, branches);
        }
        let targetBranch = route.targetBranch || "";
        if (!targetBranch && linkedActiveReleases.length) {
          const branchGroups = linkedActiveReleases.map((release) =>
            matchBranchesForRelease([release.name], branches)
          );
          const uniqueBranches = new Set(branchGroups.flat());
          if (branchGroups.every((group) => group.length === 1) && uniqueBranches.size === 1) {
            targetBranch = [...uniqueBranches][0];
          } else if (project.routingTextRequired) {
            this.logger?.warn(
              `${workItem.code} skipped: release "${linkedActiveReleases
                .map((release) => release.name)
                .join(", ")}" did not resolve consistently in ${repositoryName}; add "目标分支"`
            );
            continue;
          }
        }
        if (project.routingTextRequired && !targetBranch) {
          this.logger?.warn(`${workItem.code} skipped: no target branch could be resolved`);
          continue;
        }
        if (targetBranch && !branches.includes(targetBranch)) {
          this.logger?.warn(
            `${workItem.code} skipped: target branch "${targetBranch}" was not found in ${repositoryName}`
          );
          continue;
        }
        const routedRepository = targetBranch
          ? {
              ...repositoryConfig,
              baseBranch: targetBranch,
              baseRef: `refs/remotes/${remote}/${targetBranch}`
            }
          : repositoryConfig;
        const key = workItemKey(workItem);
        const descriptor = {
          key,
          workItem,
          project,
          repositoryName,
          repository: routedRepository,
          targetBranch,
          route,
          fingerprint: workItemFingerprint(workItem),
          workflow: { ...this.config.workflow, externalWrites: effectiveExternalWrites }
        };
        descriptor.existing = state.items[key];
        if (
          descriptor.existing?.phase === "plan_approved" &&
          !isPlanApprovalValid(descriptor.existing, descriptor)
        ) {
          const invalidated = await this.stateStore.updateItem(
            key,
            {
              phase: "awaiting_approval",
              planApproved: null,
              lastError: {
                message:
                  "Work item, release, repository, or target branch changed after plan approval; revise and approve the plan again.",
                at: this.clock().toISOString()
              }
            },
            {
              type: "approval_invalidated",
              message: "Approved plan context no longer matches the work item"
            }
          );
          state.items[key] = invalidated;
          descriptor.existing = invalidated;
        }
        descriptor.eligible = isEligible(descriptor, state, {
          ...options,
          externalWrites: effectiveExternalWrites
        });
        descriptors.push(descriptor);
      }
    }
    descriptors.sort((left, right) => {
      const projectOrder = this.config.pingcode.projects.findIndex(
        (project) => project.id === left.project.id
      ) - this.config.pingcode.projects.findIndex((project) => project.id === right.project.id);
      if (projectOrder !== 0) {
        return projectOrder;
      }
      return String(left.workItem.code).localeCompare(String(right.workItem.code));
    });
    return descriptors;
  }

  async sync(options = {}) {
    const descriptors = await this.discover(options);
    let created = 0;
    let updated = 0;
    for (const descriptor of descriptors) {
      const record = await this.stateStore.getItem(descriptor.key);
      if (!record) {
        await this.stateStore.initializeItem(descriptor.key, makeInitialRecord(descriptor), {
          type: "discovered",
          message: `${descriptor.workItem.code}: ${descriptor.workItem.title}`
        });
        created += 1;
      } else {
        await this.stateStore.updateItem(
          descriptor.key,
          {
            code: descriptor.workItem.code,
            title: descriptor.workItem.title,
            lastSeenStatusId: descriptor.workItem.statusId,
            lastSeenStatusName: descriptor.workItem.statusName
          },
          {
            type: "synced",
            message: `Observed status ${descriptor.workItem.statusName || descriptor.workItem.statusId || "unknown"}`
          }
        );
        updated += 1;
      }
    }
    await this.stateStore.appendCycle({
      type: "sync",
      discovered: descriptors.length,
      created,
      updated
    });
    return { discovered: descriptors.length, created, updated, items: descriptors };
  }

  async runOnce(options = {}) {
    const externalWrites = options.externalWrites ?? this.config.workflow.externalWrites;
    const validation = await validateConfig(this.config, { externalWrites });
    if (validation.errors.length) {
      throw new ConfigValidationError(validation.errors);
    }
    const cycleStartedAt = this.clock().toISOString();
    const descriptors = await this.discover({ ...options, externalWrites });
    const candidates = descriptors.filter((descriptor) => descriptor.eligible);
    if (options.dryRun) {
      return {
        dryRun: true,
        cycleStartedAt,
        discovered: descriptors.length,
        candidates: candidates.map((descriptor) => ({
          key: descriptor.key,
          code: descriptor.workItem.code,
          title: descriptor.workItem.title,
          status: descriptor.workItem.statusName || descriptor.workItem.statusId,
          repository: descriptor.repositoryName,
          phase: descriptor.existing?.phase || "new"
        }))
      };
    }

    const configuredLimit = Number(options.limit || this.config.workflow.maxItemsPerCycle || 1);
    const selected = candidates.slice(0, configuredLimit);
    const processed = [];
    const errors = [];
    for (const descriptor of selected) {
      try {
        const record = await this.processItem(descriptor, { ...options, externalWrites });
        processed.push({
          key: descriptor.key,
          code: descriptor.workItem.code,
          title: descriptor.workItem.title,
          phase: record.phase,
          branch: record.branch,
          commit: record.commit?.sha || "",
          mr: record.mr || null
        });
      } catch (error) {
        const message = redactSecrets(error.message, secretValues(this.config));
        errors.push({
          key: descriptor.key,
          code: descriptor.workItem.code,
          title: descriptor.workItem.title,
          message
        });
        this.logger?.error(`Item ${descriptor.workItem.code} needs attention: ${message}`);
      }
    }
    const summary = {
      cycleStartedAt,
      finishedAt: this.clock().toISOString(),
      discovered: descriptors.length,
      eligible: candidates.length,
      selected: selected.length,
      processed,
      errors
    };
    await this.stateStore.appendCycle({
      type: "run",
      discovered: summary.discovered,
      eligible: summary.eligible,
      processed: processed.map((entry) => ({
        key: entry.key,
        phase: entry.phase,
        commit: entry.commit
      })),
      errors: errors.map((entry) => ({ key: entry.key, message: truncate(entry.message, 1000) }))
    });
    return summary;
  }

  async watch(options = {}) {
    const interval = Number(options.intervalMs || this.config.workflow.pollIntervalMs || 60000);
    let cycle = 0;
    while (!options.signal?.aborted) {
      cycle += 1;
      try {
        const result = await this.runOnce({ ...options, cycle });
        options.onCycle?.(result);
      } catch (error) {
        this.logger?.error(`Cycle ${cycle} failed: ${redactSecrets(error.message, secretValues(this.config))}`);
        options.onError?.(error);
      }
      if (options.signal?.aborted) {
        break;
      }
      try {
        await sleep(interval, options.signal);
      } catch {
        break;
      }
    }
  }

  async #descriptorForItem(itemFilter, options = {}) {
    if (!itemFilter) {
      throw new Error("A work item id or code is required");
    }
    const descriptors = await this.discover({ ...options, item: itemFilter });
    if (!descriptors.length) {
      throw new Error(
        `No route-ready work item matches "${itemFilter}". Check AI路由 text, assignee, type, priority, release, repository, and target branch.`
      );
    }
    return descriptors[0];
  }

  async #prepareRevisionWorkspace(record) {
    if (!record) {
      throw new Error("No plan exists for this work item");
    }
    let worktreeChanges = [];
    if (record.worktree && (await this.git.isValidWorktree(record.worktree))) {
      worktreeChanges = await this.git.listChangedFiles(record.worktree);
    }
    if (!record.commit && !worktreeChanges.length) {
      return record;
    }
    const archive = {
      runNumber: record.runNumber || 1,
      branch: record.branch || "",
      commit: record.commit?.sha || "",
      worktree: record.worktree || "",
      uncommittedFiles: worktreeChanges.length,
      planVersion: record.planVersion || 0,
      archivedAt: this.clock().toISOString()
    };
    return this.stateStore.updateItem(
      record.key,
      (current) => ({
        runNumber: Number(current.runNumber || 1) + 1,
        branch: null,
        baseRef: null,
        baseSha: null,
        worktree: null,
        worktreeCleaned: false,
        commit: null,
        pushed: false,
        pushOutput: "",
        mr: null,
        lastAgentResult: null,
        lastVerification: null,
        attempts: 0,
        setupComplete: false,
        planApproved: null,
        previousAttempts: [...(current.previousAttempts || []), archive].slice(-20),
        external: {
          ...(current.external || {}),
          reviewStatus: false,
          attentionStatus: false,
          handoffStatus: false,
          commentHash: ""
        },
        lastError: null
      }),
      {
        type: "revision_workspace_archived",
        message: `Previous worktree retained at ${archive.worktree || "(none)"}; revision will use a new isolated worktree`
      }
    );
  }

  async planItem(itemFilter, options = {}) {
    const descriptor = await this.#descriptorForItem(itemFilter, options);
    const existing = await this.stateStore.getItem(descriptor.key);
    if (existing?.plan) {
      const externalWrites =
        options.externalWrites ?? this.config.workflow.externalWrites;
      let record = await this.#ensurePlanComment(existing, descriptor, { externalWrites });
      if (record.phase === "awaiting_approval" || record.phase === "planned") {
        await this.#cleanupWorktree(record, this.config.repositories[record.repositoryName]);
        record = await this.stateStore.getItem(record.key);
      }
      return record;
    }
    return this.processItem(descriptor, { ...options, planOnly: true });
  }

  async revisePlan(itemFilter, feedback, options = {}) {
    if (!String(feedback || "").trim()) {
      throw new Error("Plan revision requires non-empty reviewer feedback");
    }
    const descriptor = await this.#descriptorForItem(itemFilter, options);
    const existing = await this.stateStore.getItem(descriptor.key);
    if (!existing?.plan) {
      throw new Error(`No existing plan to revise for ${descriptor.workItem.code}`);
    }
    await this.#prepareRevisionWorkspace(existing);
    return this.processItem(descriptor, {
      ...options,
      planOnly: true,
      revisionFeedback: String(feedback).trim()
    });
  }

  async approvePlan(itemFilter, options = {}) {
    const records = await this.stateStore.listItems();
    const record = findRecordByItemSelector(records, itemFilter);
    if (!record.plan || !record.planVersion) {
      throw new Error(`No plan exists for ${record.code}; run "ai-bridge plan ${record.code}" first.`);
    }
    try {
      validatePlan(record.plan);
    } catch (error) {
      throw new Error(
        `Cannot approve invalid plan v${record.planVersion} for ${record.code}: ${error.message}. Use plan revise or plan edit first.`
      );
    }
    const requestedVersion =
      options.version === undefined ? record.planVersion : Number(options.version);
    if (requestedVersion !== record.planVersion) {
      throw new Error(
        `Plan version mismatch: current is v${record.planVersion}, requested v${options.version}`
      );
    }
    const currentHash = planHash(record.plan);
    if (record.planHash && record.planHash !== currentHash) {
      throw new Error(
        "Plan content was modified without creating a new version; use plan edit so it can be validated and versioned."
      );
    }
    if (!["awaiting_approval", "planned", "plan_approved"].includes(record.phase)) {
      throw new Error(
        `Plan v${record.planVersion} for ${record.code} cannot be approved in phase "${record.phase}"; run "ai-bridge plan ${record.code}" or "ai-bridge plan revise ${record.code}" first.`
      );
    }
    const approval = {
      version: record.planVersion,
      planHash: currentHash,
      fingerprint: record.fingerprint,
      repositoryName: record.repositoryName,
      targetBranch: record.targetBranch || "",
      approvedAt: this.clock().toISOString()
    };
    return this.stateStore.updateItem(
      record.key,
      {
        planHash: currentHash,
        planApproved: approval,
        phase: "plan_approved",
        lastError: null
      },
      {
        type: "plan_approved",
        message: `Approved plan v${record.planVersion} (${currentHash.slice(0, 12)})`
      }
    );
  }

  async importEditedPlan(itemFilter, incomingPlan, options = {}) {
    validatePlan(incomingPlan);
    const records = await this.stateStore.listItems();
    let record = findRecordByItemSelector(records, itemFilter);
    record = await this.#prepareRevisionWorkspace(record);
    const project = this.config.pingcode.projects.find(
      (entry) => String(entry.id) === String(record.projectId)
    );
    if (!project) {
      throw new Error(`PingCode project ${record.projectId} is not configured`);
    }
    const descriptor = {
      key: record.key,
      project,
      repositoryName: record.repositoryName,
      targetBranch: record.targetBranch || "",
      fingerprint: record.fingerprint,
      workItem: {
        id: record.itemId,
        code: record.code,
        title: record.title
      }
    };
    let recordUpdated = await this.stateStore.updateItem(
      record.key,
      (current) => ({
        ...applyNewPlan(current, incomingPlan, descriptor, {
          source: "human-edit",
          feedback: options.feedback || "",
          at: this.clock().toISOString()
        }),
        phase: this.config.workflow.requirePlanApproval === false
          ? "planned"
          : "awaiting_approval",
        lastError: null
      }),
      {
        type: "plan_edited",
        message: `Saved edited plan v${record.planVersion + 1}; approval is required again`
      }
    );
    recordUpdated = await this.#ensurePlanComment(recordUpdated, descriptor, {
      externalWrites: options.externalWrites
    });
    return this.stateStore.getItem(record.key);
  }

  async processItem(descriptor, options = {}) {
    const lock = await acquireProcessLock(this.config.stateDir, descriptor.key);
    if (!lock) {
      throw new Error(
        `${descriptor.workItem.code}: another ai-bridge process is already working on this item`
      );
    }
    try {
      return await this.#processItemLocked(descriptor, options);
    } finally {
      await lock.release();
    }
  }

  async #processItemLocked(descriptor, options = {}) {
    const externalWrites = options.externalWrites ?? this.config.workflow.externalWrites;
    const { workItem, project, repository, repositoryName, key } = descriptor;
    const statusConfig = statusConfigForWorkItem(project, workItem);
    if (!repository) {
      throw new NeedsAttentionError(`Repository "${repositoryName}" is not configured`);
    }
    const outputDir = path.join(
      this.config.stateDir,
      "runs",
      `${safeFilePart(workItem.code)}-${shortHash(key, 8)}`
    );
    await mkdir(outputDir, { recursive: true });

    let record = await this.#prepareRecord(descriptor, options);
    const secrets = secretValues(this.config);
    const log = this.logger?.child?.(workItem.code) || this.logger;
    try {
      if (
        ACTIVE_PHASES.has(record.phase) &&
        record.fingerprint !== descriptor.fingerprint
      ) {
        throw new NeedsAttentionError(
          "Work item description, priority, or release changed while work was in progress; retry to start from the new route"
        );
      }
      if (this.config.workflow.fetchBeforeRun) {
        await this.git.fetchBase(repository.path, repository.remote || "origin", repository.baseBranch);
      }
      const base = await this.git.resolveBaseRef(repository.path, repository);
      const branchName = record.branch || this.#branchName(workItem, repository, record.runNumber);
      const worktreePath = record.worktree || path.join(
        this.config.stateDir,
        "worktrees",
        safeFilePart(repositoryName),
        `${safeFilePart(workItem.code)}-${shortHash(key, 8)}${record.runNumber > 1 ? `-r${record.runNumber}` : ""}`
      );
      if (!(await this.git.isValidWorktree(worktreePath))) {
        if (record.worktree || await pathExists(worktreePath)) {
          await rm(worktreePath, { recursive: true, force: true });
        }
        await this.git.createWorktree({
          repoPath: repository.path,
          worktreePath,
          branchName,
          baseRef: record.baseRef || base.ref
        });
      }
      record = await this.stateStore.updateItem(
        key,
        {
          phase: "worktree_ready",
          branch: branchName,
          baseRef: record.baseRef || base.ref,
          baseSha: record.baseSha || base.sha,
          worktree: worktreePath,
          worktreeCleaned: false,
          repositoryName,
          targetBranch: descriptor.targetBranch || "",
          fingerprint: descriptor.fingerprint,
          lastError: null
        },
        {
          type: "worktree_ready",
          message: `${branchName} from ${record.baseRef || base.ref}`
        }
      );

      const revisingPlan = Boolean(options.revisionFeedback && record.plan);
      if (!record.plan || revisingPlan) {
        const agentRepository = { ...repository, path: worktreePath };
        const plan = await this.runner.plan({
          workItem,
          repository: agentRepository,
          repositoryName,
          previousPlan: revisingPlan ? record.plan : undefined,
          feedback: revisingPlan ? options.revisionFeedback : undefined,
          outputDir,
          timeoutMs: this.config.runner.timeoutMs
        });
        record = await this.stateStore.updateItem(
          key,
          (current) => ({
            ...applyNewPlan(current, plan, descriptor, {
              source: "claude",
              feedback: revisingPlan ? options.revisionFeedback : "",
              at: this.clock().toISOString()
            }),
            phase: this.config.workflow.requirePlanApproval === false
              ? "planned"
              : "awaiting_approval"
          }),
          {
            type: revisingPlan ? "plan_revised" : "plan_created",
            message: revisingPlan
              ? `Plan v${record.planVersion} revised with ${plan.tasks.length} task(s)`
              : `${plan.tasks.length} task(s): ${plan.summary}`
          }
        );
      }

      record = await this.#ensurePlanComment(record, descriptor, { externalWrites });

      const requireApproval = this.config.workflow.requirePlanApproval !== false;
      if (options.planOnly) {
        const nextPhase = requireApproval ? "awaiting_approval" : "planned";
        if (record.phase !== nextPhase) {
          record = await this.stateStore.updateItem(
            key,
            { phase: nextPhase, planApproved: null, lastError: null },
            { type: "plan_only_complete", message: `Plan v${record.planVersion} is ready` }
          );
        }
        await this.#cleanupWorktree(record, repository);
        return await this.stateStore.getItem(key);
      }
      if (requireApproval && !isPlanApprovalValid(record, descriptor)) {
        record = await this.stateStore.updateItem(
          key,
          {
            phase: "awaiting_approval",
            planApproved: null,
            lastError: null
          },
          {
            type: "awaiting_approval",
            message: `Plan v${record.planVersion} requires explicit approval`
          }
        );
        await this.#cleanupWorktree(record, repository);
        return await this.stateStore.getItem(key);
      }

      if (
        externalWrites &&
        this.config.workflow.updatePingCodeStatus &&
        statusConfig.workingStatusId &&
        !record.external?.workingStatus
      ) {
        await this.pingcode.updateStatus(project, workItem.id, statusConfig.workingStatusId);
        record = await this.stateStore.updateItem(
          key,
          (current) => ({
            external: { ...(current.external || {}), workingStatus: true }
          }),
          { type: "pingcode_status", message: `Moved to in-progress state ${statusConfig.workingStatusId}` }
        );
      }

      if (repository.setupCommands?.length && !record.setupComplete && !record.commit) {
        const setup = await this.#runCommandSpecs(
          repository.setupCommands,
          {
            cwd: worktreePath,
            outputDir,
            prefix: "setup",
            timeoutMs: repository.commandTimeoutMs,
            env: repository.env
          }
        );
        if (!setup.passed) {
          throw new NeedsAttentionError(`Repository setup command failed\n${summarizeVerification(setup)}`, {
            verification: setup
          });
        }
        record = await this.stateStore.updateItem(
          key,
          { setupComplete: true },
          { type: "setup_passed", message: "Repository setup commands passed" }
        );
      }

      if (!record.commit) {
        const verifyCommands = repository.verifyCommands || [];
        if (this.config.workflow.requireTests && !verifyCommands.length) {
          throw new NeedsAttentionError(
            `Repository ${repositoryName} has no verifyCommands, but workflow.requireTests is true`
          );
        }
        let attempt = Number(record.attempts || 0);
        if (attempt >= this.config.workflow.maxAttempts) {
          if (!options.retry) {
            throw new NeedsAttentionError(
              `Development attempts exhausted (${attempt}/${this.config.workflow.maxAttempts}). Re-run with --retry to try again.`
            );
          }
          attempt = 0;
        }
        let lastFailure = record.lastVerification ? summarizeVerification(record.lastVerification) : "";
        let verified = false;
        while (attempt < this.config.workflow.maxAttempts && !verified) {
          attempt += 1;
          record = await this.stateStore.updateItem(
            key,
            { attempts: attempt, phase: "worktree_ready" },
            { type: "development_started", message: `Attempt ${attempt}/${this.config.workflow.maxAttempts}` }
          );
          let agentResult;
          try {
            agentResult = await this.runner.develop({
              workItem,
              plan: record.plan,
              repository: { ...repository, path: worktreePath },
              repositoryName,
              previousFailure: lastFailure,
              attempt,
              maxAttempts: this.config.workflow.maxAttempts,
              planVersion: record.planVersion,
              planApproval: record.planApproved,
              outputDir,
              timeoutMs: this.config.runner.timeoutMs
            });
          } catch (error) {
            lastFailure = `Agent execution failed: ${redactSecrets(error.message, secrets)}`;
            record = await this.stateStore.updateItem(
              key,
              { lastFailure },
              { type: "development_error", message: truncate(lastFailure, 3000) }
            );
            if (attempt < this.config.workflow.maxAttempts) {
              continue;
            }
            throw new NeedsAttentionError(lastFailure);
          }
          record = await this.stateStore.updateItem(
            key,
            {
              lastAgentResult: {
                status: agentResult.status,
                summary: agentResult.summary,
                changes: agentResult.changes,
                tests: agentResult.tests,
                risks: agentResult.risks,
                blockers: agentResult.blockers
              }
            },
            { type: "development_result", message: `${agentResult.status}: ${agentResult.summary}` }
          );
          if (agentResult.status === "blocked") {
            const blockers = agentResult.blockers?.length
              ? agentResult.blockers.join("; ")
              : agentResult.summary;
            throw new NeedsAttentionError(`AI reported blocked: ${blockers}`);
          }
          const changedFiles = await this.git.listChangedFiles(worktreePath);
          if (!changedFiles.length) {
            lastFailure = "AI reported implemented, but no worktree changes were found.";
            record = await this.stateStore.updateItem(
              key,
              { lastFailure },
              { type: "verification_failed", message: lastFailure }
            );
            continue;
          }
          log?.info(`Verifying ${changedFiles.length} changed file(s), attempt ${attempt}`);
          const verification = await this.#runVerification(
            repository,
            worktreePath,
            outputDir,
            attempt
          );
          record = await this.stateStore.updateItem(
            key,
            {
              lastVerification: verification,
              lastFailure: verification.passed ? "" : summarizeVerification(verification)
            },
            {
              type: verification.passed ? "verification_passed" : "verification_failed",
              message: verification.passed
                ? `${verification.results.length} command(s) passed`
                : summarizeVerification(verification)
            }
          );
          if (verification.passed) {
            verified = true;
          } else {
            lastFailure = summarizeVerification(verification);
          }
        }
        if (!verified) {
          throw new NeedsAttentionError(
            `Verification still fails after ${attempt} attempt(s).\n${truncate(lastFailure, 6000)}`
          );
        }
        const commit = await this.git.commitAll(worktreePath, makeCommitMessage(workItem), {
          timeoutMs: repository.commandTimeoutMs
        });
        if (!commit.committed) {
          throw new NeedsAttentionError("Verification passed, but Git reported no changes to commit.");
        }
        const diffSummary = await this.git.diffStat(worktreePath, record.baseRef);
        record = await this.stateStore.updateItem(
          key,
          {
            phase: "verified",
            commit: { ...commit, diffSummary }
          },
          { type: "commit_created", message: `${commit.sha.slice(0, 12)} (${commit.files.length} files)` }
        );
      }

      if (!externalWrites) {
        record = await this.stateStore.updateItem(
          key,
          { phase: "locally_verified", lastError: null },
          { type: "locally_verified", message: "Local verification complete; external writes disabled" }
        );
        await this.#cleanupWorktree(record, repository);
        return await this.stateStore.getItem(key);
      }

      if (this.config.workflow.pushBranch !== false && !record.pushed) {
        const pushOutput = await this.git.pushBranch(
          worktreePath,
          repository.remote || "origin",
          record.branch
        );
        record = await this.stateStore.updateItem(
          key,
          { pushed: true, pushOutput: redactSecrets(pushOutput, secrets), phase: "pushed" },
          { type: "branch_pushed", message: `${repository.remote || "origin"}/${record.branch}` }
        );
      }

      if (this.config.workflow.createMergeRequest !== false && !record.mr) {
        if (!this.codeup) {
          throw new NeedsAttentionError("Codeup client is not configured");
        }
        let mr = null;
        if (record.pushed && typeof this.codeup.findOpenMergeRequest === "function") {
          mr = await this.codeup.findOpenMergeRequest(repository, {
            sourceBranch: record.branch,
            targetBranch: repository.baseBranch
          }).catch(() => null);
        }
        const reused = Boolean(mr);
        if (!mr) {
          const description = buildMergeRequestDescription({
            workItem,
            record,
            verification: record.lastVerification,
            diffSummary: record.commit?.diffSummary || ""
          });
          mr = await this.codeup.createMergeRequest(repository, {
            sourceBranch: record.branch,
            targetBranch: repository.baseBranch,
            title: `${workItem.code}: ${workItem.title}`,
            description
          });
        }
        record = await this.stateStore.updateItem(
          key,
          { phase: "review_requested", mr },
          {
            type: reused ? "merge_request_reused" : "merge_request_created",
            message: mr.url || `#${mr.id}`
          }
        );
      }

      if (
        externalWrites &&
        this.config.workflow.updatePingCodeStatus &&
        statusConfig.reviewStatusId &&
        record.mr &&
        !record.external?.reviewStatus
      ) {
        await this.pingcode.updateStatus(project, workItem.id, statusConfig.reviewStatusId);
        record = await this.stateStore.updateItem(
          key,
          (current) => ({
            external: { ...(current.external || {}), reviewStatus: true }
          }),
          { type: "pingcode_status", message: `Moved to review state ${statusConfig.reviewStatusId}` }
        );
      }

      if (this.config.workflow.commentOnPingCode !== false) {
        const comment = buildPingCodeComment({ workItem, record, verification: record.lastVerification });
        const commentHash = sha256(comment);
        if (record.external?.commentHash !== commentHash) {
          await this.pingcode.createComment(project, workItem.id, comment);
          record = await this.stateStore.updateItem(
            key,
            (current) => ({
              external: { ...(current.external || {}), commentHash },
              phase: "reported",
              lastError: null
            }),
            { type: "pingcode_comment_added", message: `Delivery summary posted (${comment.length} chars)` }
          );
        }
      }
      if (record.phase !== "reported") {
        record = await this.stateStore.updateItem(
          key,
          { phase: "reported", lastError: null, lastFailureCommentHash: "" },
          { type: "reported", message: "Delivery workflow complete" }
        );
      }
      if (
        externalWrites &&
        this.config.workflow.updatePingCodeStatus &&
        statusConfig.handoffStatusId &&
        !record.external?.handoffStatus
      ) {
        await this.pingcode.updateStatus(project, workItem.id, statusConfig.handoffStatusId);
        record = await this.stateStore.updateItem(
          key,
          (current) => ({
            external: { ...(current.external || {}), handoffStatus: true }
          }),
          {
            type: "pingcode_status",
            message: `Moved to handoff state ${statusConfig.handoffStatusId}`
          }
        );
      }
      await this.#cleanupWorktree(record, repository);
      return await this.stateStore.getItem(key);
    } catch (error) {
      const message = redactSecrets(error.message || String(error), secrets);
      record = await this.stateStore.updateItem(
        key,
        {
          phase: "needs_attention",
          lastError: { message: truncate(message, 8000), at: this.clock().toISOString() }
        },
        { type: "needs_attention", message }
      );
      if (externalWrites) {
        await this.#reportFailure(record, descriptor, message, options);
      }
      throw error;
    }
  }

  async #ensurePlanComment(record, descriptor, options = {}) {
    const externalWrites =
      options.externalWrites ?? this.config.workflow.externalWrites;
    if (
      !externalWrites ||
      this.config.workflow.commentOnPingCode === false ||
      !record.plan ||
      (
        record.external?.planCommentVersion === record.planVersion &&
        record.external?.planCommentFormatVersion === PLAN_COMMENT_FORMAT_VERSION
      )
    ) {
      return record;
    }
    const planComment = buildPlanComment({
      workItem: descriptor.workItem,
      plan: record.plan,
      tasks: record.tasks,
      version: record.planVersion,
      feedback: record.planFeedback,
      planHashValue: record.planHash
    });
    const planCommentHash = sha256(planComment);
    const parts = splitCommentParts(planComment);
    for (let index = 0; index < parts.length; index += 1) {
      const partHeader =
        parts.length > 1
          ? `_AI 计划 v${record.planVersion} · 第 ${index + 1}/${parts.length} 部分_`
          : "";
      await this.pingcode.createComment(
        descriptor.project,
        descriptor.workItem.id,
        [partHeader, parts[index]].filter(Boolean).join("\n\n")
      );
    }
    const recoverFromCommentFailure =
      record.phase === "needs_attention" &&
      /\/v2\/comments/.test(record.lastError?.message || "");
    return this.stateStore.updateItem(
      record.key,
      (current) => ({
        external: {
          ...(current.external || {}),
          planCommentHash,
          planCommentVersion: record.planVersion,
          planCommentFormatVersion: PLAN_COMMENT_FORMAT_VERSION,
          planCommentParts: parts.length
        },
        ...(recoverFromCommentFailure
          ? {
              phase:
                this.config.workflow.requirePlanApproval === false
                  ? "planned"
                  : "awaiting_approval",
              planApproved: null,
              lastError: null
            }
          : {})
      }),
      {
        type: "pingcode_plan_comment_added",
        message: `Plan v${record.planVersion} posted in ${parts.length} comment part(s)`
      }
    );
  }

  async #prepareRecord(descriptor, options) {
    const existing = await this.stateStore.getItem(descriptor.key);
    if (!existing) {
      return this.stateStore.initializeItem(descriptor.key, makeInitialRecord(descriptor), {
        type: "discovered",
        message: `${descriptor.workItem.code}: ${descriptor.workItem.title}`
      });
    }
    if (options.revisionFeedback && existing.plan) {
      return existing;
    }
    const fingerprintChanged = existing.fingerprint !== descriptor.fingerprint;
    const resettable = TERMINAL_PHASES.has(existing.phase) ||
      existing.phase === "needs_attention" ||
      existing.phase === "discovered" ||
      existing.phase === "locally_verified";
    const shouldReset = resettable && (fingerprintChanged || options.force);
    if (!shouldReset && !(options.retry && existing.phase === "needs_attention" && !existing.commit)) {
      return existing;
    }
    if (options.retry && existing.phase === "needs_attention" && !existing.commit && !fingerprintChanged) {
      return this.stateStore.updateItem(
        descriptor.key,
        {
          phase: existing.worktree ? "worktree_ready" : "discovered",
          attempts: 0,
          lastError: null,
          lastFailure: ""
        },
        { type: "manual_retry", message: "Retry requested; attempt counter reset" }
      );
    }
    const needsNewWorktree =
      fingerprintChanged &&
      Boolean(existing.worktree || existing.branch || existing.commit || existing.mr);
    const runNumber = needsNewWorktree
      ? Number(existing.runNumber || 1) + 1
      : Number(existing.runNumber || 1);
    const fresh = makeInitialRecord(descriptor, runNumber);
    return this.stateStore.updateItem(
      descriptor.key,
      {
        ...fresh,
        previousRun: {
          phase: existing.phase,
          fingerprint: existing.fingerprint,
          branch: existing.branch,
          commit: existing.commit?.sha || "",
          mr: existing.mr || null,
          at: this.clock().toISOString()
        }
      },
      {
        type: "record_reset",
        message: fingerprintChanged ? "Work item content changed" : "Forced rerun"
      }
    );
  }

  #branchName(workItem, repository, runNumber) {
    const baseName = makeBranchName(workItem, repository.branchPrefix || this.config.workflow.branchPrefix);
    return runNumber > 1 ? `${baseName}-r${runNumber}` : baseName;
  }

  async #runVerification(repository, cwd, outputDir, attempt) {
    return this.#runCommandSpecs(repository.verifyCommands || [], {
      cwd,
      outputDir,
      prefix: `verify-attempt-${attempt}`,
      timeoutMs: repository.commandTimeoutMs,
      env: repository.env
    });
  }

  async #runCommandSpecs(specs, options) {
    const results = [];
    for (let index = 0; index < specs.length; index += 1) {
      const spec = parseCommandSpec(specs[index], index);
      const timeoutMs = spec.timeoutMs || options.timeoutMs || 900000;
      const result = await runCommand(spec.command, [], {
        cwd: options.cwd,
        shell: true,
        timeoutMs,
        env: { ...(options.env || {}), ...spec.env }
      });
      const output = redactSecrets(`${result.stdout}${result.stderr}`, secretValues(this.config));
      const logPath = path.join(
        options.outputDir,
        `${options.prefix}-${index + 1}-${safeFilePart(spec.name)}.log`
      );
      await writeFile(
        logPath,
        `$ ${spec.command}\n\n${output}\n`,
        "utf8"
      );
      const entry = {
        name: spec.name,
        command: spec.command,
        ok: result.ok,
        code: result.code,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        output: truncate(output, 12000),
        logPath
      };
      results.push(entry);
      if (!result.ok && !spec.continueOnError) {
        break;
      }
    }
    return {
      passed: results.length === specs.length && results.every((result) => result.ok),
      results,
      ranAt: this.clock().toISOString()
    };
  }

  async #reportFailure(record, descriptor, message, options) {
    const { workItem, project } = descriptor;
    const statusConfig = statusConfigForWorkItem(project, workItem);
    const secrets = secretValues(this.config);
    if (
      this.config.workflow.updatePingCodeStatus &&
      statusConfig.needsAttentionStatusId &&
      !record.external?.attentionStatus
    ) {
      try {
        await this.pingcode.updateStatus(
          project,
          workItem.id,
          statusConfig.needsAttentionStatusId
        );
        await this.stateStore.updateItem(
          record.key,
          (current) => ({
            external: { ...(current.external || {}), attentionStatus: true }
          }),
          { type: "pingcode_status", message: `Moved to needs-attention state ${statusConfig.needsAttentionStatusId}` }
        );
      } catch (reportError) {
        const reportMessage = redactSecrets(reportError.message, secrets);
        this.logger?.warn(`${workItem.code} needs-attention status could not be updated: ${reportMessage}`);
        await this.stateStore.updateItem(
          record.key,
          {},
          { type: "pingcode_report_failed", message: reportMessage }
        ).catch(() => {});
      }
    }
    try {
      if (this.config.workflow.commentOnPingCode) {
        const failureHash = sha256(message);
        const current = await this.stateStore.getItem(record.key);
        if (current?.lastFailureCommentHash !== failureHash) {
          const comment = [
            "【执行方案】",
            "",
            "已完成：",
            `- 未完成，流程在 \`${current?.phase || "needs_attention"}\` 阶段中断（分支：\`${current?.branch || "-"}\`）`,
            "",
            "修改文件：",
            current?.worktree
              ? "- 未自动提交；请检查本地隔离 worktree 中的实际改动"
              : "- 无",
            "",
            "验证结果：",
            "- 失败",
            "",
            "原因：",
            "```text",
            truncate(message, 5000),
            "```"
          ].join("\n");
          await this.pingcode.createComment(project, workItem.id, comment);
          await this.stateStore.updateItem(
            record.key,
            { lastFailureCommentHash: failureHash },
            { type: "pingcode_failure_comment_added", message: "Failure summary posted" }
          );
        }
      }
    } catch (reportError) {
      const reportMessage = redactSecrets(reportError.message, secrets);
      this.logger?.warn(`${workItem.code} failure could not be reported to PingCode: ${reportMessage}`);
      await this.stateStore.updateItem(
        record.key,
        {},
        { type: "pingcode_report_failed", message: reportMessage }
      ).catch(() => {});
    }
  }

  async #cleanupWorktree(record, repository) {
    if (this.config.workflow.keepWorktreeOnSuccess) {
      return;
    }
    if (!record.worktree || record.worktreeCleaned) {
      return;
    }
    if (!(await this.git.isValidWorktree(record.worktree))) {
      return;
    }
    const changes = await this.git.listChangedFiles(record.worktree);
    if (changes.length) {
      await this.stateStore.updateItem(
        record.key,
        {},
        { type: "cleanup_skipped", message: `${changes.length} uncommitted file(s) remain in worktree` }
      );
      return;
    }
    try {
      await this.git.removeWorktree(repository.path, record.worktree);
      await this.stateStore.updateItem(
        record.key,
        { worktreeCleaned: true },
        { type: "worktree_cleaned", message: "Temporary worktree removed; branch retained" }
      );
    } catch (error) {
      await this.stateStore.updateItem(
        record.key,
        {},
        { type: "cleanup_failed", message: error.message }
      );
    }
  }
}

export const workflowInternals = {
  buildMergeRequestDescription,
  buildPlanComment,
  buildPingCodeComment,
  isEligible,
  summarizeVerification
};
