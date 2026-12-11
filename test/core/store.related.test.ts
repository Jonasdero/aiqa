import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { addRelated, findSimilarOpenTasks, relatedOf } from "../../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-related-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- addRelated / relatedOf round-trip -------------------------------------------------------

test("addRelated links two tasks symmetrically, visible from either side", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "A", description: "First task." });
  const b = runNew("bug", { "no-dup-check": true, project: "photon", title: "B", description: "Second task." });

  addRelated(a, b);

  expect(relatedOf(a).map((r) => r.id)).toEqual([b]);
  expect(relatedOf(b).map((r) => r.id)).toEqual([a]);
});

test("addRelated is idempotent and order-independent", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "A", description: "First task." });
  const b = runNew("bug", { "no-dup-check": true, project: "photon", title: "B", description: "Second task." });

  addRelated(a, b);
  addRelated(b, a);

  expect(relatedOf(a).map((r) => r.id)).toEqual([b]);
  expect(relatedOf(b).map((r) => r.id)).toEqual([a]);
});

test("addRelated rejects a task related to itself", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "A", description: "First task." });
  expect(() => addRelated(a, a)).toThrow(/cannot be related to itself/);
});

test("addRelated rejects an unknown task id on either side", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "A", description: "First task." });
  expect(() => addRelated("QA-9999", a)).toThrow(/Task not found: QA-9999/);
  expect(() => addRelated(a, "QA-9999")).toThrow(/Task not found: QA-9999/);
});

test("relatedOf returns an empty array for a task with no related links", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "A", description: "First task." });
  expect(relatedOf(a)).toEqual([]);
});

// --- findSimilarOpenTasks heuristic -----------------------------------------------------------

test("findSimilarOpenTasks finds an existing open task sharing several significant words", () => {
  const existing = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Boundary matcher incorrectly matches PROD-12",
    description: "The search dialog boundary matcher matches substrings it should not.",
  });

  const matches = findSimilarOpenTasks(
    "Boundary matcher bug in search dialog",
    "The boundary matcher in the search dialog matches too broadly.",
    { project: "photon" }
  );

  expect(matches.map((m) => m.id)).toContain(existing);
  const match = matches.find((m) => m.id === existing)!;
  expect(match.sharedWords.length).toBeGreaterThanOrEqual(2);
});

test("findSimilarOpenTasks does not flag tasks sharing fewer than the threshold of significant words", () => {
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Totally unrelated topic", description: "Nothing in common here." });

  const matches = findSimilarOpenTasks("Completely different subject matter", "Another unrelated area entirely.", {
    project: "photon",
  });

  expect(matches).toEqual([]);
});

test("findSimilarOpenTasks excludes done and archived tasks", () => {
  const done = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Boundary matcher incorrectly matches PROD-12",
    description: "The search dialog boundary matcher matches substrings it should not.",
  });
  runMove(done, "archived");

  const matches = findSimilarOpenTasks(
    "Boundary matcher bug in search dialog",
    "The boundary matcher in the search dialog matches too broadly.",
    { project: "photon" }
  );

  expect(matches.map((m) => m.id)).not.toContain(done);
});

test("findSimilarOpenTasks respects an excludeId (so a task never flags itself)", () => {
  const id = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Boundary matcher incorrectly matches PROD-12",
    description: "The search dialog boundary matcher matches substrings it should not.",
  });

  const matches = findSimilarOpenTasks(
    "Boundary matcher incorrectly matches PROD-12",
    "The search dialog boundary matcher matches substrings it should not.",
    { project: "photon", excludeId: id }
  );

  expect(matches.map((m) => m.id)).not.toContain(id);
});

test("findSimilarOpenTasks scopes matches to the given project", () => {
  runNew("bug", { "no-dup-check": true,
    project: "other-project",
    title: "Boundary matcher incorrectly matches PROD-12",
    description: "The search dialog boundary matcher matches substrings it should not.",
  });

  const matches = findSimilarOpenTasks(
    "Boundary matcher bug in search dialog",
    "The boundary matcher in the search dialog matches too broadly.",
    { project: "photon" }
  );

  expect(matches).toEqual([]);
});

// --- AIQA-0133: dedup hint noise (stopwords, title weighting, ranking, cap) ---------------------

// A body closely modeled on the real AIQA-0132 template output — every word an old heuristic
// counted as "significant" (Evidence, Regression, Implementation, Status, Unknown, the year,
// the project name...) appears in every task's body via buildTaskBody.
const TEMPLATE_BODY_SECTIONS = [
  "Evidence",
  "Regression",
  "Implementation Notes",
  "Status",
  "Unknown",
  "Acceptance Criteria",
  "- [ ] Evidence recorded",
  "- [ ] Regression check 2026",
  "Manual Test Plan",
  "Comments",
  "Related",
].join("\n");

