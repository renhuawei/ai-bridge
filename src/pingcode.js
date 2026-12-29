import { HttpClient, HttpError } from "./http.js";
import { DEFAULT_PROJECT_CONFIG } from "./config.js";
import {
  asArray,
  normalizeWhitespace,
  pickFirst
} from "./utils.js";

export class PingCodeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "PingCodeError";
    this.status = details.status;
    this.response = details.response;
  }
}

function stripHtml(value) {
  return normalizeWhitespace(
    String(value ?? "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&amp;/gi, "&")
  );
}

function normalizeTimestamp(value) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    const milliseconds = numeric < 100000000000 ? numeric * 1000 : numeric;
    const date = new Date(milliseconds);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }
  return String(value);
}

function replaceTemplate(template, variables) {
  return String(template).replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => {
    if (variables[name] === undefined || variables[name] === null) {
      return match;
    }
    return encodeURIComponent(String(variables[name]));
  });
}

function appendQuery(url, query) {
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        url.searchParams.append(key, String(entry));
      }
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

function normalizeProject(project) {
  return {
    ...DEFAULT_PROJECT_CONFIG,
    ...project,
    triggerStatuses: project.triggerStatuses || [],
    assigneeIds: project.assigneeIds || [],
    query: project.query || {}
  };
}

function normalizeStatus(item) {
  const object = pickFirst(item, ["state", "status", "work_item_state"]);
  const id = pickFirst(item, ["state.id", "status.id", "state_id", "status_id"]);
  const name = pickFirst(item, ["state.name", "status.name", "state_name", "status_name"]);
  if (id || name) {
    return { id: id === undefined ? "" : String(id), name: name ? String(name) : "" };
  }
  if (object && typeof object === "object") {
    return {
      id: String(object.id ?? object.value ?? ""),
      name: String(object.name ?? object.label ?? object.title ?? "")
    };
  }
  return { id: object ? String(object) : "", name: object ? String(object) : "" };
}

function normalizeType(item) {
  const object = pickFirst(item, ["type", "work_item_type", "issue_type"]);
  const id = pickFirst(item, ["type.id", "work_item_type.id", "issue_type.id", "type_id", "work_item_type_id"]);
  const name = pickFirst(item, ["type.name", "work_item_type.name", "issue_type.name", "type.name", "type_name"]);
  if (id || name) {
    return { id: id === undefined ? "" : String(id), name: name ? String(name) : "" };
  }
  if (object && typeof object === "object") {
    return {
      id: String(object.id ?? object.value ?? ""),
      name: String(object.name ?? object.label ?? "")
    };
  }
  return { id: object ? String(object) : "", name: object ? String(object) : "" };
}

function normalizeAssignee(item) {
  const object = pickFirst(item, ["assignee", "assigned_to", "owner"]);
  if (object && typeof object === "object") {
    return {
      id: String(object.id ?? object.user_id ?? ""),
      name: String(object.display_name ?? object.name ?? object.email ?? ""),
      accountName: String(object.name ?? "")
    };
  }
  const id = pickFirst(item, ["assignee_id", "assigned_to_id", "owner_id"]);
  const name = pickFirst(item, ["assignee_name", "assigned_to_name"]);
  return {
    id: id === undefined ? (object ? String(object) : "") : String(id),
    name: name ? String(name) : "",
    accountName: ""
  };
}

function normalizePriority(item) {
  const object = pickFirst(item, ["priority"]);
  if (object && typeof object === "object") {
    return {
      id: String(object.id ?? object.value ?? ""),
      name: String(object.name ?? object.label ?? "")
    };
  }
  const id = pickFirst(item, ["priority_id"]);
  const name = pickFirst(item, ["priority_name"]);
  if (id || name) {
    return {
      id: id === undefined ? "" : String(id),
      name: name ? String(name) : ""
    };
  }
  return object
    ? { id: "", name: String(object) }
    : { id: "", name: "" };
}

