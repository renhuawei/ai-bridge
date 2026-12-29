import { hostname } from "node:os";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { cloneValue, shortHash, sleep, truncate } from "./utils.js";

const EMPTY_STATE = {
  version: 1,
  items: {},
  cycles: []
};

export class StateStore {
  constructor(stateDir, options = {}) {
    this.stateDir = stateDir;
    this.statePath = path.join(stateDir, "state.json");
    this.lockPath = path.join(stateDir, "state.lock");
    this.clock = options.clock || (() => new Date());
    this.lockTimeoutMs = options.lockTimeoutMs || 10000;
    this.staleLockMs = options.staleLockMs || 10 * 60 * 1000;
  }

  async load() {
    try {
      const text = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(text);
      return {
        ...cloneValue(EMPTY_STATE),
        ...parsed,
        items: parsed.items || {},
        cycles: parsed.cycles || []
      };
    } catch (error) {
      if (error.code === "ENOENT") {
        return cloneValue(EMPTY_STATE);
      }
      throw new Error(`Could not read state ${this.statePath}: ${error.message}`);
    }
  }

  async save(state) {
    await this.#writeAtomic(state);
  }

  async update(mutator) {
    return this.#withLock(async () => {
      const state = await this.load();
      const result = await mutator(state);
      state.updatedAt = this.clock().toISOString();
      await this.#writeAtomic(state);
      return result ?? state;
    });
  }

  async getItem(key) {
    const state = await this.load();
    return state.items[key];
  }

  async listItems() {
    const state = await this.load();
    return Object.values(state.items);
  }

  async initializeItem(key, initialRecord, event) {
    return this.update((state) => {
      const now = this.clock().toISOString();
      if (!state.items[key]) {
        state.items[key] = {
          ...cloneValue(initialRecord),
          key,
          createdAt: now,
          updatedAt: now,
          events: []
        };
      }
      const record = state.items[key];
      if (event) {
        this.#appendEvent(record, event, now);
      }
      record.updatedAt = now;
      return cloneValue(record);
    });
  }

  async updateItem(key, updater, event) {
    return this.update((state) => {
      const existing = state.items[key];
      if (!existing) {
        throw new Error(`State record does not exist for ${key}`);
      }
      const now = this.clock().toISOString();
      const changes = typeof updater === "function" ? updater(cloneValue(existing)) : updater;
      const record = {
        ...existing,
        ...(changes || {}),
        key,
        updatedAt: now
      };
      if (event) {
        this.#appendEvent(record, event, now);
      }
      state.items[key] = record;
      return cloneValue(record);
    });
  }

  async appendCycle(cycle) {
    return this.update((state) => {
      state.cycles.push({ ...cycle, at: this.clock().toISOString() });
      state.cycles = state.cycles.slice(-100);
      return cloneValue(state.cycles);
    });
  }

  async #writeAtomic(state) {
    await mkdir(this.stateDir, { recursive: true });
    const temporaryPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(temporaryPath, this.statePath);
  }

  #appendEvent(record, event, now) {
    const normalized = typeof event === "string"
      ? { type: "event", message: event }
      : { type: "event", ...event };
    normalized.at = now;
    if (normalized.message) {
      normalized.message = truncate(normalized.message, 4000);
    }
    record.events = [...(record.events || []), normalized].slice(-150);
  }

  async #withLock(callback) {
    await mkdir(this.stateDir, { recursive: true });
    const startedAt = Date.now();
    let handle;
    while (!handle) {
      try {
        handle = await open(this.lockPath, "wx");
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            hostname: hostname(),
            createdAt: this.clock().toISOString()
          })
        );
      } catch (error) {
        if (error.code !== "EEXIST") {
          throw error;
        }
        try {
          const lockInfo = JSON.parse(await readFile(this.lockPath, "utf8"));
          if (lockInfo.hostname === hostname() && Number.isInteger(lockInfo.pid)) {
            try {
              process.kill(lockInfo.pid, 0);
            } catch (processError) {
              if (processError.code === "ESRCH") {
                await unlink(this.lockPath);
                continue;
              }
            }
          }
        } catch {
          // The holder may still be writing the lock file; fall back to mtime checks.
        }
        try {
          const lockStat = await stat(this.lockPath);
          if (Date.now() - lockStat.mtimeMs > this.staleLockMs) {
            await unlink(this.lockPath);
            continue;
          }
        } catch (statError) {
          if (statError.code === "ENOENT") {
            continue;
          }
        }
        if (Date.now() - startedAt > this.lockTimeoutMs) {
          throw new Error(`Timed out waiting for state lock ${this.lockPath}`);
        }
        await sleep(25);
      }
    }
    try {
      return await callback();
    } finally {
      await handle.close().catch(() => {});
      await unlink(this.lockPath).catch(() => {});
    }
  }
}

export async function acquireProcessLock(stateDir, name, options = {}) {
  const lockDir = path.join(stateDir, "locks");
  await mkdir(lockDir, { recursive: true });
  const safeName = String(name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "item";
  const lockPath = path.join(lockDir, `${safeName}-${shortHash(String(name), 8)}.lock`);
  const staleLockMs = options.staleLockMs || 12 * 60 * 60 * 1000;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(
        JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          createdAt: new Date().toISOString()
        })
      );
      await handle.close();
      return {
        lockPath,
        async release() {
          await unlink(lockPath).catch(() => {});
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      let stale = false;
      try {
        const info = JSON.parse(await readFile(lockPath, "utf8"));
        if (info.hostname === hostname() && Number.isInteger(info.pid)) {
          try {
            process.kill(info.pid, 0);
          } catch (processError) {
            if (processError.code === "ESRCH") {
              stale = true;
            }
          }
        }
      } catch {
        // The holder may still be writing the lock file; fall through to the age check.
      }
      if (!stale) {
        try {
          const lockStat = await stat(lockPath);
          if (Date.now() - lockStat.mtimeMs > staleLockMs) {
            stale = true;
          }
        } catch (statError) {
          if (statError.code === "ENOENT") {
            continue;
          }
        }
      }
      if (!stale) {
        return null;
      }
      await unlink(lockPath).catch(() => {});
    }
  }
  return null;
}
