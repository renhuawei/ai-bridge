import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const ENV_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}$/;
const EMBEDDED_ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export function expandHome(input) {
  if (!input || typeof input !== "string") {
    return input;
  }
  if (input === "~") {
    return os.homedir();
  }
  if (input.startsWith("~/")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function interpolateEnv(value, env = process.env) {
  if (typeof value === "string") {
    const exact = value.match(ENV_PATTERN);
    if (exact) {
      const [, name, fallback] = exact;
      return env[name] ?? fallback ?? "";
    }
    return value.replace(EMBEDDED_ENV_PATTERN, (_, name, fallback) => env[name] ?? fallback ?? "");
  }
  if (Array.isArray(value)) {
    return value.map((entry) => interpolateEnv(entry, env));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, interpolateEnv(entry, env)])
    );
  }
  return value;
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function deepMerge(base, override) {
  if (!isPlainObject(base)) {
    return cloneValue(override);
  }
  if (!isPlainObject(override)) {
    return override === undefined ? cloneValue(base) : cloneValue(override);
  }
  const merged = cloneValue(base);
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(merged[key])) {
      merged[key] = deepMerge(merged[key], value);
    } else {
      merged[key] = cloneValue(value);
    }
  }
  return merged;
}

export function cloneValue(value) {
  if (value === undefined) {
    return undefined;
  }
  return structuredClone(value);
}

export function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function shortHash(value, length = 8) {
  return sha256(String(value)).slice(0, length);
}

export function slugify(value, maxLength = 48) {
  const slug = String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return slug.slice(0, maxLength).replace(/-+$/g, "");
}

export function truncate(value, maxLength = 12000) {
  const text = String(value ?? "");
  if (text.length <= maxLength) {
    return text;
  }
  const marker = "\n...[truncated]...\n";
  if (maxLength <= marker.length + 20) {
    return text.slice(-maxLength);
  }
  const available = maxLength - marker.length;
  const head = Math.floor(available * 0.55);
  const tail = available - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

export function redactSecrets(value, secrets = []) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (secret && String(secret).length >= 4) {
      text = text.split(String(secret)).join("[REDACTED]");
    }
  }
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(
      /((?:access[_-]?token|client[_-]?secret|access[_-]?key[_-]?secret|password|authorization)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi,
      "$1[REDACTED]"
    );
}

export function getByPath(value, dottedPath) {
  if (!dottedPath) {
    return value;
  }
  return String(dottedPath)
    .split(".")
    .filter(Boolean)
    .reduce((current, key) => (current == null ? undefined : current[key]), value);
}

export function pickFirst(value, paths) {
  for (const entry of paths) {
    const candidate = getByPath(value, entry);
    if (candidate !== undefined && candidate !== null && candidate !== "") {
      return candidate;
    }
  }
  return undefined;
}

export function asArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

export function normalizeWhitespace(value) {
  return String(value ?? "").replace(/\r\n/g, "\n").trim();
}

export function toIsoNow(clock = () => new Date()) {
  return clock().toISOString();
}

export function sleep(milliseconds, signal) {
  if (milliseconds <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    if (!signal) {
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

const MODEL_PROVIDER_ENV_PATTERN =
  /^(OPENAI|CODEX|AZURE_OPENAI|ANTHROPIC|CLAUDE|DEEPSEEK|GOOGLE|GEMINI|OPENROUTER|OLLAMA|LMSTUDIO)_/i;

export function sanitizeEnv(env = process.env, extra = {}, options = {}) {
  const filtered = {};
  const sensitiveName = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|API_KEY|CREDENTIAL)/i;
  for (const [key, value] of Object.entries(env)) {
    const preserveModelAuth = options.preserveModelAuth && MODEL_PROVIDER_ENV_PATTERN.test(key);
    if (!sensitiveName.test(key) || preserveModelAuth) {
      filtered[key] = value;
    }
  }
  return { ...filtered, ...extra };
}

export function formatTimestamp(date = new Date()) {
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");
}

export function parseCommandSpec(spec, index = 0) {
  if (typeof spec === "string") {
    return {
      name: `command-${index + 1}`,
      command: spec,
      timeoutMs: undefined,
      continueOnError: false,
      env: {}
    };
  }
  return {
    name: spec.name || `command-${index + 1}`,
    command: spec.command,
    timeoutMs: spec.timeoutMs,
    continueOnError: Boolean(spec.continueOnError),
    env: spec.env || {}
  };
}
