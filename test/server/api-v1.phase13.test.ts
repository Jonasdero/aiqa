import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AuthorizationError } from "../../src/core/context";
import { API_V1_RESPONSE_STATUSES, API_V1_ROUTES, mapV1Error, mapV1Result } from "../../src/server/api-v1";

const ctx = { requestId: "req-phase13-test" };

test("Phase 13 route definitions have unique names and explicit idempotency", () => {
  expect(API_V1_ROUTES.every((route) => route.name.length > 0)).toBe(true);
  expect(new Set(API_V1_ROUTES.map((route) => route.name)).size).toBe(API_V1_ROUTES.length);
  expect(API_V1_ROUTES.every((route) => ["required", "optional", "off"].includes(route.idempotency))).toBe(true);
});

test("the shared v1 mapper preserves typed domain errors", () => {
  expect(mapV1Error(new AuthorizationError("forbidden_zone", "local"), ctx)).toEqual({
    status: 403,
    json: { error: 'zone "local" is not allowed for this principal', code: "forbidden_zone" },
  });
});

test("the shared v1 mapper hides unexpected internal errors and includes requestId", () => {
  const result = mapV1Error(new Error("database is locked"), ctx);
  expect(result.status).toBe(500);
  expect(result.json).toEqual({ error: "Internal error", code: "internal", requestId: ctx.requestId });
  expect(JSON.stringify(result.json)).not.toContain("database is locked");
});

test("v1 result normalization hides raw unexpected 400 messages from legacy handlers", () => {
  const result = mapV1Result({ status: 400, json: { error: "no such table: secrets" } }, ctx);
  expect(result.status).toBe(500);
  expect(JSON.stringify(result.json)).not.toContain("no such table: secrets");
});

test("realistic Cannot/Unknown failures remain generic internal errors", () => {
  for (const message of ["Cannot read properties of undefined (reading 'id')", "Unknown column secret in table principals"]) {
    const result = mapV1Error(new Error(message), ctx);
    expect(result.status).toBe(500);
    expect(result.json).toEqual({ error: "Internal error", code: "internal", requestId: ctx.requestId });
    expect(JSON.stringify(result.json)).not.toContain(message);
  }
});

test("OpenAPI route inventory matches API_V1_ROUTES in both directions", () => {
  const spec = fs.readFileSync(path.join(import.meta.dir, "../../docs/api/openapi.yaml"), "utf8");
  const documented = [...spec.matchAll(/^\s*x-aiqa-route-name:\s*(.+)$/gm)].map((match) => match[1].trim().replace(/^['"]|['"]$/g, ""));
  expect(new Set(documented)).toEqual(new Set(API_V1_ROUTES.map((route) => route.name)));
  expect(documented.length).toBe(API_V1_ROUTES.length);
});

test("OpenAPI method/path/scope/idempotency/status metadata matches API_V1_ROUTES in both directions", () => {
  const spec = fs.readFileSync(path.join(import.meta.dir, "../../docs/api/openapi.yaml"), "utf8");
  const documented = new Map<string, { method: string; path: string; scope: string | null; idempotency: string; statuses: number[]; responseStatuses: number[] }>();
  let currentPath = "";
  let currentMethod = "";
  let current: Partial<{ route: string; scope: string | null; idempotency: string; statuses: number[]; responseStatuses: number[] }> | null = null;
  for (const line of spec.split("\n")) {
    const pathMatch = line.match(/^\x20\x20(\/api\/v1\/[^:]+):$/);
    if (pathMatch) { currentPath = pathMatch[1]; currentMethod = ""; current = null; continue; }
    const methodMatch = line.match(/^\x20\x20\x20\x20(get|post|patch|delete):$/);
    if (methodMatch) { currentMethod = methodMatch[1].toUpperCase(); current = {}; continue; }
    if (!current) continue;
    const routeMatch = line.match(/^\x20\x20\x20\x20\x20\x20x-aiqa-route-name:\s*(.+)$/);
    const scopeMatch = line.match(/^\x20\x20\x20\x20\x20\x20x-aiqa-required-scope:\s*(.+)$/);
    const idempotencyMatch = line.match(/^\x20\x20\x20\x20\x20\x20x-aiqa-idempotency:\s*(.+)$/);
    const statusesMatch = line.match(/^\x20\x20\x20\x20\x20\x20x-aiqa-response-statuses:\s*\[([^\]]*)\]$/);
    const responsesMatch = line.match(/^\x20\x20\x20\x20\x20\x20responses:\s*\{(.+)\}$/);
    if (routeMatch) current.route = routeMatch[1].trim().replace(/^['"]|['"]$/g, "");
    if (scopeMatch) current.scope = scopeMatch[1].trim() === "null" ? null : scopeMatch[1].trim();
    if (idempotencyMatch) current.idempotency = idempotencyMatch[1].trim();
    if (statusesMatch) current.statuses = statusesMatch[1].split(",").filter(Boolean).map(Number);
    if (responsesMatch) current.responseStatuses = [...responsesMatch[1].matchAll(/"(\d+)":/g)].map((match) => Number(match[1]));
    if (current.route && current.scope !== undefined && current.idempotency && current.statuses && current.responseStatuses) {
      documented.set(current.route, { method: currentMethod, path: currentPath, scope: current.scope, idempotency: current.idempotency, statuses: current.statuses, responseStatuses: current.responseStatuses });
    }
  }
  expect(new Set(documented.keys())).toEqual(new Set(API_V1_ROUTES.map((route) => route.name)));
  expect(Object.keys(API_V1_RESPONSE_STATUSES).sort()).toEqual(API_V1_ROUTES.map((route) => route.name).sort());
  for (const route of API_V1_ROUTES) {
    const entry = documented.get(route.name);
    expect(entry).toBeDefined();
    expect(entry?.method).toBe(route.method);
    expect(entry?.path).toBe(route.name.slice(route.method.length + 1).replaceAll(":id", "{id}"));
    expect(entry?.scope).toBe(route.requiredScope);
    expect(entry?.idempotency).toBe(route.idempotency);
    expect(entry?.statuses).toEqual([...(API_V1_RESPONSE_STATUSES[route.name] ?? [])]);
    expect(entry?.responseStatuses).toEqual(entry?.statuses);
  }
});
