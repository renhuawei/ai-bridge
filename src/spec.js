import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const SPEC_FILES = [
  { field: "requirement", file: "requirement.md" },
  { field: "businessRules", file: "business-rules.md" },
  { field: "technicalDesign", file: "technical-design.md" },
  { field: "apiContract", file: "api-contract.md" },
  { field: "acceptanceCriteria", file: "acceptance-criteria.md" },
  { field: "testPlan", file: "test-plan.md" }
];

export function specDirFor(stateDir, code) {
  const safe = String(code || "item").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "item";
  return path.join(stateDir, "specs", safe);
}

export async function writeSpecFiles(stateDir, code, plan) {
  const dir = specDirFor(stateDir, code);
  await mkdir(dir, { recursive: true });
  for (const { field, file } of SPEC_FILES) {
    const content = String(plan[field] || "").trim();
    await writeFile(path.join(dir, file), `${content}\n`, "utf8");
  }
  return dir;
}
