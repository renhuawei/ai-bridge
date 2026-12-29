import assert from "node:assert/strict";
import test from "node:test";
import {
  matchBranchesForRelease,
  parseRoutingMetadata,
  releaseBranchSuffix,
  resolveRepositoryReference
} from "../src/routing.js";

test("parseRoutingMetadata reads the Chinese description block", () => {
  const routing = parseRoutingMetadata(
    [
      "【AI路由】",
      "AI已就绪：是",
      "代码库：iws-web",
      "功能模块：report-editor",
      "目标分支：自动",
      "相关路径：src/pages/EditReport, src/components/RichEditor",
      "",
      "【目标】",
      "这里不应该被当成路由字段：是"
    ].join("\n")
  );
  assert.equal(routing.present, true);
  assert.equal(routing.aiReady, true);
  assert.equal(routing.repository, "iws-web");
  assert.equal(routing.module, "report-editor");
  assert.equal(routing.targetBranch, "");
  assert.deepEqual(routing.relatedPaths, [
    "src/pages/EditReport",
    "src/components/RichEditor"
  ]);
});

test("parseRoutingMetadata supports English aliases and explicit branch overrides", () => {
  const routing = parseRoutingMetadata(
    [
      "【AI 路由】",
      "ai_ready: yes",
      "repo: AdminWorkbench",
      "module: system-authority",
      "target_branch: gfhc.hotfix.2026.02.xa"
    ].join("\n")
  );
  assert.equal(routing.aiReady, true);
  assert.equal(routing.repository, "AdminWorkbench");
  assert.equal(routing.targetBranch, "gfhc.hotfix.2026.02.xa");
});

test("description without routing block is not ready", () => {
  const routing = parseRoutingMetadata("普通需求描述");
  assert.equal(routing.present, false);
  assert.equal(routing.aiReady, false);
});

test("release suffix resolves unique branches and exposes ambiguous matches", () => {
  assert.equal(releaseBranchSuffix("IWS_2026.0201.dl"), "dl");
  assert.equal(releaseBranchSuffix("IWS_2025.0105_泰心"), "");
  assert.deepEqual(
    matchBranchesForRelease(
      ["IWS_2026.0201.dl"],
      ["master", "gfhc.hotfix.2026.02.dl", "gfhc.hotfix.2026.02.yb"]
    ),
    ["gfhc.hotfix.2026.02.dl"]
  );
  assert.deepEqual(
    matchBranchesForRelease(
      ["IWS_2026.0209.nx"],
      ["gfhc.hotfix.2025.06.nx", "gfhc.hotfix.2026.02.nx", "gfhc.hotfix.2026.02.nx22"]
    ),
    ["gfhc.hotfix.2025.06.nx", "gfhc.hotfix.2026.02.nx"]
  );
});

test("resolveRepositoryReference maps case-insensitively to configured keys", () => {
  const repositories = { "iws-web": {}, AdminWorkbench: {} };
  assert.equal(resolveRepositoryReference("IWS-WEB", repositories), "iws-web");
  assert.equal(resolveRepositoryReference("adminworkbench", repositories), "AdminWorkbench");
  assert.equal(resolveRepositoryReference("unknown", repositories), "");
});
