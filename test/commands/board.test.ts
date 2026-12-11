import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { renderBoard, boardColumns, papercutNudgeLine } from "../../src/commands/board";
import { STATUSES } from "../../src/core/status";
import { createPapercut, loadTask, updateTask } from "../../src/core/store";
import { PAPERCUT_NUDGE_THRESHOLD } from "../../src/core/papercut";
import { runPriority } from "../../src/commands/priority";
import { runComment } from "../../src/commands/comment";
import { runPass } from "../../src/commands/pass";
import { runDone } from "../../src/commands/done";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-board-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("groups tasks under their status heading", () => {
  runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Boundary matching bug",
    description: "Board view should show the backlog bug.",
    risk: "high",
  });
  const board = renderBoard();
  expect(board).toContain("BACKLOG");
  expect(board).toContain("QA-0001 photon high Boundary matching bug");
});

test("omits empty status groups", () => {
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Bug", description: "Board view should omit empty groups." });
  const board = renderBoard();
  expect(board).not.toContain("DONE");
});

test("returns a message when there are no tasks at all", () => {
  const board = renderBoard();
  expect(board).toBe("No tasks yet. Run `aiqa new` to create one.");
});

test("orders tasks within a status bucket by priority, not alphabetically", () => {
  const alpha = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Alpha bug",
    description: "Board ordering should not just be alphabetical.",
  });
  const zulu = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Zulu bug",
    description: "This one should render first once prioritized.",
  });

  runPriority(zulu, { rank: 1 });

  const board = renderBoard();
  expect(board.indexOf(zulu)).toBeLessThan(board.indexOf(alpha));
});

test("commenting on the older of two same-priority tasks does not push it behind the newer one", () => {
  const older = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Older bug",
    description: "Created first, should stay first in the queue.",
  });
  const newer = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Newer bug",
    description: "Created second, should stay second in the queue.",
  });

  runComment(older, "Leaving a diagnostic note - this must not reorder the board.");

  const board = renderBoard();
  expect(board.indexOf(older)).toBeLessThan(board.indexOf(newer));
});

test("--project filters the text board to a single project", () => {
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Photon bug", description: "Belongs to photon." });
  runNew("bug", { "no-dup-check": true, project: "web", title: "Web bug", description: "Belongs to web." });
  const board = renderBoard({ project: "photon" });
  expect(board).toContain("Photon bug");
  expect(board).not.toContain("Web bug");
});

test("boardColumns returns every status, including empty ones, for JSON consumers", () => {
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Only bug", description: "The only task." });
  const columns = boardColumns();
  expect(columns.map((c) => c.status)).toEqual([...STATUSES]);
  const backlog = columns.find((c) => c.status === "backlog")!;
  expect(backlog.tasks).toHaveLength(1);
  const done = columns.find((c) => c.status === "done")!;
  expect(done.tasks).toHaveLength(0);
});

test("boardColumns respects --project filtering", () => {
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Photon bug", description: "Belongs to photon." });
  runNew("bug", { "no-dup-check": true, project: "web", title: "Web bug", description: "Belongs to web." });
  const columns = boardColumns({ project: "web" });
  const backlog = columns.find((c) => c.status === "backlog")!;
  expect(backlog.tasks.map((t) => t.title)).toEqual(["Web bug"]);
});

// --- papercut nudge -----------------------------------------------------------

function addOpenPapercuts(count: number, project = "photon") {
  for (let i = 0; i < count; i++) {
    createPapercut({ source: "human", category: "workflow", message: `distinct friction ${i}`, project });
  }
}

test("papercutNudgeLine is null when open papercuts are at or below the threshold", () => {
  addOpenPapercuts(PAPERCUT_NUDGE_THRESHOLD);
  expect(papercutNudgeLine()).toBeNull();
});

test("papercutNudgeLine surfaces a count once open papercuts exceed the threshold", () => {
  addOpenPapercuts(PAPERCUT_NUDGE_THRESHOLD + 1);
  const line = papercutNudgeLine();
  expect(line).toContain(String(PAPERCUT_NUDGE_THRESHOLD + 1));
  expect(line).toContain("aiqa papercut digest");
});

