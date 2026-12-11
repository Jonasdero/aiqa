import { expect, test } from "bun:test";
import { createMcpBackend } from "../src/mcp";
import { createRemoteClient, type RemoteFetch } from "../src/core/remote";
import { mapV1Result } from "../src/server/api-v1";

const externalId = "api_provider_identifier_1234567890";

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

const env = { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "auth-token" };

test("remote link requests and responses preserve externalId while redacting free text", async () => {
  const requests: RequestInit[] = [];
  const fetchImpl: RemoteFetch = async (_input, init) => {
    requests.push(init ?? {});
    return response({ links: [{ id: "LNK-1", externalId, url: "https://user:pass@example.test", metadata: '{"token":"aiqa_pat_secret_123456"}' }] });
  };
  const client = createRemoteClient({ env, fetchImpl });
  const body = { system: "linear", relation: "issue", externalId, url: "https://user:pass@example.test", metadata: '{"token":"aiqa_pat_secret_123456"}' };
  await client.request("POST", "/tasks/QA-1/links", body);
  const requestBody = JSON.parse(String(requests[0]?.body));
  expect(requestBody.externalId).toBe(externalId);
  expect(requestBody.url).not.toContain("pass");
  expect(requestBody.metadata).not.toContain("secret_123456");
  const result = await client.request("GET", "/tasks/QA-1/links");
  expect(result.links[0].externalId).toBe(externalId);
  expect(result.links[0].url).not.toContain("pass");
  expect(result.links[0].metadata).not.toContain("secret_123456");
});

test("MCP link add/list preserves externalId while redacting free text", async () => {
  const requests: RequestInit[] = [];
  const fetchImpl: RemoteFetch = async (_input, init) => {
    requests.push(init ?? {});
    return response({ links: [{ id: "LNK-1", externalId, url: "https://user:pass@example.test", metadata: '{"token":"aiqa_pat_secret_123456"}' }] });
  };
  const backend = createMcpBackend({ env, fetchImpl });
  await backend.invoke("aiqa_task_link_add", { taskId: "QA-1", system: "linear", relation: "issue", externalId, url: "https://user:pass@example.test", metadata: '{"token":"aiqa_pat_secret_123456"}' }, "key-1");
  expect(JSON.parse(String(requests[0]?.body))).toMatchObject({ externalId });
  const result = await backend.invoke("aiqa_task_links_get", { taskId: "QA-1" }, "key-2") as { links: Array<Record<string, unknown>> };
  expect(result.links[0].externalId).toBe(externalId);
  expect(result.links[0].url).not.toContain("pass");
});

test("v1 response redaction preserves task-link identifiers", () => {
  const result = mapV1Result({
    status: 200,
    json: { links: [{ externalId, url: "https://user:pass@example.test", metadata: '{"token":"aiqa_pat_secret_123456"}' }] },
  }, { requestId: "req-1" });
  const link = (result.json as { links: Array<Record<string, unknown>> }).links[0];
  expect(link.externalId).toBe(externalId);
  expect(link.url).not.toContain("pass");
  expect(link.metadata).not.toContain("secret_123456");
});
