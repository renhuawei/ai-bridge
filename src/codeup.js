import { HttpClient, HttpError } from "./http.js";
import { signAlibabaRequest } from "./alibaba-signature.js";
import { pickFirst, truncate } from "./utils.js";

export class CodeupError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "CodeupError";
    this.status = details.status;
    this.response = details.response;
  }
}

const DEFAULT_OPERATIONS = {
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
};

function endpointUrl(config, pathname, query) {
  const rawEndpoint = String(config.endpoint || "devops.cn-hangzhou.aliyuncs.com");
  const base = /^https?:\/\//i.test(rawEndpoint) ? rawEndpoint : `https://${rawEndpoint}`;
  const url = new URL(base);
  url.pathname = pathname;
  url.search = "";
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

function unwrapResponse(data) {
  const candidate = pickFirst(data, ["result", "data", "body"]) ?? data;
  if (candidate && typeof candidate === "object") {
    const nested = pickFirst(candidate, ["mergeRequest", "merge_request", "repository", "branch"]);
    return nested ?? candidate;
  }
  return candidate;
}

function expandOperation(operation, variables) {
  const path = String(operation.path).replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => {
    if (variables[name] === undefined || variables[name] === null) {
      return match;
    }
    return encodeURIComponent(String(variables[name]));
  });
  return { ...operation, path };
}

export class CodeupClient {
  constructor(config, options = {}) {
    this.config = config.codeup || config;
    this.operations = Object.fromEntries(
      Object.entries(DEFAULT_OPERATIONS).map(([name, defaults]) => [
        name,
        { ...defaults, ...(this.config.operations?.[name] || {}) }
      ])
    );
    this.http = options.http || new HttpClient({
      fetchImpl: options.fetchImpl,
      secrets: [this.config.accessKeyId, this.config.accessKeySecret, this.config.securityToken]
    });
    this.sign = options.sign || signAlibabaRequest;
    this.now = options.now || (() => new Date());
    this.nonce = options.nonce || undefined;
  }

