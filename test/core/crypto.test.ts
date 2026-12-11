import { test, expect, spyOn } from "bun:test";
import crypto from "node:crypto";
import { constantTimeEqual, sha256Hex } from "../../src/core/crypto";

test("sha256Hex matches node:crypto directly", () => {
  const value = "some-arbitrary-value";
  const expected = crypto.createHash("sha256").update(value, "utf8").digest("hex");
  expect(sha256Hex(value)).toBe(expected);
});

test("constantTimeEqual returns true for equal strings", () => {
  expect(constantTimeEqual("abc123", "abc123")).toBe(true);
});

test("constantTimeEqual returns false for different strings of the same length", () => {
  expect(constantTimeEqual("abc123", "abc124")).toBe(false);
});

test("constantTimeEqual does not throw on unequal-length inputs", () => {
  expect(() => constantTimeEqual("short", "a much longer string entirely")).not.toThrow();
  expect(constantTimeEqual("short", "a much longer string entirely")).toBe(false);
});

test("constantTimeEqual internally calls crypto.timingSafeEqual", () => {
  const spy = spyOn(crypto, "timingSafeEqual");
  try {
    constantTimeEqual("abc", "abc");
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
