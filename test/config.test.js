import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadConfig,
  normalizeConfig,
  parseEnvText,
  validateConfig
} from "../src/config.js";

test("normalizeConfig resolves env placeholders and relative paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-config-"));
  try {
    const config = normalizeConfig(
      {
        stateDir: "state",
        pingcode: {
          auth: { accessToken: "${TEST_PINGCODE_TOKEN}" },
          projects: [
            {
              id: "p1",
              repository: "project",
              triggerStatuses: ["Ready"]
            }
          ]
        },
        repositories: {
          project: {
            path: "repo",
            baseBranch: "dev",
            verifyCommands: ["npm test"]
          }
        },
        workflow: { branchPrefix: "bot/" }
      },
      {
        configPath: path.join(root, "ai-bridge.config.json"),
        cwd: root,
        env: { TEST_PINGCODE_TOKEN: "secret-token" }
      }
    );
    assert.equal(config.pingcode.auth.accessToken, "secret-token");
    assert.equal(config.stateDir, path.join(root, "state"));
    assert.equal(config.repositories.project.path, path.join(root, "repo"));
    assert.equal(config.repositories.project.branchPrefix, "bot/");
    assert.equal(config.pingcode.projects[0].statusField, "state_id");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadConfig reads JSON from an explicit config path", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-load-"));
  try {
    const configPath = path.join(root, "custom.json");
    await writeFile(
      configPath,
      JSON.stringify({
        stateDir: "./state",
        pingcode: { auth: { accessToken: "${TOKEN}" }, projects: [] }
      })
    );
    const config = await loadConfig(configPath, { env: { TOKEN: "abc" } });
    assert.equal(config.pingcode.auth.accessToken, "abc");
    assert.equal(config.stateDir, path.join(root, "state"));
    await assert.rejects(
      () => loadConfig(path.join(root, "missing.json")),
      /Config file not found/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadConfig reads local .env credentials without overriding explicit env", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-env-"));
  try {
    const configPath = path.join(root, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        stateDir: "./state",
        pingcode: { auth: { accessToken: "${LOCAL_PINGCODE_TOKEN}" }, projects: [] }
      })
    );
    await writeFile(
      path.join(root, ".env"),
      [
        "# local credentials",
        "export LOCAL_PINGCODE_TOKEN='from-file'",
        "UNUSED=\"quoted value\""
      ].join("\n")
    );
    const fromFile = await loadConfig(configPath, { env: {} });
    assert.equal(fromFile.pingcode.auth.accessToken, "from-file");
    assert.equal(fromFile.__envFileLoaded, true);

    const overridden = await loadConfig(configPath, {
      env: { LOCAL_PINGCODE_TOKEN: "from-explicit-env" }
    });
    assert.equal(overridden.pingcode.auth.accessToken, "from-explicit-env");
    assert.deepEqual(parseEnvText("A=1\n# x\nexport B='two'\nC=\"three\""), {
      A: "1",
      B: "two",
      C: "three"
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validateConfig reports missing repo mapping, tests, and credentials", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-validate-"));
  try {
    const repo = path.join(root, "repo");
    await mkdir(path.join(repo, ".git"), { recursive: true });
    const config = normalizeConfig(
      {
        stateDir: path.join(root, "state"),
        pingcode: {
          projects: [
            {
              id: "p1",
              repository: "project",
              triggerStatuses: ["Ready"]
            }
          ]
        },
        repositories: {
          project: {
            path: repo,
            baseBranch: "main",
            verifyCommands: []
          }
        },
        workflow: { requireTests: true }
      },
      { configPath: path.join(root, "config.json"), cwd: root, env: {} }
    );
    const validation = await validateConfig(config, { externalWrites: false });
    assert.ok(validation.errors.some((entry) => entry.includes("PingCode credentials missing")));
    assert.ok(validation.errors.some((entry) => entry.includes("no verifyCommands")));

    config.pingcode.auth.accessToken = "token";
    config.repositories.project.verifyCommands = ["npm test"];
    const valid = await validateConfig(config, { externalWrites: false });
    assert.deepEqual(valid.errors, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
