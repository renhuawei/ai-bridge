import { rename, writeFile } from "node:fs/promises";

function placeholderId(value) {
  return !value || String(value).startsWith("REPLACE_WITH_");
}

function publicReference(item) {
  return {
    id: item.id,
    name: item.name,
    identifier: item.identifier || "",
    type: item.type || ""
  };
}

function parseListOption(value, fallback = []) {
  if (value === undefined || value === null) {
    return [...(fallback || [])];
  }
  return String(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function resolveNamedItem(items, selector, label) {
  const wanted = String(selector ?? "").trim().toLowerCase();
  if (!wanted) {
    throw new Error(`A ${label} is required`);
  }
  const matches = items.filter((item) =>
    [item.id, item.name, item.identifier]
      .filter(Boolean)
      .some((value) => String(value).trim().toLowerCase() === wanted)
  );
  if (!matches.length) {
    const available = items
      .map((item) => `${item.name} (${item.id})`)
      .join(", ");
    throw new Error(`Unknown ${label} "${selector}". Available: ${available || "(none)"}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous ${label} "${selector}": ${matches.map((item) => `${item.name} (${item.id})`).join(", ")}`
    );
  }
  return matches[0];
}

export function selectProjectEntry(entries, project, repository) {
  const existingIndex = entries.findIndex((entry) => String(entry?.id) === String(project.id));
  if (existingIndex >= 0) {
    return existingIndex;
  }
  const repositoryIndex = entries.findIndex(
    (entry) => entry?.repository === repository && placeholderId(entry?.id)
  );
  if (repositoryIndex >= 0) {
    return repositoryIndex;
  }
  return entries.length;
}

export async function inspectPingCodeProject(client, selector) {
  const projects = await client.listProjects();
  const project = resolveNamedItem(projects, selector, "PingCode project");
  const types = await client.listWorkItemTypes(project.id);
  const priorities = await client.listWorkItemPriorities(project.id);
  const detailedTypes = [];
  for (const type of types) {
    const states = await client.listWorkItemStates(project.id, type.id);
    detailedTypes.push({
      ...publicReference(type),
      states: states.map(publicReference)
    });
  }
  return {
    project: publicReference(project),
    types: detailedTypes,
    priorities: priorities.map(publicReference)
  };
}

export async function configurePingCodeProject(client, rawConfig, options) {
  if (!options.project) {
    throw new Error("--project is required");
  }
  if (!options.repository) {
    throw new Error("--repository is required");
  }
  if (!rawConfig.repositories?.[options.repository]) {
    throw new Error(
      `Repository "${options.repository}" is not defined in repositories. Available: ${Object.keys(rawConfig.repositories || {}).join(", ")}`
    );
  }
  const discovery = await inspectPingCodeProject(client, options.project);
  const requirementType = resolveNamedItem(
    discovery.types,
    options.requirementType,
    "requirement work item type"
  );
  const entries = Array.isArray(rawConfig.pingcode?.projects)
    ? rawConfig.pingcode.projects
    : [];
  const index = selectProjectEntry(entries, discovery.project, options.repository);
  const existing = entries[index] || {};
  const triggerInputs = parseListOption(options.trigger, existing.triggerStatuses);
  if (!triggerInputs.length) {
    throw new Error("--trigger is required (comma-separated status names or ids)");
  }
  if (!options.working) {
    throw new Error("--working is required");
  }
  const triggers = triggerInputs.map((selector) =>
    resolveNamedItem(requirementType.states, selector, "trigger status")
  );
  const working = resolveNamedItem(
    requirementType.states,
    options.working,
    "working status"
  );
  const attentionSelector = options.attention || existing.needsAttentionStatusId || "";
  const attention = attentionSelector
    ? resolveNamedItem(requirementType.states, attentionSelector, "needs-attention status")
    : null;
  const assigneeIds = options.assignee !== undefined
    ? parseListOption(options.assignee)
    : [...(existing.assigneeIds || [])];
  if (options.assignee === undefined && !assigneeIds.length && client.getCurrentUser) {
    try {
      const currentUser = await client.getCurrentUser();
      if (currentUser.id) {
        assigneeIds.push(currentUser.id);
      }
    } catch {
      // Personal account scope may be unavailable for enterprise tokens.
    }
  }
  const excludedInputs = parseListOption(
    options.excludePriority,
    existing.excludedPriorityIds
  );
  const excludedPriorities = excludedInputs.map((selector) =>
    resolveNamedItem(discovery.priorities || [], selector, "excluded priority")
  );

  const updatedEntry = {
    ...existing,
    id: discovery.project.id,
    name: discovery.project.name,
    repository: options.repository,
    requirementTypeId: requirementType.id,
    triggerStatuses: triggers.map((status) => status.id),
    workingStatusId: working.id,
    needsAttentionStatusId: attention?.id || "",
    excludedPriorityIds: excludedPriorities.map((priority) => priority.id),
    assigneeIds
  };

  const nextRaw = structuredClone(rawConfig);
  nextRaw.pingcode ||= {};
  nextRaw.pingcode.projects = [...entries];
  nextRaw.pingcode.projects[index] = updatedEntry;
  if (options.prunePlaceholders) {
    nextRaw.pingcode.projects = nextRaw.pingcode.projects.filter(
      (entry) => !placeholderId(entry?.id)
    );
  }

  return {
    discovery,
    index,
    entry: updatedEntry,
    mapping: {
      requirementType: publicReference(requirementType),
      triggers: triggers.map(publicReference),
      working: publicReference(working),
      attention: attention ? publicReference(attention) : null,
      excludedPriorities: excludedPriorities.map(publicReference)
    },
    rawConfig: nextRaw,
    remainingPlaceholders: nextRaw.pingcode.projects.filter((entry) => placeholderId(entry?.id)).length
  };
}

export async function writeConfigFile(targetPath, rawConfig) {
  const temporaryPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(rawConfig, null, 2)}\n`, "utf8");
  await rename(temporaryPath, targetPath);
}