test("papercutNudgeLine respects --project filtering", () => {
  addOpenPapercuts(PAPERCUT_NUDGE_THRESHOLD + 1, "photon");
  addOpenPapercuts(1, "web");
  expect(papercutNudgeLine({ project: "web" })).toBeNull();
  expect(papercutNudgeLine({ project: "photon" })).not.toBeNull();
});

test("renderBoard appends the papercut nudge line once past threshold, and omits it otherwise", () => {
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Some bug", description: "Just a bug." });
  expect(renderBoard()).not.toContain("open papercuts");
  addOpenPapercuts(PAPERCUT_NUDGE_THRESHOLD + 1);
  expect(renderBoard()).toContain(`${PAPERCUT_NUDGE_THRESHOLD + 1} open papercuts`);
});

test("renderBoard with no tasks still surfaces the papercut nudge when above threshold", () => {
  addOpenPapercuts(PAPERCUT_NUDGE_THRESHOLD + 1);
  const board = renderBoard();
  expect(board).toContain("No tasks yet");
  expect(board).toContain(`${PAPERCUT_NUDGE_THRESHOLD + 1} open papercuts`);
});

// --- AIQA-0132: board (text + JSON) hides closed tasks by default, --all restores them ---------

function markDoneViaPipeline(id: string): void {
  const { data, body } = loadTask(id);
  updateTask(id, data, body.replace("- [ ]", "- [x]"), "comment", {});
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runDone(id);
}

test("board text hides DONE and ARCHIVED sections by default (AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "Board default-hide repro." });
  const archivedTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Archived bug", description: "Board default-hide repro." });
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Open bug", description: "Board default-hide repro." });
  markDoneViaPipeline(doneTask);
  runMove(archivedTask, "archived");

  const board = renderBoard();
  expect(board).not.toContain(doneTask);
  expect(board).not.toContain(archivedTask);
  expect(board).not.toContain("DONE");
  expect(board).not.toContain("ARCHIVED");
  expect(board).toContain("Open bug");
});

test("board --all restores DONE and ARCHIVED sections in text and JSON (AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "Board --all repro." });
  const archivedTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Archived bug", description: "Board --all repro." });
  markDoneViaPipeline(doneTask);
  runMove(archivedTask, "archived");

  const board = renderBoard({ all: true });
  expect(board).toContain(doneTask);
  expect(board).toContain("DONE");
  expect(board).toContain(archivedTask);
  expect(board).toContain("ARCHIVED");

  const columns = boardColumns({ all: true });
  const doneCol = columns.find((c) => c.status === "done")!;
  const archivedCol = columns.find((c) => c.status === "archived")!;
  expect(doneCol.tasks.map((t) => t.id)).toContain(doneTask);
  expect(archivedCol.tasks.map((t) => t.id)).toContain(archivedTask);
});

test("boardColumns JSON omits closed tasks by default but keeps the columns (AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "Board JSON default-hide repro." });
  markDoneViaPipeline(doneTask);

  const columns = boardColumns();
  expect(columns.find((c) => c.status === "done")!.tasks.map((t) => t.id)).not.toContain(doneTask);
  expect(columns.some((c) => c.status === "done")).toBe(true);
});

test("board distinguishes 'only closed work' from 'no tasks yet' (Muse P2, AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "Board empty-state repro." });
  const archivedTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Archived bug", description: "Board empty-state repro." });
  markDoneViaPipeline(doneTask);
  runMove(archivedTask, "archived");

  const board = renderBoard();
  expect(board).toContain("No open tasks");
  expect(board).toContain("2 done/archived hidden");
  expect(board).toContain("--all");
  expect(board).not.toContain("No tasks yet");

  // With --all the closed board is visible, so the plain "nothing here" state does not apply.
  expect(renderBoard({ all: true })).not.toContain("No open tasks");
});