export function normalizePingCodeWorkItem(item, project) {
  const projectConfig = normalizeProject(project);
  const id = pickFirst(item, ["id", "work_item_id", "identifier", "key"]);
  if (id === undefined || id === null || id === "") {
    throw new PingCodeError("PingCode work item is missing an id");
  }
  const code = pickFirst(item, ["whole_identifier", "code", "key", "short_id", "identifier", "id"]);
  const title = pickFirst(item, ["title", "name", "subject"]);
  const description = pickFirst(item, ["description", "content", "body", "detail", "description_plain"]);
  const status = normalizeStatus(item);
  const type = normalizeType(item);
  const assignee = normalizeAssignee(item);
  const priority = normalizePriority(item);
  const releases = asArray(item.releases)
    .map((release) => {
      if (release && typeof release === "object") {
        return {
          id: String(release.id ?? ""),
          name: String(release.name ?? release.title ?? "")
        };
      }
      return release ? { id: String(release), name: "" } : null;
    })
    .filter((release) => release && release.id);
  const createdAt = pickFirst(item, ["created_at", "createdAt", "create_time"]);
  const updatedAt = pickFirst(item, ["updated_at", "updatedAt", "update_time"]);
  return {
    id: String(id),
    code: String(code ?? id),
    projectId: String(pickFirst(item, ["project_id", "project.id"]) ?? projectConfig.id),
    projectName: projectConfig.name || String(pickFirst(item, ["project.name"]) ?? ""),
    title: String(title ?? `Work item ${id}`),
    description: stripHtml(description),
    rawDescription: typeof description === "string" ? description : "",
    statusId: status.id,
    statusName: status.name,
    typeId: type.id,
    typeName: type.name,
    assigneeId: assignee.id,
    assigneeName: assignee.name,
    assigneeAccountName: assignee.accountName,
    priorityId: priority.id,
    priorityName: priority.name,
    releases,
    releaseIds: releases.map((release) => release.id),
    releaseNames: releases.map((release) => release.name).filter(Boolean),
    url: pickFirst(item, ["url", "html_url", "web_url"]) || "",
    createdAt: normalizeTimestamp(createdAt),
    updatedAt: normalizeTimestamp(updatedAt)
  };
}

function normalizePingCodeReference(item) {
  const id = pickFirst(item, ["id", "value", "key"]);
  const name = pickFirst(item, ["display_name", "name", "title", "label"]);
  const identifier = pickFirst(item, ["identifier", "code", "short_id"]);
  return {
    id: id === undefined ? "" : String(id),
    name: String(name ?? id ?? ""),
    identifier: identifier === undefined ? "" : String(identifier),
    type: String(pickFirst(item, ["type", "category", "kind"]) ?? ""),
    raw: item
  };
}

export class PingCodeClient {
  constructor(config, options = {}) {
    this.config = config.pingcode || config;
    this.auth = this.config.auth || {};
    this.http = options.http || new HttpClient({
      fetchImpl: options.fetchImpl,
      secrets: [this.auth.accessToken, this.auth.clientSecret]
    });
    this.tokenCache = null;
    this.now = options.now || (() => Date.now());
  }

