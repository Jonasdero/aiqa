import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { API_V1_ROUTES, authorizeV1Route } from "../../src/server/api-v1";
import { runNew } from "../../src/commands/new";
import { loadTask } from "../../src/core/store";
import { ZONES, type RequestContext } from "../../src/core/context";
import { __closeCachedDbForTests } from "../../src/core/db";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-v1dup-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { __closeCachedDbForTests(); delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

const SEED = { project: "web", title: "Boundary matcher incorrectly matches substrings", description: "The search dialog matcher over-matches tokens it should not." };
const DUP = { type: "bug", project: "web", title: "Search matcher over-matches tokens", description: "The dialog matcher flags tokens that are unrelated." };
const route = API_V1_ROUTES.find((r) => r.name === "POST /api/v1/tasks")!;

function ctxOf(zones: string[], scopes: string[] = ["task:create", "task:update"]): RequestContext {
  return { requestId: "r", principalId: "p", actor: null, principalType: "agent", scopes, zones } as unknown as RequestContext;
}
async function create(body: Record<string, unknown>, ctx: RequestContext) {
  const url = new URL("http://x/api/v1/tasks");
  const req = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return route.handler([], { req, url, requestContext: ctx });
}

test("v1 create: 409 duplicate_candidates, reuse 200 with a comment, dupNew 201", async () => {
  const existing = runNew("bug", SEED);
  const ctx = ctxOf(["local"]);
  const refused = await create(DUP, ctx);
  expect(refused.status).toBe(409);
  expect(refused.json).toMatchObject({ code: "duplicate_candidates", candidates: [{ candidateId: existing }] });

  const reused = await create({ ...DUP, dupReuse: existing }, ctx);
  expect(reused.status).toBe(200);
  expect(reused.json).toMatchObject({ id: existing, reused: true });
  expect(loadTask(existing).body).toContain(DUP.title);

  expect((await create({ ...DUP, dupNew: true }, ctx)).status).toBe(201);
});

test("v1 create: dupReuse / dupRelated need task:update and a visible target (404 otherwise)", async () => {
  const other = ZONES.find((z) => z !== "local")!;
  const hidden = runNew("bug", { ...SEED, zone: other });
  const visible = runNew("bug", { project: "web", title: "Calendar export leap days", description: "ICS crash." });

  const noUpdate = ctxOf(["local"], ["task:create"]);
  expect((await create({ ...DUP, dupReuse: visible }, noUpdate)).status).toBe(403);
  expect((await create({ ...DUP, dupRelated: visible }, noUpdate)).status).toBe(403);
  // the replay pre-check agrees
  expect(authorizeV1Route(route, [], noUpdate, JSON.stringify({ ...DUP, dupReuse: visible }))?.status).toBe(403);

  const ctx = ctxOf(["local"]);
  expect((await create({ ...DUP, dupReuse: hidden }, ctx)).status).toBe(404);
  expect((await create({ ...DUP, dupRelated: hidden }, ctx)).status).toBe(404);
  expect(authorizeV1Route(route, [], ctx, JSON.stringify({ ...DUP, dupReuse: hidden }))?.status).toBe(404);
  // and the hidden task never shows up as a candidate
  expect((await create(DUP, ctx)).status).toBe(201);
});
