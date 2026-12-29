import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../src/config.js";
import { PingCodeClient } from "../src/pingcode.js";
import { parseRoutingMetadata } from "../src/routing.js";

test("PingCode client uses current v2 auth, pagination, work item, and comment APIs", async () => {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({
      method: init.method || "GET",
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: Object.fromEntries(
        Object.entries(init.headers || {}).map(([key, value]) => [key.toLowerCase(), value])
      ),
      body
    });
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" }
      });
    if (url.pathname === "/v2/auth/token") {
      return json({ access_token: "token-1", token_type: "Bearer", expires_in: 3600 });
    }
    if ((init.method || "GET") === "GET" && url.pathname === "/v2/pjm/workitems") {
      assert.equal(url.searchParams.get("project_id"), "p1");
      assert.equal(url.searchParams.get("page_size"), "2");
      const page = Number(url.searchParams.get("page_index"));
      const values = page === 0
        ? [
            {
              id: "req-1",
              url: "https://open.pingcode.com/v2/pjm/workitems/req-1",
              short_id: "AbC123",
              html_url: "https://pingcode.com/project/p1/workitems/req-1",
              project: { id: "p1", name: "Project One" },
              identifier: 101,
              whole_identifier: "REQ-1",
              title: "First requirement",
              description: "<p>Hello<br>World &amp; more</p>",
              state: { id: "ready", name: "Ready" },
              type: { id: "story", name: "Story" },
              assignee: { id: "u1", name: "alice-account", display_name: "Alice" },
              priority: { id: "high", name: "High" },
              created_at: 1767225600000,
              updated_at: 1767229200000
            },
            {
              id: "req-2",
              project: { id: "p1", name: "Project One" },
              identifier: 102,
              whole_identifier: "REQ-2",
              title: "Second requirement",
              description: "Plain",
              state: { id: "ready", name: "Ready" },
              type: { id: "story", name: "Story" }
            }
          ]
        : [
            {
              id: "req-3",
              project: { id: "p1", name: "Project One" },
              identifier: 103,
              whole_identifier: "REQ-3",
              title: "Third requirement",
              description: "Plain",
              state: { id: "ready", name: "Ready" },
              type: { id: "story", name: "Story" }
            }
          ];
      return json({ page_index: page, page_size: 2, total: 3, values });
    }
    if (init.method === "PATCH" && url.pathname === "/v2/pjm/workitems/req-1") {
      return json({ id: "req-1", state: { id: body.state_id, name: "Doing" } });
    }
    if (init.method === "POST" && url.pathname === "/v2/comments") {
      return json({ id: "comment-1", content: body.content });
    }
    return json({ error: "not found" }, 404);
  };

  const baseUrl = "https://pingcode.example";
  const config = normalizeConfig(
    {
      pingcode: {
        baseUrl,
        auth: {
          clientId: "client",
          clientSecret: "secret"
        },
        pagination: { pageSize: 2, maxPages: 5 },
        projects: [
          {
            id: "p1",
            name: "Project One",
            repository: "repo",
            assigneeIds: [
              "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            ]
          }
        ]
      }
    },
    { configPath: "/tmp/config.json", cwd: "/tmp", env: {} }
  );
  const project = config.pingcode.projects[0];
  const client = new PingCodeClient(config, { fetchImpl });
  const items = await client.listWorkItems(project);
  assert.equal(items.length, 3);
  assert.equal(items[0].id, "req-1");
  assert.equal(items[0].code, "REQ-1");
  assert.equal(items[0].title, "First requirement");
  assert.equal(items[0].description, "Hello\nWorld & more");
  assert.equal(items[0].statusName, "Ready");
  assert.equal(items[0].assigneeName, "Alice");
  assert.equal(items[0].projectName, "Project One");
  assert.equal(items[0].createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(items[2].code, "REQ-3");

  const tokenRequest = requests.find((entry) => entry.pathname === "/v2/auth/token");
  assert.equal(tokenRequest.method, "GET");
  assert.deepEqual(tokenRequest.query, {
    grant_type: "client_credentials",
    client_id: "client",
    client_secret: "secret"
  });
  assert.equal(tokenRequest.body, undefined);
  const listRequests = requests.filter(
    (entry) => entry.method === "GET" && entry.pathname === "/v2/pjm/workitems"
  );
  assert.equal(listRequests.length, 2);
  assert.equal(listRequests[0].query.page_index, "0");
  assert.equal(listRequests[1].query.page_index, "1");
  assert.equal(listRequests[0].query.assignee_id, undefined);
  assert.equal(listRequests[0].headers.authorization, "Bearer token-1");

  await client.updateStatus(project, "req-1", "doing");
  const patchRequest = requests.find((entry) => entry.method === "PATCH");
  assert.equal(patchRequest.pathname, "/v2/pjm/workitems/req-1");
  assert.deepEqual(patchRequest.body, { state_id: "doing" });

  await client.createComment(project, "req-1", "Delivery complete");
  const commentRequest = requests.find((entry) => entry.pathname === "/v2/comments");
  assert.deepEqual(commentRequest.body, {
    principal_type: "workitem",
    principal_id: "req-1",
    content: "Delivery complete"
  });
});