  #baseUrl() {
    return String(this.config.baseUrl || "https://open.pingcode.com").replace(/\/+$/, "");
  }

  #url(template, variables = {}, query = undefined) {
    const pathValue = replaceTemplate(template, variables);
    const url = new URL(pathValue, `${this.#baseUrl()}/`);
    return query ? appendQuery(url, query) : url;
  }

  async #getToken() {
    if (this.auth.accessToken) {
      return this.auth.accessToken;
    }
    if (this.tokenCache && this.tokenCache.expiresAt > this.now()) {
      return this.tokenCache.token;
    }
    const { clientId, clientSecret } = this.auth;
    if (!clientId || !clientSecret) {
      throw new PingCodeError(
        "PingCode authentication is not configured. Set PINGCODE_ACCESS_TOKEN or PINGCODE_CLIENT_ID and PINGCODE_CLIENT_SECRET."
      );
    }
    const url = this.#url(this.config.tokenPath || "/v2/auth/token", {}, {
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret
    });
    const headers = {};
    if (this.auth.enterpriseId && this.config.enterpriseHeader) {
      headers[this.config.enterpriseHeader] = this.auth.enterpriseId;
    }
    let data;
    try {
      data = await this.http.request(url, {
        method: this.config.tokenMethod || "GET",
        headers,
        retries: 1
      });
    } catch (error) {
      if (error instanceof HttpError) {
        throw new PingCodeError(`PingCode token request failed: ${error.message}`, {
          status: error.status,
          response: error.body
        });
      }
      throw error;
    }
    const token = pickFirst(data, ["access_token", "accessToken", "token", "data.access_token", "data.accessToken"]);
    if (!token) {
      throw new PingCodeError("PingCode token response did not contain access_token", { response: data });
    }
    const expiresIn = Number(
      pickFirst(data, ["expires_in", "expiresIn", "data.expires_in", "data.expiresIn"]) || 3000
    );
    this.tokenCache = {
      token,
      expiresAt: this.now() + Math.max(0, expiresIn - 60) * 1000
    };
    return token;
  }

  async #headers() {
    const token = await this.#getToken();
    const headers = {};
    const headerName = this.auth.tokenHeader || "authorization";
    const scheme = this.auth.tokenScheme === undefined ? "Bearer" : this.auth.tokenScheme;
    headers[headerName] = scheme ? `${scheme} ${token}` : token;
    if (this.auth.enterpriseId && this.config.enterpriseHeader) {
      headers[this.config.enterpriseHeader] = this.auth.enterpriseId;
    }
    return headers;
  }

  async #request(url, options = {}) {
    const headers = {
      ...(await this.#headers()),
      ...(options.headers || {})
    };
    try {
      return await this.http.request(url, { ...options, headers });
    } catch (error) {
      if (error instanceof HttpError) {
        throw new PingCodeError(`PingCode request failed: ${error.message}`, {
          status: error.status,
          response: error.body
        });
      }
      throw error;
    }
  }

  #extractItems(data) {
    if (Array.isArray(data)) {
      return { items: data, total: data.length };
    }
    const paths = this.config.pagination?.itemsPaths || [
      "values",
      "items",
      "data.values",
      "data.items",
      "data",
      "result.values",
      "result.items"
    ];
    for (const candidate of paths) {
      const value = candidate.split(".").reduce((current, key) => current?.[key], data);
      if (Array.isArray(value)) {
        const total = pickFirst(data, ["total", "count", "total_count", "data.total", "result.total"]);
        return { items: value, total: total === undefined ? undefined : Number(total) };
      }
    }
    if (data && typeof data === "object" && Array.isArray(data.value)) {
      return { items: data.value, total: Number(data.total ?? data.count ?? data.value.length) };
    }
    return { items: [], total: 0 };
  }

  async #listValues(template, variables = {}, baseQuery = {}, options = {}) {
    const pagination = this.config.pagination || {};
    const pageParam = pagination.pageParam || "page_index";
    const pageSizeParam = pagination.pageSizeParam || "page_size";
    const pageSize = Number(options.pageSize || pagination.pageSize || 100);
    const maxPages = Number(options.maxPages || pagination.maxPages || 50);
    const startPage = Number(pagination.startPage ?? 0);
    const pageIncrement = Number(pagination.pageIncrement ?? 1);
    const collected = [];
    const seenKeys = new Set();
    let total;

    for (let pageOffset = 0; pageOffset < maxPages; pageOffset += 1) {
      const page = startPage + pageOffset * pageIncrement;
      const url = this.#url(
        template,
        variables,
        {
          ...baseQuery,
          [pageParam]: page,
          [pageSizeParam]: pageSize
        }
      );
      const data = await this.#request(url, { method: "GET", retries: 2 });
      const extracted = this.#extractItems(data);
      total = extracted.total;
      if (!extracted.items.length) {
        break;
      }
      let newCount = 0;
      for (const item of extracted.items) {
        const key = item?.id ?? JSON.stringify(item);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          collected.push(item);
          newCount += 1;
        }
      }
      if (newCount === 0) {
        break;
      }
      if (Number.isFinite(Number(total)) && collected.length >= Number(total)) {
        break;
      }
      if (!Number.isFinite(Number(total)) && extracted.items.length < pageSize) {
        break;
      }
    }
    return collected;
  }

  async listProjects(options = {}) {
    const query = {};
    if (options.keywords) {
      query.keywords = options.keywords;
    }
    if (options.templateType) {
      query.template_type = options.templateType;
    }
    const values = await this.#listValues(
      this.config.endpoints.listProjects,
      {},
      query,
      options
    );
    return values
      .map(normalizePingCodeReference)
      .filter((project) => project.id);
  }

  async listWorkItemTypes(projectId) {
    if (!projectId) {
      throw new PingCodeError("Cannot list work item types without a project id");
    }
    const values = await this.#listValues(
      this.config.endpoints.listWorkItemTypes,
      { projectId },
      { project_id: projectId }
    );
    return values.map(normalizePingCodeReference).filter((type) => type.id);
  }

  async listWorkItemStates(projectId, workItemTypeId) {
    if (!projectId || !workItemTypeId) {
      throw new PingCodeError("Cannot list work item states without project and work item type ids");
    }
    const values = await this.#listValues(
      this.config.endpoints.listWorkItemStates,
      { projectId, workItemTypeId },
      {
        project_id: projectId,
        workitem_type_id: workItemTypeId
      }
    );
    return values.map(normalizePingCodeReference).filter((state) => state.id);
  }

  async listWorkItemPriorities(projectId) {
    if (!projectId) {
      throw new PingCodeError("Cannot list work item priorities without a project id");
    }
    const values = await this.#listValues(
      this.config.endpoints.listWorkItemPriorities,
      { projectId },
      { project_id: projectId }
    );
    return values.map(normalizePingCodeReference).filter((priority) => priority.id);
  }

  async listReleases(projectId, options = {}) {
    if (!projectId) {
      throw new PingCodeError("Cannot list releases without a project id");
    }
    const values = await this.#listValues(
      this.config.endpoints.listReleases,
      { projectId },
      {
        project_id: projectId,
        ...(options.status ? { status: options.status } : {}),
        ...(options.name ? { name: options.name } : {})
      },
      options
    );
    return values
      .map((release) => ({
        ...normalizePingCodeReference(release),
        stageType: String(release.stage?.type || ""),
        stageName: String(release.stage?.name || ""),
        progress: typeof release.progress === "number" ? release.progress : null
      }))
      .filter((release) => release.id);
  }

  async getCurrentUser() {
    const data = await this.#request(
      this.#url(this.config.endpoints.currentUser || "/v2/myself"),
      { method: "GET", retries: 1 }
    );
    const user = normalizePingCodeReference(data);
    user.identifier = String(data?.name || user.identifier || "");
    user.email = String(data?.email || "");
    return user;
  }

  async listWorkItems(project) {
    const projectConfig = normalizeProject(project);
    if (!projectConfig.id) {
      throw new PingCodeError("Cannot list work items without a PingCode project id");
    }
    const values = await this.#listValues(
      this.config.endpoints.listWorkItems,
      { projectId: projectConfig.id },
      {
        ...projectConfig.query,
        project_id: projectConfig.id,
        ...(projectConfig.query?.assignee_id || projectConfig.assigneeIds.length !== 1
          ? {}
          : projectConfig.assigneeIds.find((entry) => /^[0-9a-f-]{24,36}$/i.test(String(entry)))
            ? {
                assignee_id: projectConfig.assigneeIds.find((entry) =>
                  /^[0-9a-f-]{24,36}$/i.test(String(entry))
                )
              }
            : {}),
        ...(projectConfig.requirementTypeId
          ? { type_id: projectConfig.requirementTypeId }
          : {})
      }
    );
    return values.map((item) => normalizePingCodeWorkItem(item, projectConfig));
  }

  async updateWorkItem(project, itemId, patch) {
    const projectConfig = normalizeProject(project);
    const url = this.#url(this.config.endpoints.updateWorkItem, {
      projectId: projectConfig.id,
      itemId
    });
    const body = {};
    if (patch.statusId !== undefined && patch.statusId !== "") {
      body[projectConfig.statusField || "state_id"] = patch.statusId;
    }
    if (patch.title !== undefined) {
      body.title = patch.title;
    }
    if (patch.description !== undefined) {
      body.description = patch.description;
    }
    if (patch.assigneeId !== undefined) {
      body.assignee_id = patch.assigneeId;
    }
    if (!Object.keys(body).length) {
      return null;
    }
    const data = await this.#request(url, {
      method: projectConfig.statusUpdateMethod || "PATCH",
      body,
      retries: 0
    });
    return data;
  }

  async updateStatus(project, itemId, statusId) {
    if (!statusId) {
      throw new PingCodeError("Cannot update PingCode status without a status id");
    }
    return this.updateWorkItem(project, itemId, { statusId });
  }

  async createComment(project, itemId, content) {
    const projectConfig = normalizeProject(project);
    const url = this.#url(this.config.endpoints.createComment, {
      projectId: projectConfig.id,
      itemId
    });
    const body = {
      principal_type: projectConfig.commentPrincipalType || "workitem",
      principal_id: String(itemId),
      [projectConfig.commentField || "content"]: String(content)
    };
    return this.#request(url, { method: "POST", body, retries: 0 });
  }
}
