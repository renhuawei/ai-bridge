import { formatTimestamp, redactSecrets } from "./utils.js";

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100
};

export class Logger {
  constructor(options = {}) {
    this.level = options.level || process.env.AI_BRIDGE_LOG_LEVEL || "info";
    this.sink = options.sink || ((line) => process.stdout.write(`${line}\n`));
    this.errorSink = options.errorSink || ((line) => process.stderr.write(`${line}\n`));
    this.secrets = options.secrets || [];
  }

  child(context, extraSecrets = []) {
    const prefix = context ? `[${context}] ` : "";
    return new Logger({
      level: this.level,
      secrets: [...this.secrets, ...extraSecrets],
      sink: (line) => this.sink(`${prefix}${line}`),
      errorSink: (line) => this.errorSink(`${prefix}${line}`)
    });
  }

  enabled(level) {
    return (LEVELS[level] ?? LEVELS.info) >= (LEVELS[this.level] ?? LEVELS.info);
  }

  log(level, message, details) {
    if (!this.enabled(level)) {
      return;
    }
    let suffix = "";
    if (details !== undefined) {
      try {
        suffix = ` ${typeof details === "string" ? details : JSON.stringify(details)}`;
      } catch {
        suffix = ` ${String(details)}`;
      }
    }
    const line = redactSecrets(
      `${formatTimestamp()} ${level.toUpperCase()} ${message}${suffix}`,
      this.secrets
    );
    if (level === "error") {
      this.errorSink(line);
    } else {
      this.sink(line);
    }
  }

  debug(message, details) {
    this.log("debug", message, details);
  }

  info(message, details) {
    this.log("info", message, details);
  }

  warn(message, details) {
    this.log("warn", message, details);
  }

  error(message, details) {
    this.log("error", message, details);
  }
}

export function createLogger(options = {}) {
  return new Logger(options);
}