  #checkErrors(data, context) {
    if (!data || typeof data !== "object") {
      return;
    }
    if (data.success === false || data.Success === false) {
      const code = pickFirst(data, ["errorCode", "code", "Code"]) || "UnknownError";
      const message = pickFirst(data, ["errorMessage", "message", "Message"]) || "Codeup returned success=false";
      throw new CodeupError(`${context} failed: ${code} - ${message}`, { response: data });
    }
    if (data.errorCode && !data.result) {
      throw new CodeupError(`${context} failed: ${data.errorCode} - ${data.errorMessage || ""}`, {
        response: data
      });
    }
  }

  async request(options) {
    const {
      method = "GET",
      path: pathname,
      query,
      body,
      action,
      retries
    } = options;
    if (!this.config.accessKeyId || !this.config.accessKeySecret) {
      throw new CodeupError(
        "Codeup credentials are missing. Set ALIYUN_ACCESS_KEY_ID and ALIYUN_ACCESS_KEY_SECRET."
      );
    }
    const url = endpointUrl(this.config, pathname, query);
    const bodyText = body === undefined ? "" : JSON.stringify(body);
    const signed = this.sign({
      method,
      url,
      path: pathname,
      query,
      body: bodyText,
      action,
      version: this.config.apiVersion || "2021-06-25",
      accessKeyId: this.config.accessKeyId,
      accessKeySecret: this.config.accessKeySecret,
      securityToken: this.config.securityToken,
      date: this.now().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: this.nonce
    });
    try {
      const data = await this.http.request(url, {
        method,
        headers: signed.headers,
        ...(body === undefined ? {} : { body: bodyText }),
        retries: retries ?? (method === "GET" ? 2 : 0)
      });
      this.#checkErrors(data, action);
      return data;
    } catch (error) {
      if (error instanceof CodeupError) {
        throw error;
      }
      if (error instanceof HttpError) {
        const response = error.body;
        const code = pickFirst(response, ["errorCode", "code", "Code"]);
        const message = pickFirst(response, ["errorMessage", "message", "Message"]);
        throw new CodeupError(
          `Codeup ${action} failed with HTTP ${error.status}${code ? ` (${code})` : ""}: ${message || error.message}`,
          { status: error.status, response }
        );
      }
      throw error;
    }
  }

  async createMergeRequest(repository, input) {
    const repositoryId = repository.codeupRepositoryId;
    if (!repositoryId) {
      throw new CodeupError("Repository has no codeupRepositoryId configured");
    }
    if (!input.sourceBranch || !input.targetBranch || !input.title) {
      throw new CodeupError("createMergeRequest requires sourceBranch, targetBranch, and title");
    }
    const body = {
      ...(repository.mergeRequestDefaults || {}),
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      title: input.title,
      description: input.description || ""
    };
    const projectId = this.#projectId(repository);
    if (projectId !== undefined) {
      body.sourceProjectId ??= projectId;
      body.targetProjectId ??= projectId;
    }
    const operation = expandOperation(this.#operation("createMergeRequest"), {
      repositoryId,
      organizationId: this.config.organizationId
    });
    const data = await this.request({
      method: operation.method,
      path: operation.path,
      query: {
        organizationId: this.config.organizationId
      },
      action: operation.action,
      body
    });
    const payload = unwrapResponse(data);
    const id = pickFirst(payload, [
      "localId",
      "local_id",
      "mergeRequestId",
      "merge_request_id",
      "id",
      "iid"
    ]);
    const url = pickFirst(payload, ["webUrl", "web_url", "detailUrl", "detail_url", "url"]);
    if (id === undefined && !url) {
      throw new CodeupError("Codeup CreateMergeRequest response did not contain an id or URL", {
        response: truncate(JSON.stringify(data), 3000)
      });
    }
    return {
      id: id === undefined ? "" : String(id),
      url: url ? String(url) : "",
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      raw: data
    };
  }

  async createBranch(repository, input) {
    const repositoryId = repository.codeupRepositoryId;
    if (!repositoryId) {
      throw new CodeupError("Repository has no codeupRepositoryId configured");
    }
    const operation = expandOperation(this.#operation("createBranch"), {
      repositoryId,
      organizationId: this.config.organizationId
    });
    const data = await this.request({
      method: operation.method,
      path: operation.path,
      query: {
        organizationId: this.config.organizationId
      },
      action: operation.action,
      body: {
        branchName: input.branchName,
        ref: input.ref
      }
    });
    return unwrapResponse(data);
  }

  async findOpenMergeRequest(repository, input) {
    const repositoryId = repository.codeupRepositoryId;
    if (!repositoryId) {
      throw new CodeupError("Repository has no codeupRepositoryId configured");
    }
    const operation = expandOperation(this.#operation("listMergeRequests"), {
      repositoryId,
      organizationId: this.config.organizationId
    });
    const projectId = this.#projectId(repository);
    let data;
    try {
      data = await this.request({
        method: operation.method,
        path: operation.path,
        action: operation.action,
        query: {
          organizationId: this.config.organizationId,
          state: "opened",
          page: 1,
          pageSize: 100,
          ...(projectId !== undefined ? { projectIds: String(projectId) } : {})
        },
        retries: 1
      });
    } catch {
      return null;
    }
    const payload = unwrapResponse(data);
    const list = Array.isArray(payload)
      ? payload
      : pickFirst(payload, ["list", "mergeRequests", "items", "result"]) || [];
    if (!Array.isArray(list)) {
      return null;
    }
    const candidate = list.find((entry) => {
      const source = pickFirst(entry, ["sourceBranch", "source_branch"]);
      const target = pickFirst(entry, ["targetBranch", "target_branch"]);
      const state = pickFirst(entry, ["state", "stateName", "status"]);
      const closed = state && /closed|merged|已关闭|已合并/i.test(String(state));
      return String(source || "") === String(input.sourceBranch) &&
        (!target || String(target) === String(input.targetBranch)) &&
        !closed;
    });
    if (!candidate) {
      return null;
    }
    const id = pickFirst(candidate, ["localId", "local_id", "mergeRequestId", "id", "iid"]);
    const url = pickFirst(candidate, ["webUrl", "web_url", "detailUrl", "url"]);
    return {
      id: id === undefined ? "" : String(id),
      url: url ? String(url) : "",
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      raw: candidate
    };
  }

  async listRepositories(organizationId = this.config.organizationId, options = {}) {
    if (!organizationId) {
      throw new CodeupError("Codeup organizationId is required");
    }
    const operation = expandOperation(this.#operation("listRepositories"), {
      organizationId
    });
    const data = await this.request({
      method: operation.method,
      path: operation.path,
      query: {
        organizationId,
        page: options.page || 1,
        perPage: options.perPage || 100,
        ...(options.search ? { search: options.search } : {})
      },
      action: operation.action
    });
    const payload = unwrapResponse(data);
    if (Array.isArray(payload)) {
      return payload;
    }
    return pickFirst(payload, ["list", "repositories", "items", "result"]) || [];
  }

  #operation(name) {
    const operation = this.operations[name];
    if (!operation) {
      throw new CodeupError(`Codeup operation "${name}" is not configured`);
    }
    return operation;
  }

  #projectId(repository) {
    const candidate = repository.codeupProjectId || repository.codeupRepositoryId;
    return /^\d+$/.test(String(candidate || "")) ? Number(candidate) : undefined;
  }
}