test("findSimilarOpenTasks ignores template-section words when scoring matches (AIQA-0133)", () => {
  // Existing open task whose body is thick with template words but shares NO real vocabulary.
  runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Evidence recorder drops png",
    description: TEMPLATE_BODY_SECTIONS,
  });

  // New intake modeled on the AIQA-0132 one: a genuinely different ticket in the same project.
  const matches = findSimilarOpenTasks(
    "Rework board rendering pipeline",
    "The board should not print closed sections. Implementation Notes: Status Unknown 2026 Evidence Regression Acceptance Criteria Comments.",
    { project: "photon" }
  );

  expect(matches).toEqual([]);
});

test("findSimilarOpenTasks ignores bare years/dates and the project name (AIQA-0133)", () => {
  runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Regression evidence 2026",
    description: `${TEMPLATE_BODY_SECTIONS}\nphoton audit trail 2026-11-05 2027`,
  });

  const matches = findSimilarOpenTasks(
    "Photon planning 2027",
    "Timeline work for the 2026 and 2027 audit windows.",
    { project: "photon" }
  );

  expect(matches).toEqual([]);
});

test("findSimilarOpenTasks still surfaces a true reworded duplicate (AIQA-0133)", () => {
  const existing = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Boundary matcher incorrectly matches substrings",
    description: "The search dialog matcher over-matches tokens it should not.",
  });

  const matches = findSimilarOpenTasks(
    "Search matcher over-matches tokens",
    "The dialog matcher flags tokens that are unrelated.",
    { project: "photon" }
  );

  const match = matches.find((m) => m.id === existing);
  expect(match).toBeDefined();
  expect(match!.score).toBeGreaterThanOrEqual(2);
  expect(match!.sharedWords.length).toBeGreaterThanOrEqual(2);
});

test("a description-only match ranks clearly below a title-driven match (AIQA-0133)", () => {
  // Task sharing real words only with the NEW DESCRIPTION.
  const descOnly = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Unrelated epic title here",
    description: "Orchestrator schedules nightly snapshot verification jobs.",
  });
  // Task sharing real words with the NEW TITLE.
  const titleDriven = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Snapshot verification fails",
    description: "Something entirely different from the new intake description vocabulary.",
  });

  const matches = findSimilarOpenTasks(
    "Snapshot verification fails on nightlies",
    "Orchestrator schedules nightly snapshot verification jobs for snapshots.",
    { project: "photon" }
  );

  const descMatch = matches.find((m) => m.id === descOnly);
  const titleMatch = matches.find((m) => m.id === titleDriven);
  expect(titleMatch).toBeDefined();
  expect(titleMatch!.score).toBeGreaterThan((descMatch?.score ?? 0));
  if (descMatch) expect(matches.indexOf(titleMatch!)).toBeLessThan(matches.indexOf(descMatch));
});

test("findSimilarOpenTasks caps output at 5 ranked matches with scores (AIQA-0133)", () => {
  // 7 distinct open tasks; each shares exactly two distinctive title words with the new intake
  // (pairWord1/pairWord2 per task), so none of the shared words trips the generic-word gate.
  const pairs: Array<[string, string]> = [
    ["alphabravo", "zephyrquartz"],
    ["charliedelta", "moonfrost"],
    ["echofoxtrot", "suncobble"],
    ["golfhotel", "riverpine"],
    ["indiajuliet", "stormlatch"],
    ["kilo", "northmesh"],
    ["lima", "cloudbank"],
  ];
  for (const [first, second] of pairs) {
    runNew("bug", { "no-dup-check": true,
      project: "photon",
      title: `${first} ${second} customer portal`,
      description: `Handles ${first} and ${second} requests through the customer portal.`,
    });
  }

  const matches = findSimilarOpenTasks(
    pairs.map(([a, b]) => `${a} ${b}`).join(" "),
    "Rework the routing.",
    { project: "photon" }
  );

  expect(matches.length).toBeLessThanOrEqual(5);
  expect(matches.length).toBeGreaterThan(0);
  for (let i = 1; i < matches.length; i++) {
    expect(matches[i - 1].score).toBeGreaterThanOrEqual(matches[i].score);
  }
  for (const m of matches) {
    expect(Number.isFinite(m.score)).toBe(true);
    expect(m.sharedWords.length).toBeGreaterThan(0);
  }
});

