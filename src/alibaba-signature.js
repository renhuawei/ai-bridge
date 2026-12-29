import { createHmac, createHash, randomUUID } from "node:crypto";

export function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function normalizePathname(pathname) {
  if (!pathname || pathname === "/") {
    return "/";
  }
  return pathname
    .split("/")
    .map((segment) => {
      if (!segment) {
        return "";
      }
      try {
        return percentEncode(decodeURIComponent(segment));
      } catch {
        return percentEncode(segment);
      }
    })
    .join("/");
}

export function canonicalQueryString(query = {}) {
  const pairs = [];
  for (const [key, rawValue] of Object.entries(query || {})) {
    if (rawValue === undefined || rawValue === null || rawValue === "") {
      continue;
    }
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      if (value === undefined || value === null || value === "") {
        continue;
      }
      pairs.push([percentEncode(key), percentEncode(value)]);
    }
  }
  pairs.sort(([leftKey, leftValue], [rightKey, rightValue]) => {
    if (leftKey === rightKey) {
      return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
    }
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

export function signAlibabaRequest(input) {
  const {
    method = "GET",
    url,
    path,
    query,
    body = "",
    action,
    version,
    accessKeyId,
    accessKeySecret,
    securityToken,
    headers = {},
    date,
    nonce
  } = input;
  if (!accessKeyId || !accessKeySecret) {
    throw new Error("Alibaba Cloud signing requires accessKeyId and accessKeySecret");
  }
  if (!action || !version) {
    throw new Error("Alibaba Cloud signing requires action and version");
  }
  const parsedUrl = url instanceof URL ? url : new URL(url);
  const normalizedMethod = String(method).toUpperCase();
  const rawPath = path || `${parsedUrl.pathname}${parsedUrl.search}`;
  const rawPathname = rawPath.split("?")[0] || "/";
  const canonicalUri = normalizePathname(rawPathname);
  const canonicalQuery = canonicalQueryString(query || {});
  const payloadText = body === undefined || body === null
    ? ""
    : typeof body === "string"
      ? body
      : JSON.stringify(body);
  const contentSha256 = createHash("sha256").update(payloadText).digest("hex");
  const requestDate = date || new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const requestNonce = nonce || randomUUID();
  const contentType = headers["content-type"] || headers["Content-Type"] || "application/json; charset=utf-8";

  const signingHeaders = {
    host: parsedUrl.host,
    "x-acs-action": action,
    "x-acs-content-sha256": contentSha256,
    "x-acs-date": requestDate,
    "x-acs-signature-nonce": requestNonce,
    "x-acs-version": version
  };
  if (normalizedMethod !== "GET" || payloadText) {
    signingHeaders["content-type"] = contentType;
  }
  if (securityToken) {
    signingHeaders["x-acs-accesskey-id"] = accessKeyId;
    signingHeaders["x-acs-security-token"] = securityToken;
  }

  const sortedNames = Object.keys(signingHeaders)
    .map((name) => name.toLowerCase())
    .sort();
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${String(signingHeaders[name]).trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalRequest = [
    normalizedMethod,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    contentSha256
  ].join("\n");
  const hashedCanonicalRequest = createHash("sha256").update(canonicalRequest).digest("hex");
  const stringToSign = `ACS3-HMAC-SHA256\n${hashedCanonicalRequest}`;
  const signature = createHmac("sha256", accessKeySecret).update(stringToSign).digest("hex");
  const authorization = `ACS3-HMAC-SHA256 Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;

  return {
    headers: {
      ...headers,
      authorization,
      ...(normalizedMethod !== "GET" || payloadText ? { "content-type": contentType } : {}),
      "x-acs-action": action,
      ...(securityToken
        ? {
            "x-acs-accesskey-id": accessKeyId,
            "x-acs-security-token": securityToken
          }
        : {}),
      "x-acs-content-sha256": contentSha256,
      "x-acs-date": requestDate,
      "x-acs-signature-nonce": requestNonce,
      "x-acs-version": version
    },
    canonicalRequest,
    stringToSign,
    signature,
    contentSha256
  };
}
