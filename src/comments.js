import { truncate } from "./utils.js";

export const PLAN_COMMENT_FORMAT_VERSION = 2;

export function summarizeVerification(verification) {
  if (!verification) {
    return "";
  }
  return verification.results
    .map((result) => {
      const status = result.ok ? "PASS" : result.timedOut ? "TIMEOUT" : `FAIL(${result.code})`;
      return `${status} ${result.command}\n${truncate(result.output || "", 5000)}`;
    })
    .join("\n\n");
}

export function buildMergeRequestDescription({ workItem, record, verification, diffSummary }) {
  const taskLines = (record.tasks || [])
    .map((task) => `- ${task.title}`)
    .join("\n");
  const testLines = (verification?.results || [])
    .map((result) => `- ${result.ok ? "PASS" : "FAIL"} \`${result.command}\``)
    .join("\n");
  const riskLines = (record.plan?.risks || []).map((risk) => `- ${risk}`).join("\n");
  const workItemLine = workItem.url
    ? `[${workItem.code}: ${workItem.title}](${workItem.url})`
    : `${workItem.code}: ${workItem.title}`;
  return [
    "## PingCode",
    `- Work item: ${workItemLine}`,
    "",
    "## Summary",
    record.lastAgentResult?.summary || record.plan?.summary || "",
    "",
    "## Tasks",
    taskLines || "- No separate tasks",
    "",
    "## Verification",
    testLines || "- No verification commands recorded",
    diffSummary ? `\n\`\`\`\n${diffSummary}\n\`\`\`` : "",
    riskLines ? `\n## Risks\n${riskLines}` : "",
    "",
    "_Created by ai-bridge after automated implementation and test verification._"
  ]
    .filter((line, index, lines) => line !== "" || (index > 0 && lines[index - 1] !== ""))
    .join("\n");
}

