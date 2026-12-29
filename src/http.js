import { redactSecrets, sleep, truncate } from "./utils.js";

export class HttpError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "HttpError";
    this.status = details.status;
    this.statusText = details.statusText;
    this.body = details.body;
    this.method = details.method;
    this.url = details.url;
  }
}

export class HttpClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeoutMs = options.timeoutMs || 30000;
    this.secrets = options.secrets || [];
    this.userAgent = options.userAgent || "ai-bridge/0.1.0";
  }

  async request(url, options = {}) {
    const {
      method = "GET",
      headers = {},
      body,
      timeoutMs = this.timeoutMs,
      retries = method === "GET" ? 2 : 0,
      signal,
      rawResponse = false
    } = options;

    let attempt = 0;
    let lastError;
    while (attempt <= retries) {
      attempt += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
      const onAbort = () => controller.abort(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        controller.abort(signal.reason);
      }

      try {
        const requestHeaders = {
          accept: "application/json",
          "user-agent": this.userAgent,
          ...headers
        };
        let requestBody;
        if (body !== undefined) {
          if (typeof body === "string" || body instanceof Uint8Array) {
            requestBody = body;
          } else {
            requestHeaders["content-type"] ||= "application/json";
            requestBody = JSON.stringify(body);
          }
        }
        const response = await this.fetchImpl(url, {
          method,
          headers: requestHeaders,
          body: requestBody,
          signal: controller.signal
        });
        const text = await response.text();
        let data;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        }
        if (rawResponse) {
          return { response, status: response.status, headers: response.headers, data, text };
        }
        if (!response.ok) {
          const retryable = response.status === 429 || response.status >= 500;
          const error = new HttpError(
            redactSecrets(
              `HTTP ${response.status} ${response.statusText || ""} for ${method} ${url}: ${truncate(text, 1200)}`,
              this.secrets
            ),
            {
              status: response.status,
              statusText: response.statusText,
              body: data ?? text,
              method,
              url
            }
          );
          if (retryable && attempt <= retries) {
            lastError = error;
            const retryAfter = Number(response.headers.get("retry-after"));
            await sleep(Number.isFinite(retryAfter) ? retryAfter * 1000 : 300 * 2 ** (attempt - 1), signal);
            continue;
          }
          throw error;
        }
        return data;
      } catch (error) {
        if (error instanceof HttpError) {
          throw error;
        }
        lastError = new HttpError(
          redactSecrets(`Request failed for ${method} ${url}: ${error.message}`, this.secrets)
        );
        const aborted = signal?.aborted || controller.signal.aborted;
        if (attempt <= retries && !aborted) {
          await sleep(300 * 2 ** (attempt - 1), signal);
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }
    throw lastError;
  }
}
