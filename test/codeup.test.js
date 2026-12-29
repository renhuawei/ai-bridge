import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
  canonicalQueryString,
  signAlibabaRequest
} from "../src/alibaba-signature.js";
import { CodeupClient } from "../src/codeup.js";

test("canonical query strings use RFC3986 encoding and byte ordering", () => {
  assert.equal(
    canonicalQueryString({ z: "a b", a: ["2", "1"], "x!": "y*" }),
    "a=1&a=2&x%21=y%2A&z=a%20b"
  );
});

test("ACS3 signature matches an independently assembled canonical request", () => {
  const body = JSON.stringify({ title: "Demo", nested: { z: 1, a: 2 } });
  const signed = signAlibabaRequest({
    method: "POST",
    url: new URL("https://devops.cn-hangzhou.aliyuncs.com/api/v4/projects/123/merge_requests?ignored=yes"),
    path: "/api/v4/projects/123/merge_requests",
    query: { z: "last value", a: ["2", "1"] },
    body,
    action: "CreateMergeRequest",
    version: "2021-06-25",
    accessKeyId: "AKID",
    accessKeySecret: "AKSECRET",
    date: "2026-01-02T03:04:05Z",
    nonce: "nonce-1"
  });
  const payloadHash = createHash("sha256").update(body).digest("hex");
  const canonical = [
    "POST",
    "/api/v4/projects/123/merge_requests",
    "a=1&a=2&z=last%20value",
    `content-type:application/json; charset=utf-8`,
    `host:devops.cn-hangzhou.aliyuncs.com`,
    `x-acs-action:CreateMergeRequest`,
    `x-acs-content-sha256:${payloadHash}`,
    `x-acs-date:2026-01-02T03:04:05Z`,
    `x-acs-signature-nonce:nonce-1`,
    `x-acs-version:2021-06-25`,
    "",
    "content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version",
    payloadHash
  ].join("\n");
  const canonicalHash = createHash("sha256").update(canonical).digest("hex");
  const expected = createHmac("sha256", "AKSECRET")
    .update(`ACS3-HMAC-SHA256\n${canonicalHash}`)
    .digest("hex");
  assert.equal(signed.signature, expected);
  assert.equal(
    signed.headers.authorization,
    `ACS3-HMAC-SHA256 Credential=AKID,SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=${expected}`
  );
  assert.equal(signed.headers["x-acs-action"], "CreateMergeRequest");
  assert.equal(signed.headers["x-acs-content-sha256"], payloadHash);
});

test("ACS3 signature matches the official openapi-core implementation", () => {
  const body = JSON.stringify({
    sourceBranch: "ai/REQ-1",
    targetBranch: "master",
    title: "REQ-1: test"
  });
  const signed = signAlibabaRequest({
    method: "POST",
    url: new URL(
      "https://devops.cn-hangzhou.aliyuncs.com/api/v4/projects/123/merge_requests?organizationId=org-123"
    ),
    path: "/api/v4/projects/123/merge_requests",
    query: { organizationId: "org-123" },
    body,
    action: "CreateMergeRequest",
    version: "2021-06-25",
    accessKeyId: "FAKEACCESSKEY",
    accessKeySecret: "fake-secret",
    date: "2026-01-02T03:04:05Z",
    nonce: "fixed-nonce"
  });
  assert.equal(
    signed.headers.authorization,
    "ACS3-HMAC-SHA256 Credential=FAKEACCESSKEY,SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=39cf4636cced7a985f8a3c1467d9fda1c663f0da0c2e914957d44562ea27ff5c"
  );
});

test("Codeup client creates and unwraps merge requests", async () => {
  let captured;
  const http = {
    async request(url, options) {
      captured = { url, options };
      return {
        requestId: "request-1",
        result: {
          localId: 17,
          webUrl: "https://codeup.aliyun.com/org/repo/merge_request/17"
        }
      };
    }
  };
  const client = new CodeupClient(
    {
      codeup: {
        endpoint: "devops.cn-hangzhou.aliyuncs.com",
        apiVersion: "2021-06-25",
        accessKeyId: "AKID",
        accessKeySecret: "SECRET",
        organizationId: "org"
      }
    },
    {
      http,
      now: () => new Date("2026-01-02T03:04:05Z"),
      nonce: "fixed-nonce"
    }
  );
  const mr = await client.createMergeRequest(
    { codeupRepositoryId: "123", codeupProjectId: 123 },
    {
      sourceBranch: "ai/IWS-1",
      targetBranch: "dev",
      title: "IWS-1: Demo",
      description: "Body"
    }
  );
  assert.equal(mr.id, "17");
  assert.equal(mr.url, "https://codeup.aliyun.com/org/repo/merge_request/17");
  assert.equal(captured.url.pathname, "/api/v4/projects/123/merge_requests");
  assert.equal(captured.url.searchParams.get("organizationId"), "org");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers["x-acs-action"], "CreateMergeRequest");
  assert.equal(captured.options.headers["x-acs-version"], "2021-06-25");
  assert.match(captured.options.headers["content-type"], /^application\/json/);
  assert.match(captured.options.headers.authorization, /^ACS3-HMAC-SHA256 Credential=AKID,/);
  assert.deepEqual(JSON.parse(captured.options.body), {
    sourceBranch: "ai/IWS-1",
    targetBranch: "dev",
    title: "IWS-1: Demo",
    description: "Body",
    sourceProjectId: 123,
    targetProjectId: 123
  });
});

