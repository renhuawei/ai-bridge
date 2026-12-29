import assert from "node:assert/strict";
import test from "node:test";
import {
  configurePingCodeProject,
  inspectPingCodeProject,
  resolveNamedItem
} from "../src/pingcode-onboarding.js";

class FakePingCodeClient {
  constructor() {
    this.projects = [
      { id: "p1", name: "IWS", identifier: "IWS", type: "scrum" },
      { id: "p2", name: "PACS", identifier: "PACS", type: "scrum" }
    ];
    this.types = {
      p1: [
        { id: "req", name: "需求", identifier: "" },
        { id: "task", name: "任务", identifier: "" },
        { id: "bug", name: "缺陷", identifier: "" }
      ]
    };
    this.states = {
      "p1:req": [
        { id: "ready", name: "待处理" },
        { id: "confirmed", name: "已确认" },
        { id: "doing", name: "处理中" },
        { id: "blocked", name: "已阻塞" }
      ],
      "p1:task": [
        { id: "task-todo", name: "未开始" },
        { id: "task-done", name: "已完成" }
      ],
      "p1:bug": []
    };
    this.priorities = [
      { id: "p-lowest", name: "最低" },
      { id: "p-low", name: "较低" },
      { id: "p-normal", name: "普通" },
      { id: "p-high", name: "较高" },
      { id: "p-highest", name: "最高" }
    ];
    this.currentUser = { id: "user-1", name: "huawei" };
  }

  async listProjects() {
    return this.projects;
  }

  async listWorkItemTypes(projectId) {
    return this.types[projectId] || [];
  }

  async listWorkItemStates(projectId, typeId) {
    return this.states[`${projectId}:${typeId}`] || [];
  }

  async listWorkItemPriorities() {
    return this.priorities;
  }

  async getCurrentUser() {
    return this.currentUser;
  }
}

test("inspectPingCodeProject resolves a project by name and lists all states", async () => {
  const inspection = await inspectPingCodeProject(new FakePingCodeClient(), "iws");
  assert.equal(inspection.project.id, "p1");
  assert.deepEqual(inspection.types.map((type) => type.name), ["需求", "任务", "缺陷"]);
  assert.deepEqual(inspection.types[0].states.map((state) => state.id), [
    "ready",
    "confirmed",
    "doing",
    "blocked"
  ]);
  assert.deepEqual(inspection.priorities.map((priority) => priority.id), [
    "p-lowest",
    "p-low",
    "p-normal",
    "p-high",
    "p-highest"
  ]);
});

test("configurePingCodeProject fills the mapped repository entry with resolved ids", async () => {
  const rawConfig = {
    pingcode: {
      projects: [
        {
          id: "REPLACE_WITH_PINGCODE_PROJECT_ID",
          name: "iws-web",
          repository: "iws-web",
          triggerStatuses: ["待处理", "已确认"],
          needsAttentionStatusId: ""
        },
        {
          id: "REPLACE_WITH_UNUSED",
          name: "unused",
          repository: "unused"
        }
      ]
    },
    repositories: {
      "iws-web": { path: "/tmp/iws-web" }
    }
  };
  const result = await configurePingCodeProject(
    new FakePingCodeClient(),
    rawConfig,
    {
      project: "IWS",
      repository: "iws-web",
      requirementType: "需求",
      trigger: "待处理,已确认",
      working: "处理中",
      attention: "已阻塞",
      assignee: "u1,u2",
      excludePriority: "较低,最低",
      prunePlaceholders: true
    }
  );
  assert.equal(result.index, 0);
  assert.equal(result.remainingPlaceholders, 0);
  assert.deepEqual(result.rawConfig.pingcode.projects, [
    {
      id: "p1",
      name: "IWS",
      repository: "iws-web",
      requirementTypeId: "req",
      triggerStatuses: ["ready", "confirmed"],
      workingStatusId: "doing",
      needsAttentionStatusId: "blocked",
      excludedPriorityIds: ["p-low", "p-lowest"],
      assigneeIds: ["u1", "u2"]
    }
  ]);
  assert.equal(result.mapping.requirementType.name, "需求");
  assert.equal(result.mapping.working.id, "doing");
  assert.deepEqual(
    result.mapping.excludedPriorities.map((priority) => priority.name),
    ["较低", "最低"]
  );
});

test("configurePingCodeProject reports unknown selectors with available choices", async () => {
  assert.throws(
    () => resolveNamedItem([{ id: "1", name: "待处理" }], "不存在", "status"),
    /Available: 待处理 \(1\)/
  );
  await assert.rejects(
    () =>
      configurePingCodeProject(
        new FakePingCodeClient(),
        { pingcode: { projects: [] }, repositories: { repo: {} } },
        {
          project: "IWS",
          repository: "repo",
          requirementType: "需求",
          trigger: "不存在",
          working: "处理中"
        }
      ),
    /Unknown trigger status/
  );
});