test("normalizePingCodeWorkItem tolerates alternate field shapes", async () => {
  const { normalizePingCodeWorkItem } = await import("../src/pingcode.js");
  const item = normalizePingCodeWorkItem(
    {
      work_item_id: 42,
      key: "IWS-42",
      subject: "Fix bug",
      body: "<div>Details</div>",
      work_item_state: { value: "s2", label: "Doing" },
      work_item_type: { id: "bug", name: "Bug" },
      assigned_to_id: 9,
      priority_name: "High"
    },
    { id: "project", name: "IWS" }
  );
  assert.equal(item.id, "42");
  assert.equal(item.code, "IWS-42");
  assert.equal(item.title, "Fix bug");
  assert.equal(item.description, "Details");
  assert.equal(item.statusId, "s2");
  assert.equal(item.statusName, "Doing");
  assert.equal(item.assigneeId, "9");
});

test("normalizePingCodeWorkItem preserves line breaks from div-based rich text", async () => {
  const { normalizePingCodeWorkItem } = await import("../src/pingcode.js");
  const item = normalizePingCodeWorkItem(
    {
      id: "req-rich",
      whole_identifier: "REQ-RICH",
      title: "Rich text route",
      description:
        "<div>【AI路由】</div><div>AI已就绪：是</div><div>代码库：iws-web</div><div>目标分支：自动</div><div>正文</div>"
    },
    { id: "p1", name: "Project" }
  );
  const route = parseRoutingMetadata(item.description);
  assert.equal(route.aiReady, true);
  assert.equal(route.repository, "iws-web");
  assert.equal(route.targetBranch, "");
});

test("PingCode client discovers projects, work item types, and type states", async () => {
  const requests = [];
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    const json = (data) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    if (url.pathname === "/v2/pjm/projects") {
      return json({
        values: [{ id: "p1", name: "IWS", identifier: "IWS" }],
        page_index: 0,
        page_size: 100,
        total: 1
      });
    }
    if (url.pathname === "/v2/pjm/workitem/workitem_types") {
      assert.equal(url.searchParams.get("project_id"), "p1");
      return json({
        values: [
          { id: "req-type", name: "需求" },
          { id: "task-type", name: "任务" }
        ],
        page_index: 0,
        page_size: 100,
        total: 2
      });
    }
    if (url.pathname === "/v2/pjm/workitem/workitem_states") {
      const typeId = url.searchParams.get("workitem_type_id");
      const values = typeId === "req-type"
        ? [
            { id: "s-ready", name: "待处理" },
            { id: "s-doing", name: "处理中" }
          ]
        : [{ id: "t-todo", name: "未开始" }];
      return json({ values, page_index: 0, page_size: 100, total: values.length });
    }
    if (url.pathname === "/v2/pjm/workitem/workitem_priorities") {
      assert.equal(url.searchParams.get("project_id"), "p1");
      return json({
        values: [{ id: "p1", name: "普通" }],
        page_index: 0,
        page_size: 100,
        total: 1
      });
    }
    if (url.pathname === "/v2/myself") {
      return json({ id: "user-1", name: "18600000000", display_name: "huawei" });
    }
    if (url.pathname === "/v2/pjm/releases") {
      assert.equal(url.searchParams.get("project_id"), "p1");
      return json({
        values: [
          { id: "release-active", name: "IWS_2026.0201.dl", stage: { type: "in_progress", name: "进行中" } },
          { id: "release-done", name: "IWS_2025.01", stage: { type: "published", name: "已发布" } }
        ],
        page_index: 0,
        page_size: 100,
        total: 2
      });
    }
    return json({ values: [], total: 0 });
  };
  const config = normalizeConfig(
    {
      pingcode: {
        baseUrl: "https://pingcode.example",
        auth: { accessToken: "token" }
      }
    },
    { configPath: "/tmp/config.json", cwd: "/tmp", env: {} }
  );
  const client = new PingCodeClient(config, { fetchImpl });
  const projects = await client.listProjects({ pageSize: 100 });
  assert.deepEqual(projects.map((project) => ({ id: project.id, name: project.name })), [
    { id: "p1", name: "IWS" }
  ]);
  const types = await client.listWorkItemTypes("p1");
  assert.deepEqual(types.map((type) => type.id), ["req-type", "task-type"]);
  const states = await client.listWorkItemStates("p1", "req-type");
  assert.deepEqual(states.map((state) => ({ id: state.id, name: state.name })), [
    { id: "s-ready", name: "待处理" },
    { id: "s-doing", name: "处理中" }
  ]);
  const priorities = await client.listWorkItemPriorities("p1");
  assert.deepEqual(priorities.map((priority) => priority.name), ["普通"]);
  const currentUser = await client.getCurrentUser();
  assert.equal(currentUser.id, "user-1");
  assert.equal(currentUser.name, "huawei");
  assert.equal(currentUser.identifier, "18600000000");
  const releases = await client.listReleases("p1");
  assert.deepEqual(
    releases.map((release) => ({ id: release.id, name: release.name, stage: release.stageType })),
    [
      { id: "release-active", name: "IWS_2026.0201.dl", stage: "in_progress" },
      { id: "release-done", name: "IWS_2025.01", stage: "published" }
    ]
  );
  const projectListRequest = requests.find((url) => url.pathname === "/v2/pjm/projects");
  assert.equal(projectListRequest.searchParams.get("page_index"), "0");
  assert.equal(projectListRequest.searchParams.get("page_size"), "100");
});
