import { test, expect } from "bun:test";
import { ROLES, isRole } from "../src/core/roles";

test("ROLES lists the three workflow roles in order", () => {
  expect(ROLES).toEqual(["implementer", "tester", "reviewer"]);
});

test("isRole accepts known roles", () => {
  expect(isRole("implementer")).toBe(true);
  expect(isRole("tester")).toBe(true);
  expect(isRole("reviewer")).toBe(true);
});

test("isRole rejects unknown roles", () => {
  expect(isRole("designer")).toBe(false);
  expect(isRole("")).toBe(false);
});