test("Codeup client surfaces API error payloads", async () => {
  const http = {
    async request() {
      return {
        success: false,
        errorCode: "InvalidBranch",
        errorMessage: "source branch does not exist"
      };
    }
  };
  const client = new CodeupClient(
    {
      codeup: {
        accessKeyId: "AKID",
        accessKeySecret: "SECRET",
        organizationId: "org"
      }
    },
    {
      http,
      now: () => new Date("2026-01-02T03:04:05Z"),
      nonce: "fixed-nonce"
    }
  );
  await assert.rejects(
    () =>
      client.createMergeRequest(
        { codeupRepositoryId: "123", codeupProjectId: 123 },
        { sourceBranch: "a", targetBranch: "b", title: "t" }
      ),
    /InvalidBranch - source branch does not exist/
  );
});

test("Codeup client reuses an open merge request when branches match", async () => {
  let captured;
  const http = {
    async request(url, options) {
      captured = { url, options };
      return {
        result: [
          {
            localId: 3,
            sourceBranch: "ai/REQ-1",
            targetBranch: "dev",
            state: "merged",
            webUrl: "https://codeup.example/mr/3"
          },
          {
            localId: 4,
            sourceBranch: "ai/REQ-1",
            targetBranch: "dev",
            state: "opened",
            webUrl: "https://codeup.example/mr/4"
          }
        ],
        success: true
      };
    }
  };
  const client = new CodeupClient(
    {
      codeup: {
        accessKeyId: "AKID",
        accessKeySecret: "SECRET",
        organizationId: "org"
      }
    },
    {
      http,
      now: () => new Date("2026-01-02T03:04:05Z"),
      nonce: "fixed-nonce"
    }
  );
  const mr = await client.findOpenMergeRequest(
    { codeupRepositoryId: "123", codeupProjectId: 123 },
    { sourceBranch: "ai/REQ-1", targetBranch: "dev" }
  );
  assert.equal(mr.id, "4");
  assert.equal(mr.url, "https://codeup.example/mr/4");
  assert.equal(captured.options.headers["x-acs-action"], "ListMergeRequests");
  assert.equal(captured.url.pathname, "/api/v4/projects/merge_requests/advanced_search");
  assert.equal(captured.url.searchParams.get("organizationId"), "org");
  assert.equal(captured.url.searchParams.get("projectIds"), "123");
  assert.equal(captured.url.searchParams.get("state"), "opened");
});

test("Codeup branch and repository operations use current SDK routes", async () => {
  const captured = [];
  const http = {
    async request(url, options) {
      captured.push({ url, options });
      return {
        result: { branchName: "ai/test" },
        success: true
      };
    }
  };
  const client = new CodeupClient(
    {
      codeup: {
        accessKeyId: "AKID",
        accessKeySecret: "SECRET",
        organizationId: "org"
      }
    },
    {
      http,
      now: () => new Date("2026-01-02T03:04:05Z"),
      nonce: "fixed-nonce"
    }
  );
  await client.createBranch(
    { codeupRepositoryId: "123" },
    { branchName: "ai/test", ref: "master" }
  );
  await client.listRepositories("org", { search: "demo" });
  assert.equal(captured[0].url.pathname, "/repository/123/branches");
  assert.equal(captured[0].url.searchParams.get("organizationId"), "org");
  assert.equal(captured[0].options.headers["x-acs-action"], "CreateBranch");
  assert.deepEqual(JSON.parse(captured[0].options.body), {
    branchName: "ai/test",
    ref: "master"
  });
  assert.equal(captured[1].url.pathname, "/repository/list");
  assert.equal(captured[1].url.searchParams.get("organizationId"), "org");
  assert.equal(captured[1].url.searchParams.get("search"), "demo");
  assert.equal(captured[1].options.headers["x-acs-action"], "ListRepositories");
});
