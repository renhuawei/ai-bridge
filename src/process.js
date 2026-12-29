import { spawn } from "node:child_process";
import { sanitizeEnv, truncate } from "./utils.js";

const MAX_CAPTURE = 30000;

export class CommandError extends Error {
  constructor(message, result) {
    super(message);
    this.name = "CommandError";
    this.result = result;
  }
}

export function runCommand(command, args = [], options = {}) {
  const {
    cwd,
    env,
    timeoutMs = 120000,
    shell = false,
    input,
    sanitize = true,
    preserveModelAuth = false,
    onStdout,
    onStderr,
    signal
  } = options;

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv = sanitize
      ? sanitizeEnv(process.env, env || {}, { preserveModelAuth })
      : { ...process.env, ...(env || {}) };
    const child = spawn(command, args, {
      cwd,
      env: childEnv,
      shell,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: process.platform !== "win32"
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const append = (current, chunk) => {
      const combined = current + chunk.toString();
      return combined.length > MAX_CAPTURE ? truncate(combined, MAX_CAPTURE) : combined;
    };

    const killTree = (killSignal = "SIGTERM") => {
      if (!child.pid) {
        return;
      }
      try {
        if (process.platform === "win32") {
          child.kill(killSignal);
        } else {
          process.kill(-child.pid, killSignal);
        }
      } catch {
        try {
          child.kill(killSignal);
        } catch {
          // The process may already have exited.
        }
      }
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killTree("SIGTERM");
          setTimeout(() => killTree("SIGKILL"), 2000).unref();
        }, timeoutMs)
      : null;

    const onAbort = () => killTree("SIGTERM");
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.on("data", (chunk) => {
      stdout = append(stdout, chunk);
      onStdout?.(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = append(stderr, chunk);
      onStderr?.(chunk);
    });

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    child.on("error", (error) => {
      finish({
        ok: false,
        code: null,
        signal: null,
        stdout,
        stderr: `${stderr}${error.message}`,
        error,
        timedOut,
        durationMs: Date.now() - startedAt,
        command,
        args
      });
    });

    child.on("close", (code, closeSignal) => {
      finish({
        ok: code === 0 && !timedOut,
        code,
        signal: closeSignal,
        stdout,
        stderr,
        error: timedOut ? new Error(`Command timed out after ${timeoutMs}ms`) : undefined,
        timedOut,
        durationMs: Date.now() - startedAt,
        command,
        args
      });
    });

    if (input !== undefined) {
      child.stdin.end(input);
    }
  });
}

export function describeCommand(result) {
  const printable = [result.command, ...(result.args || [])]
    .map((part) => (/[\s"']/.test(String(part)) ? JSON.stringify(part) : String(part)))
    .join(" ");
  return printable;
}

export function assertCommand(result, context = "Command") {
  if (result.ok) {
    return result;
  }
  const reason = result.timedOut
    ? `timed out after ${result.durationMs}ms`
    : `exited with code ${result.code ?? "unknown"}${result.signal ? ` (${result.signal})` : ""}`;
  const detail = truncate(result.stderr || result.stdout || result.error?.message || "", 4000);
  throw new CommandError(`${context} ${reason}: ${describeCommand(result)}\n${detail}`, result);
}
