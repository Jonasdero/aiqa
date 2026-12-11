import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import crypto from "node:crypto";
import { createServer } from "../../src/server/server";
import { resolveServerConfig } from "../../src/server/service-mode";
import { sha256Hex } from "../../src/core/crypto";
import { __closeCachedDbForTests } from "../../src/core/db";
import type { ServerConfig } from "../../src/server/service-mode";

let tmpHome: string;
let stop: (() => void) | null = null;
const ENV_KEYS = ["AIQA_SERVICE_MODE", "AIQA_BIND_ADDRESS", "AIQA_SESSION_SECRET_FILE", "AIQA_ALLOWED_ORIGINS", "AIQA_PUBLIC_URL"];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-hardening-"));
  process.env.AIQA_HOME = tmpHome;
  saved = {};
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  stop?.(); stop = null;
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const GOOD_ORIGIN = "http://good.example";
function serviceConfig(): ServerConfig {
  return {
    mode: "service", bindAddress: "127.0.0.1", allowedOrigins: [GOOD_ORIGIN],
    trustedProxyIps: new Set(["127.0.0.1", "::1"]), trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024, maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: crypto.randomBytes(32), bootstrapTokenHash: sha256Hex("bootstrap"),
    allowInsecureCookies: false,
  };
}

function rawRequest(url: string, lines: (host: string) => string[]): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => socket.write([...lines(`${hostname}:${port}`), "", ""].join("\r\n")));
    let data = "";
    socket.on("data", (c) => { data += c.toString("utf-8"); });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5000, () => { socket.destroy(); resolve(data); });
  });
}

test("service mode: body-less DELETE without Content-Length is not rejected with 411", async () => {
  const { server, url } = createServer({ port: 0, config: serviceConfig() });
  stop = () => server.stop(true);
  const response = await rawRequest(url, (host) => [
    "DELETE /api/tasks/AIQA-0001 HTTP/1.0", `Host: ${host}`, `Origin: ${GOOD_ORIGIN}`, "Connection: close",
  ]);
  expect(response).not.toContain(" 411 ");
  expect(response).toContain(" 401 "); // passes the size gate, stops at auth
});

test("service mode: chunked DELETE without Content-Length on a body-reading route is rejected with 411", async () => {
  const { server, url } = createServer({ port: 0, config: serviceConfig() });
  stop = () => server.stop(true);
  const response = await rawRequest(url, (host) => [
    "DELETE /api/v1/tasks/AIQA-0001/links HTTP/1.1", `Host: ${host}`, `Origin: ${GOOD_ORIGIN}`,
    "Transfer-Encoding: chunked", "Connection: close", "", "0",
  ]);
  expect(response).toContain(" 411 ");
});

test("local mode: a chunked body without Content-Length is rejected with 411 before it is read", async () => {
  const { server, url } = createServer({ port: 0 });
  stop = () => server.stop(true);
  for (const target of ["/api/tasks", "/api/v1/tasks"]) {
    const response = await rawRequest(url, (host) => [
      `POST ${target} HTTP/1.1`, `Host: ${host}`, "Content-Type: application/json",
      "Transfer-Encoding: chunked", "Connection: close", "", "2", "{}", "0",
    ]);
    expect(response).toContain(" 411 ");
  }
});

test("legacy JSON routes answer 400, not 500, for null and array bodies", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  for (const body of ["null", "[]", "5"]) {
    const res = await fetch(`${url}/api/tasks`, {
      method: "POST", headers: { "content-type": "application/json", "X-Aiqa-Token": token }, body,
    });
    expect(res.status).toBe(400);
  }
});

test("a malformed percent escape in a project name answers 400, not 500", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/projects/%E0%A4%A`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(res.status).toBe(400);
});

test("local mode accepts only loopback bind addresses", () => {
  for (const bad of ["::", "192.168.1.5", "0.0.0.0", "example.com"]) {
    process.env.AIQA_BIND_ADDRESS = bad;
    expect(() => resolveServerConfig({ mode: "local" })).toThrow(/AIQA_BIND_ADDRESS/);
  }
  for (const ok of ["127.0.0.1", "::1", "localhost"]) {
    process.env.AIQA_BIND_ADDRESS = ok;
    expect(resolveServerConfig({ mode: "local" }).bindAddress).toBe(ok);
  }
});

test("a session secret shorter than 32 bytes is rejected", () => {
  const file = path.join(tmpHome, "secret");
  process.env.AIQA_SESSION_SECRET_FILE = file;
  fs.writeFileSync(file, "too-short\n");
  expect(() => resolveServerConfig({ mode: "local" })).toThrow(/AIQA_SESSION_SECRET_FILE.*32/);
  fs.writeFileSync(file, `${"x".repeat(32)}\n`);
  expect(resolveServerConfig({ mode: "local" }).sessionSecret.length).toBe(32);
});