test("a very common word cannot manufacture a duplicate on its own (AIQA-0133 generic-word gate)", () => {
  // 5+ open tasks containing the probe word => the word becomes generic and carries no title evidence.
  for (let i = 0; i < 6; i++) {
    runNew("bug", { "no-dup-check": true,
      project: "photon",
      title: `Companion task ${i} replayer`,
      description: `Ordinary task number ${i}.`,
    });
  }
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Ordinary companion filler", description: "Fills up the generic word threshold." });

  const matches = findSimilarOpenTasks(
    "Replayer for the companion workflow",
    "Totally different work.",
    { project: "photon" }
  );

  expect(matches).toEqual([]);
});

test("new --no-dup-check skips the duplicate warning output entirely (AIQA-0133)", () => {
  runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Boundary matcher incorrectly matches substrings",
    description: "The search dialog matcher over-matches tokens it should not.",
  });

  const errors: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    runNew("bug", {
      project: "photon",
      title: "Search matcher over-matches tokens",
      description: "The dialog matcher flags tokens that are unrelated.",
      "no-dup-check": true,
    });
  } finally {
    console.error = origErr;
  }
  expect(errors.some((e) => e.includes("possible duplicate/related task"))).toBe(false);
});

test("a generic description word matching many open tasks cannot manufacture a duplicate (Muse P1, AIQA-0133)", () => {
  // Five open tasks share ONLY boilerplate description vocabulary with the new intake; their titles
  // share nothing with it. Before the uniform generic-word gate this still warned: the gate used
  // to apply to title words only, so a description word matching 5+ tasks tallied toward the
  // threshold (min 2 shared words) and the score.
  for (const title of ["Widget export stalls", "Widget import stalls", "Widget delete stalls", "Widget rename stalls", "Widget merge stalls"]) {
    runNew("bug", { "no-dup-check": true, project: "photon", title, description: "customer portal affinity cohort repro." });
  }

  const matches = findSimilarOpenTasks(
    "Onboarding calendar rendering",
    "customer portal login journey.",
    { project: "photon" }
  );

  expect(matches).toEqual([]);
});

test("umlaut words tokenize as single words and carry duplicate evidence (Muse P2, AIQA-0133)", () => {
  const existing = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Prüfsumme falsch berechnet",
    description: "Die Prüfsumme stimmt nicht mit dem Ziel überein.",
  });

  const matches = findSimilarOpenTasks(
    "Prüfsumme stimmt nicht",
    "Duplicate of the checksum defect described separately.",
    { project: "photon" }
  );

  const match = matches.find((m) => m.id === existing);
  expect(match).toBeDefined();
  // The old [a-z0-9] tokenizer split prüfsumme into pr/fen fragments and dropped both by the
  // length rule, so German duplicate pairs sharing only umlaut words produced ZERO evidence.
  expect(match!.sharedWords).toContain("prüfsumme");
  expect(match!.score).toBeGreaterThanOrEqual(2);
});

test("a strong title duplicate ranks ahead of a description-only crowd and is never capped out (Oracle P2, AIQA-0133)", () => {
  // Six candidates share REAL TITLE vocabulary with the intake (two NATO words each; every token
  // appears in at most two tasks, well under the generic-word gate), three more candidates share
  // ONLY description vocabulary. Oracle finding 3: purely weighted scoring let the description
  // crowd (7 words => score 7) outrank and even cap-out the title matches (score 6).
  const pairs = [
    ["alpha", "bravo"], ["charlie", "delta"], ["echo", "foxtrot"],
    ["alpha", "charlie"], ["bravo", "echo"], ["delta", "foxtrot"],
  ];
  const titleIds = pairs.map((p, i) =>
    runNew("bug", { "no-dup-check": true, project: "photon", title: `${p[0]} ${p[1]} fillerpad${i}`, description: "completely separate boilerplate anchor text." })
  );
  const descIds = [0, 1, 2].map((i) =>
    runNew("bug", { "no-dup-check": true, project: "photon", title: `Totally separate subject ${i}`, description: "orchestrator schedules nightly snapshot verification jobs repeatedly." })
  );

  const matches = findSimilarOpenTasks(
    "Alpha bravo charlie delta echo foxtrot",
    "Orchestrator schedules nightly snapshot verification jobs.",
    { project: "photon" }
  );

  expect(matches.length).toBe(5);
  // All five capped-out matches are title-driven; every description-only candidate is excluded
  // despite outscoring them.
  const ids = matches.map((m) => m.id);
  for (const id of descIds) expect(ids).not.toContain(id);
  for (const id of ids) expect(titleIds).toContain(id);
});

test("compound project names contribute no duplicate evidence via the project column (Oracle P2, AIQA-0133)", () => {
  runNew("bug", { "no-dup-check": true, project: "alpha_beta", title: "Totally unrelated cleanup chore", description: "nothing matches here." });

  const matches = findSimilarOpenTasks(
    "Alpha beta dashboard",
    "nothing else is relevant.",
    { project: "alpha_beta" }
  );

  expect(matches).toEqual([]);
});

