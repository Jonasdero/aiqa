import { test, expect, afterEach } from "bun:test";
import * as api from "../../../src/server/ui/api";

// This module is the typed fetch client documented at the top of src/server/ui/api.ts:
//   - Reads (getJson-backed helpers) throw an ApiError on any non-2xx response, carrying the
//     server's `error` string (or a generic fallback if the body has none).
//   - Writes (the post* helpers) also throw ONLY on non-2xx, carrying the same `error` string, and
//     otherwise resolve with the parsed 2xx body as-is — including an optional `warning` field, so a
//     2xx-with-warning is still a success and must never be retried by the caller.
// We mock global fetch to assert both the URL/query construction and this error contract.

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// mutatingFetch's csrfCookieValue() only reads document.cookie when `document` is defined (its
// `typeof document === "undefined"` guard exists solely for this Bun test runtime, which has no DOM
// global otherwise). Setting a fake document here, once, at module scope, makes that real branch
// exercisable for the CSRF-header tests below without affecting any other test in this file — none
// of the other tests assert on X-Aiqa-Csrf, so a present-but-irrelevant document.cookie is a no-op
// for them.
(globalThis as any).document = { cookie: "aiqa_csrf=faketoken123" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function captureFetch(response: Response | ((url: string, init?: RequestInit) => Response)) {
  const calls: { url: string; init?: RequestInit }[] = [];
  (globalThis as any).fetch = (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const res = typeof response === "function" ? response(url, init) : response;
    return Promise.resolve(res);
  };
  return calls;
}

// --- URL / query construction (GET helpers) ---------------------------------

test("getBoard: with no project, requests /api/board without a query string", async () => {
  const calls = captureFetch(jsonResponse({ statuses: [], columns: [], auditEnabled: false, projects: [] }));
  await api.getBoard();
  expect(calls[0].url).toBe("/api/board");
});

test("getBoard: with a project, appends an encoded ?project= query", async () => {
  const calls = captureFetch(jsonResponse({ statuses: [], columns: [], auditEnabled: false, projects: [] }));
  await api.getBoard("my project/x");
  expect(calls[0].url).toBe("/api/board?project=my%20project%2Fx");
});

test("getTask: url-encodes the task id into the path", async () => {
  const calls = captureFetch(
    jsonResponse({ data: {}, body: "", title: "", evidence: [], regressions: [], parent: null, children: [] }),
  );
  await api.getTask("QA/0001 weird");
  expect(calls[0].url).toBe("/api/tasks/QA%2F0001%20weird");
});

test("getTaskGit: url-encodes the task id and appends /git", async () => {
  const calls = captureFetch(jsonResponse({ enabled: false }));
  await api.getTaskGit("QA-0001");
  expect(calls[0].url).toBe("/api/tasks/QA-0001/git");
});

test("search: builds a ?q= query and omits project when not given", async () => {
  const calls = captureFetch(jsonResponse({ term: "foo", results: [] }));
  await api.search("foo bar");
  expect(calls[0].url).toBe("/api/search?q=foo+bar");
});

test("search: includes project in the query string when given", async () => {
  const calls = captureFetch(jsonResponse({ term: "foo", results: [] }));
  await api.search("foo", "aiqa");
  expect(calls[0].url).toBe("/api/search?q=foo&project=aiqa");
});

test("getStats: with no project, requests /api/stats without a query string", async () => {
  const calls = captureFetch(jsonResponse({ total: 0, byStatus: [], byProject: [], regressions: 0 }));
  await api.getStats();
  expect(calls[0].url).toBe("/api/stats");
});

test("getStats: with a project, appends an encoded ?project= query", async () => {
  const calls = captureFetch(jsonResponse({ total: 0, byStatus: [], byProject: [], regressions: 0 }));
  await api.getStats("acme corp");
  expect(calls[0].url).toBe("/api/stats?project=acme%20corp");
});

test("evidenceUrl: url-encodes both the id and the filename", () => {
  expect(api.evidenceUrl("QA/1", "a b.png")).toBe("/api/evidence/QA%2F1/a%20b.png");
});

// --- URL / body construction (POST helpers) ---------------------------------

test("postNewTask: POSTs to /api/tasks with the fields as a JSON body", async () => {
  const calls = captureFetch(jsonResponse({ ok: true, id: "QA-0099" }));
  const fields = { type: "bug", project: "aiqa", title: "T", description: "D", risk: "low", regressionRequired: false };
  await api.postNewTask(fields);
  expect(calls[0].url).toBe("/api/tasks");
  expect(calls[0].init?.method).toBe("POST");
  expect(JSON.parse(calls[0].init?.body as string)).toEqual(fields);
});

test("postSetParent: POSTs { parentId } to the /parent endpoint, url-encoding the id", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.postSetParent("QA/1", "QA-0002");
  expect(calls[0].url).toBe("/api/tasks/QA%2F1/parent");
  expect(JSON.parse(calls[0].init?.body as string)).toEqual({ parentId: "QA-0002" });
});

test("postSetParent: passing null parentId detaches (sent through as null, not omitted)", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.postSetParent("QA-1", null);
  expect(JSON.parse(calls[0].init?.body as string)).toEqual({ parentId: null });
});

test("postMove: POSTs { status } to the /move endpoint", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.postMove("QA-1", "in_progress");
  expect(calls[0].url).toBe("/api/tasks/QA-1/move");
  expect(JSON.parse(calls[0].init?.body as string)).toEqual({ status: "in_progress" });
});

