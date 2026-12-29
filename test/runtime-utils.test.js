import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StateStore } from "../src/state.js";
import { redactSecrets, sanitizeEnv } from "../src/utils.js";

test("sanitizeEnv hides general secrets but can preserve model-provider auth", () => {
  const env = {
    PATH: "/usr/bin",
    PINGCODE_ACCESS_TOKEN: "pc-secret",
    ALIYUN_ACCESS_KEY_SECRET: "ali-secret",
    OPENAI_API_KEY: "model-key",
    CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth",
    HOME: "/home/tester"
  };
  const safe = sanitizeEnv(env, { EXTRA_TOKEN: "extra-secret" });
  assert.equal(safe.PATH, "/usr/bin");
  assert.equal(safe.HOME, "/home/tester");
  assert.equal(safe.PINGCODE_ACCESS_TOKEN, undefined);
  assert.equal(safe.ALIYUN_ACCESS_KEY_SECRET, undefined);
  assert.equal(safe.OPENAI_API_KEY, undefined);
  assert.equal(safe.CLAUDE_CODE_OAUTH_TOKEN, undefined);

  const forModel = sanitizeEnv(env, {}, { preserveModelAuth: true });
  assert.equal(forModel.OPENAI_API_KEY, "model-key");
  assert.equal(forModel.CLAUDE_CODE_OAUTH_TOKEN, "claude-oauth");
  assert.equal(forModel.PINGCODE_ACCESS_TOKEN, undefined);
  assert.equal(forModel.ALIYUN_ACCESS_KEY_SECRET, undefined);
});

test("redactSecrets removes known values and common credential patterns", () => {
  const text = "token=known-secret Authorization: Bearer abc.def client_secret=xyz";
  const redacted = redactSecrets(text, ["known-secret"]);
  assert.doesNotMatch(redacted, /known-secret/);
  assert.doesNotMatch(redacted, /abc\.def/);
  assert.doesNotMatch(redacted, /xyz/);
  assert.match(redacted, /\[REDACTED\]/);
});

test("StateStore serializes concurrent updates without losing writes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-state-"));
  try {
    const store = new StateStore(root, { lockTimeoutMs: 5000 });
    await store.update((state) => {
      state.counter = 0;
    });
    await Promise.all(
      Array.from({ length: 20 }, () =>
        store.update((state) => {
          state.counter += 1;
        })
      )
    );
    const state = await store.load();
    assert.equal(state.counter, 20);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
