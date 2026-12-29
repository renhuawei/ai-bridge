import { truncate } from "./utils.js";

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