function fallbackFileChanges(tasks) {
  const pattern = /(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+\.[A-Za-z0-9]+/g;
  const added = new Map();
  const modified = new Map();
  const addedHint = /(?:新增|新建|创建|added|add)(?:\s*或\s*(?:扩展|修改))?\s*$/i;
  const modifiedHint = /(?:修改|更新|扩展|调整|变更|modify|update|extend)\s*$/i;
  const record = (filePath, kind) => {
    if (added.has(filePath)) {
      return;
    }
    if (kind === "added") {
      modified.delete(filePath);
      added.set(filePath, "新增回归测试或辅助文件");
    } else if (!modified.has(filePath)) {
      modified.set(filePath, "按计划调整实现、状态或测试逻辑");
    }
  };
  for (const task of tasks || []) {
    const lines = [
      ...String(task.description || "").split("\n").map((line) => ({ line, primary: true })),
      ...(task.acceptanceCriteria || []).map((line) => ({ line, primary: false })),
      ...(task.testPlan || []).map((line) => ({ line, primary: false }))
    ];
    for (const { line, primary } of lines) {
      for (const match of String(line).matchAll(pattern)) {
        const filePath = match[0];
        const before = String(line).slice(Math.max(0, (match.index || 0) - 24), match.index || 0);
        if (/\/\/\s*$/.test(before)) {
          continue;
        }
        let kind = addedHint.test(before)
          ? "added"
          : modifiedHint.test(before)
            ? "modified"
            : "";
        if (!kind && primary && !/\b(?:mock|stub)\b|模拟/i.test(before)) {
          kind = "modified";
        }
        if (kind) {
          record(filePath, kind);
        }
      }
    }
  }
  return {
    added: [...added].map(([filePath, purpose]) => ({ path: filePath, purpose })),
    modified: [...modified].map(([filePath, changes]) => ({ path: filePath, changes })),
    deleted: []
  };
}

function renderFileChanges(fileChanges) {
  const lines = ["新增文件："];
  if (!fileChanges.added?.length) {
    lines.push("- 无");
  } else {
    for (const item of fileChanges.added) {
      lines.push(`- ${item.path}`, `  用途：${item.purpose || "-"}`);
    }
  }
  lines.push("", "修改文件：");
  if (!fileChanges.modified?.length) {
    lines.push("- 无");
  } else {
    for (const item of fileChanges.modified) {
      lines.push(`- ${item.path}`, `  修改内容：${item.changes || "-"}`);
    }
  }
  lines.push("", "删除文件：");
  if (!fileChanges.deleted?.length) {
    lines.push("- 无");
  } else {
    for (const item of fileChanges.deleted) {
      lines.push(`- ${item.path}`, `  删除原因：${item.reason || "-"}`);
    }
  }
  return lines;
}

export function buildPlanComment({
  workItem,
  plan,
  tasks,
  version = 1,
  feedback = "",
  planHashValue = ""
}) {
  const taskList = tasks || plan?.tasks || [];
  const analysis = plan?.analysis || {};
  const solution = plan?.solution || {};
  const requirement =
    analysis.requirementUnderstanding ||
    [workItem.title, workItem.description].filter(Boolean).join("\n");
  const searchedScope = analysis.searchedScope?.length
    ? analysis.searchedScope
    : ["仓库结构、AGENTS.md、相关实现文件、调用链、类型与测试（详见问题分析和任务说明）"];
  const additionalIssues = analysis.additionalIssues?.length
    ? analysis.additionalIssues
    : ["当前计划未单独记录其他额外问题；相关风险见下方“风险”。"];
  const compatibility = solution.compatibilityImpact?.length
    ? solution.compatibilityImpact
    : ["未记录额外的兼容性影响。"];
  const fileChanges = solution.fileChanges || fallbackFileChanges(taskList);
  const risks = solution.risks?.length ? solution.risks : plan?.risks || [];
  const lines = [
    "【分析问题】",
    "",
    "需求理解：",
    requirement || "-",
    "",
    "已搜索范围：",
    ...searchedScope.map((entry) => `- ${entry}`),
    "",
    "问题分析：",
    analysis.problemAnalysis || plan?.summary || "-",
    "",
    "根因：",
    analysis.rootCause || plan?.summary || "-",
    "",
    "发现的额外问题：",
    ...(additionalIssues.length ? additionalIssues.map((entry) => `- ${entry}`) : ["- 无"]),
    "",
    "【制定方案】",
    "",
    "总体方案：",
    solution.overallApproach || plan?.technicalApproach || plan?.summary || "-",
    "",
    "变更文件：",
    ...renderFileChanges(fileChanges),
    "",
    "兼容性影响：",
    ...compatibility.map((entry) => `- ${entry}`),
    "",
    "风险：",
    ...(risks.length ? risks.map((entry) => `- ${entry}`) : ["- 无"]),
    "",
    "任务拆分："
  ];
  if (feedback) {
    lines.splice(2, 0, "本次调整依据：", feedback, "");
  }
  for (const [index, task] of taskList.entries()) {
    const criteria = (task.acceptanceCriteria || []).map((entry) => `- ${entry}`).join("\n");
    const testPlan = (task.testPlan || []).map((entry) => `- ${entry}`).join("\n");
    lines.push(
      "",
      `${index + 1}. ${task.id || `T${index + 1}`} ${task.title}`,
      `说明：${task.description || "-"}`,
      "验收标准：",
      criteria || "- 无",
      "测试计划：",
      testPlan || "- 无"
    );
  }
  lines.push(
    "",
    "【确认执行】",
    "",
    `请审阅计划 v${version}${planHashValue ? `（${planHashValue.slice(0, 12)}）` : ""}。明确确认后运行：`,
    `node bin/ai-bridge.js plan approve ${workItem.code} --plan-version ${version}`
  );
  return lines.join("\n");
}

export function splitCommentParts(text, options = {}) {
  const maxChars = options.maxChars || 1500;
  const maxBytes = options.maxBytes || 2800;
  const fits = (value) =>
    value.length <= maxChars && Buffer.byteLength(value, "utf8") <= maxBytes;
  const chunks = [];
  let current = "";
  const splitLongLine = (line) => {
    const pieces = [];
    let piece = "";
    for (const character of line) {
      if (piece && !fits(`${piece}${character}`)) {
        pieces.push(piece);
        piece = character;
      } else {
        piece += character;
      }
    }
    if (piece) {
      pieces.push(piece);
    }
    return pieces;
  };
  for (const line of String(text || "").split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (fits(candidate)) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    if (fits(line)) {
      current = line;
      continue;
    }
    const pieces = splitLongLine(line);
    chunks.push(...pieces.slice(0, -1));
    current = pieces[pieces.length - 1] || "";
  }
  if (current) {
    chunks.push(current);
  }
  return chunks.length ? chunks : [""];
}

export function buildPingCodeComment({ workItem, record, verification }) {
  const tests = (verification?.results || [])
    .map((result) => `- ${result.ok ? "通过" : "失败"}：\`${result.command}\`（${Math.round(result.durationMs / 1000)}s）`)
    .join("\n");
  const tasks = (record.tasks || [])
    .map((task) => `- ${task.title}`)
    .join("\n");
  const deliveryLine = record.mr?.url || record.mr?.id
    ? `- 合并请求：${record.mr.url || `#${record.mr.id}`}`
    : record.pushed
      ? "- 合并请求：未创建（分支已推送）"
      : "- 交付方式：本地分支已准备，等待人工提交到 Codeup";
  const changedFiles = (record.commit?.files || []).map((filePath) => `- ${filePath}`);
  const lines = [
    "【执行方案】",
    "",
    "已完成：",
    tasks || "- 无独立任务",
    `- ${record.lastAgentResult?.summary || record.plan?.summary || "已完成实现与验证。"}`,
    "",
    "修改文件：",
    ...(changedFiles.length ? changedFiles : ["- 无"]),
    "",
    "验证结果：",
    tests || "- 无额外验证命令"
  ];
  const risks = record.plan?.risks || [];
  if (risks.length) {
    lines.push("", "风险：", ...risks.map((risk) => `- ${risk}`));
  }
  lines.push(
    "",
    `- 阶段：${record.mr ? "已提交评审" : record.commit ? "已完成本地验证" : record.phase}`,
    `- 分支：\`${record.branch || "-"}\``,
    `- 提交：\`${record.commit?.sha?.slice(0, 12) || "-"}\``,
    deliveryLine
  );
  if (workItem.url) {
    lines.push("", `需求链接：${workItem.url}`);
  }
  return lines.join("\n");
}
