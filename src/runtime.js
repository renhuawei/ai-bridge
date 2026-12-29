import { ClaudeRunner } from "./agent.js";
import { CodeupClient } from "./codeup.js";
import { createLogger } from "./logger.js";
import { PingCodeClient } from "./pingcode.js";
import { StateStore } from "./state.js";
import { secretValues } from "./config.js";
import { Bridge } from "./workflow.js";

export function createRuntime(config, options = {}) {
  const clock = options.clock || (() => new Date());
  const logger = options.logger || createLogger({
    level: options.logLevel,
    secrets: secretValues(config)
  });
  const stateStore = options.stateStore || new StateStore(config.stateDir, { clock });
  const pingcode = options.pingcode || new PingCodeClient(config, {
    fetchImpl: options.fetchImpl,
    now: () => clock().getTime()
  });
  const codeup = options.codeup || new CodeupClient(config, {
    fetchImpl: options.fetchImpl,
    now: clock
  });
  const runner = options.runner || new ClaudeRunner(config, {
    logger,
    secrets: secretValues(config),
    clock
  });
  const bridge = new Bridge(config, {
    pingcode,
    codeup,
    runner,
    stateStore,
    logger,
    clock,
    git: options.git
  });
  return { logger, stateStore, pingcode, codeup, runner, bridge };
}
