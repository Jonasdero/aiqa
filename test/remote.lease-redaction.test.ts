import { expect, test } from "bun:test";
import { createMcpBackend } from "../src/mcp";
import { createRemoteClient, type RemoteFetch } from "../src/core/remote";

const leaseToken = "aiqa_lease_credential-bearing-test";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

test("remote transport preserves leaseToken on every credential-bearing lease route", async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchImpl: RemoteFetch = async (input, init) => {
    requests.push({
      path: new URL(String(input)).pathname,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return jsonResponse({ ok: true });
  };
  const client = createRemoteClient({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "auth-secret" },
    fetchImpl,
  });
  const paths = [
    "/tasks/QA-0001/move",
    "/tasks/QA-0001/transition",
    "/leases/LEASE-0001/heartbeat",
    "/leases/LEASE-0001/release",
    "/leases/LEASE-0001/abandon",
    "/tasks/QA-0001/complete",
  ];

  for (const path of paths) {
    await client.request("POST", path, { leaseToken, nested: { leaseToken } });
  }

  expect(requests).toHaveLength(paths.length);
  for (const request of requests) {
    expect(request.body.leaseToken).toBe(leaseToken);
    expect(request.body.nested).toEqual({ leaseToken: "aiqa_lease_[REDACTED]" });
  }
});

test("MCP transition sends its lease credential unchanged to remote transport", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const backend = createMcpBackend({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "auth-secret" },
    fetchImpl: async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/api/v1/tasks/QA-0001/transition");
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ ok: true });
    },
  });

  await backend.invoke("aiqa_task_transition", {
    taskId: "QA-0001",
    status: "ready_for_ai",
    leaseToken,
  }, "transition-key");

  expect(requestBody).toEqual({ status: "ready_for_ai", leaseToken });
});