test("postCheck: POSTs { section, index } to the /check endpoint", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.postCheck("QA-1", "acceptance", 2);
  expect(calls[0].url).toBe("/api/tasks/QA-1/check");
  expect(JSON.parse(calls[0].init?.body as string)).toEqual({ section: "acceptance", index: 2 });
});

test("postAddEvidence: PUTs raw png bytes with an image/png content-type and optional encoded caption query", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  const buf = new Uint8Array([1, 2, 3]).buffer;
  await api.postAddEvidence("QA-1", buf, "a caption");
  expect(calls[0].url).toBe("/api/tasks/QA-1/evidence?caption=a%20caption");
  expect(calls[0].init?.method).toBe("POST");
  expect((calls[0].init?.headers as Record<string, string>)["content-type"]).toBe("image/png");
  expect(calls[0].init?.body).toBe(buf);
});

test("postAddEvidence: omits the query string entirely when no caption is given", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.postAddEvidence("QA-1", new ArrayBuffer(0));
  expect(calls[0].url).toBe("/api/tasks/QA-1/evidence");
});

// --- Read error-propagation contract -----------------------------------------

test("a GET helper throws an ApiError carrying the server's error string on non-2xx", async () => {
  captureFetch(jsonResponse({ error: "task not found" }, 404));
  await expect(api.getTask("QA-9999")).rejects.toThrow("task not found");
  captureFetch(jsonResponse({ error: "task not found" }, 404));
  await expect(api.getTask("QA-9999")).rejects.toBeInstanceOf(api.ApiError);
});

test("a GET helper falls back to a generic message when the non-2xx body has no error field", async () => {
  captureFetch(jsonResponse({}, 500));
  await expect(api.getBoard()).rejects.toThrow(/Request failed/);
});

test("a GET helper falls back to a generic message when the non-2xx body is empty", async () => {
  (globalThis as any).fetch = () => Promise.resolve(new Response("", { status: 500 }));
  await expect(api.getStats()).rejects.toThrow(/Request failed/);
});

test("a GET helper resolves normally (no throw) on a 2xx response", async () => {
  captureFetch(jsonResponse({ total: 5, byStatus: [], byProject: [], regressions: 1, byProjectStatus: [], attention: [] }));
  await expect(api.getStats()).resolves.toEqual({ total: 5, byStatus: [], byProject: [], regressions: 1, byProjectStatus: [], attention: [] });
});

// --- Write error/warning-propagation contract --------------------------------

test("a POST helper throws an ApiError carrying the server's error string on non-2xx and never returns a partial result", async () => {
  captureFetch(jsonResponse({ error: "validation failed: title required" }, 400));
  await expect(api.postNewTask({ type: "bug", project: "aiqa", title: "", description: "", risk: "low", regressionRequired: false }))
    .rejects.toThrow("validation failed: title required");
});

test("a POST helper resolves as a success on 2xx even when the body carries a `warning` (2xx-with-warning is still success, not a retryable failure)", async () => {
  captureFetch(jsonResponse({ ok: true, warning: "regression not linked to a real commit" }));
  const result = await api.postMove("QA-1", "done");
  expect(result).toEqual({ ok: true, warning: "regression not linked to a real commit" });
});

test("a POST helper resolves plainly on 2xx with no warning present", async () => {
  captureFetch(jsonResponse({ ok: true }));
  const result = await api.postDone("QA-1");
  expect(result).toEqual({ ok: true });
  expect((result as any).warning).toBeUndefined();
});

test("postAddEvidence follows the same non-2xx-throws / 2xx-resolves contract as the JSON-body POST helpers", async () => {
  captureFetch(jsonResponse({ error: "evidence too large" }, 413));
  await expect(api.postAddEvidence("QA-1", new ArrayBuffer(0))).rejects.toThrow("evidence too large");

  captureFetch(jsonResponse({ ok: true, warning: "large file" }));
  await expect(api.postAddEvidence("QA-1", new ArrayBuffer(0))).resolves.toEqual({ ok: true, warning: "large file" });
});

// --- CSRF header propagation (mutatingFetch) ---------------------------------
// The module-scope fake `document.cookie` set near the top of this file makes csrfCookieValue()
// take its real (non-null) branch, so these tests can assert mutatingFetch actually attaches the
// X-Aiqa-Csrf double-submit header when a CSRF cookie is present.

test("postMove: sends X-Aiqa-Csrf from the CSRF cookie (via the shared postJson -> mutatingFetch path)", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.postMove("QA-1", "in_progress");
  expect((calls[0].init?.headers as Record<string, string>)["X-Aiqa-Csrf"]).toBe("faketoken123");
});

test("deleteTask: sends X-Aiqa-Csrf from the CSRF cookie", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.deleteTask("QA-1");
  expect((calls[0].init?.headers as Record<string, string>)["X-Aiqa-Csrf"]).toBe("faketoken123");
});

test("deleteProject: sends X-Aiqa-Csrf from the CSRF cookie", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.deleteProject("acme");
  expect((calls[0].init?.headers as Record<string, string>)["X-Aiqa-Csrf"]).toBe("faketoken123");
});

test("postAddEvidence: sends X-Aiqa-Csrf from the CSRF cookie", async () => {
  const calls = captureFetch(jsonResponse({ ok: true }));
  await api.postAddEvidence("QA-1", new ArrayBuffer(0));
  expect((calls[0].init?.headers as Record<string, string>)["X-Aiqa-Csrf"]).toBe("faketoken123");
});