test("the duplicate refusal shows the similarity score of the match (AIQA-0133)", () => {
  runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Boundary matcher incorrectly matches substrings",
    description: "The search dialog matcher over-matches tokens it should not.",
  });

  expect(() => runNew("bug", {
    project: "photon",
    title: "Search matcher over-matches tokens",
    description: "The dialog matcher flags unrelated tokens.",
  })).toThrow(/\(score \d+, (medium|high)\)/);
});

// --- AIQA-0135: matcher v2 (in-process, field-aware, IDF-weighted) -------------------------------

test("AIQA-0135: stores-capital-umlaut titles still match a folded query (dedup half of AIQA-0134)", () => {
  const existing = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Überprüfung der Zugriffsrechte schlägt fehl",
    description: "Die Überprüfung endet mit einem Fehler im Rechtemanagement.",
  });

  const matches = findSimilarOpenTasks(
    "überprüfung der zugriffsrechte fehlgeschlagen",
    "Fehler bei der überprüfung im rechtemanagement.",
    { project: "photon" }
  );

  const match = matches.find((m) => m.id === existing);
  expect(match).toBeDefined();
  expect(match!.sharedWords).toContain("überprüfung");
});

test("AIQA-0135: a candidate loading its whole small vocabulary in common with the query still ranks by min-side normalization", () => {
  // Distinctive vocabulary shared ONLY through the description, in an otherwise tiny corpus, must
  // produce a score — normalization (min-side) must not starve it to zero either.
  const existing = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Nightly rebuild pipeline",
    description: "The snapshot orchestrator drops expired retention leases every night.",
  });
  void existing;
  const matches = findSimilarOpenTasks(
    "Retention orchestrator drops leases",
    "Every night the snapshot retention orchestrator drops expired leases.",
    { project: "photon" }
  );
  const match = matches.find((m) => m.title === "Nightly rebuild pipeline");
  expect(match).toBeDefined();
  expect(match!.score).toBeGreaterThan(0);
  expect(match!.sharedWords.length).toBeGreaterThanOrEqual(2);
});

test("matcher v2 score never exceeds the documented 0-100 scale (Muse P1-1, AIQA-0135)", async () => {
  const { findSimilarOpenTasksDetailed } = await import("../../src/core/store");
  // Oracle round-2 verification (F2): the uncapped formula must actually EXCEED 100 for this test
  // to pin the cap, and the candidate match must be unconditional. Shape: a STOPWORD-ONLY query
  // title gives a near-zero query weight, while both rare query-description tokens live in the
  // candidate TITLE (3x weight) — uncapped the measured score is 300, capped it is exactly 100.
  runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "zxqrbl jkwqvt anchor words here",
    description: "Completely separate boilerplate anchor text.",
  });

  const matches = findSimilarOpenTasksDetailed(
    "task users description",
    "zxqrbl jkwqvt",
    { project: "photon" }
  );

  const target = matches.find((m) => m.sharedWords.includes("zxqrbl"));
  expect(target).toBeDefined();
  for (const m of matches) expect(m.score).toBeLessThanOrEqual(100);
  expect(target!.score).toBe(100); // remove the cap and this test fails (uncapped: 300)
});

test("post-creation matching with excludeId does not self-contaminate document frequencies (Oracle F3, AIQA-0135/0136)", async () => {
  const { findSimilarOpenTasksDetailed, loadTask } = await import("../../src/core/store");
  // Four existing tasks share the distinctive vocabulary...
  for (const t of ["alpha", "bravo", "charlie", "delta"]) {
    runNew("bug", { "no-dup-check": true, project: "photon", title: `Orchestrator snapshot ${t} failure`, description: "Retention snapshot words." });
  }
  // ...the fifth is the same ticket, created; the MCP possibleDuplicates path then matches
  // POST-creation with excludeId=<the new task>. df must be computed over the four OLD tasks
  // (4 < GENERIC_WORD_HIT_LIMIT), not five — otherwise the gate eats the evidence and the
  // enrichment reports nothing.
  const fifth = runNew("bug", { "no-dup-check": true, project: "photon", title: "Orchestrator snapshot echo failure", description: "Retention snapshot words again." });
  const fifthBody = loadTask(fifth);

  const matches = findSimilarOpenTasksDetailed(fifthBody.data.id ? `Orchestrator snapshot echo failure` : "x", "Retention snapshot words again.", { project: "photon", excludeId: fifth });

  expect(matches.map((m) => m.id)).not.toContain(fifth);
  expect(matches.length).toBe(4);
});
