// Local persistence of the GitHub sync: task reads, the per-task 3-way base, and issue ownership.
import { getDb } from "./db";
import { nowIso } from "./task";
import { loadTask } from "./store";

export type RemoteState = "open" | "completed" | "not_planned";
export type Local = { id: string; type: string; status: string; zone: string; github_issue: string; body: string };
export type Base = {
  task_id: string; issue: string; title_l: string; title_r: string; body_l: string; body_r: string;
  status_l: string; state_r: RemoteState; comments_through: string; synced_at: string;
};

// ---- local reads/writes ---------------------------------------------------------------------
export function loadLocals(project: string): Local[] {
  const db = getDb();
  try {
    return db.query("SELECT id,type,status,zone,github_issue,body FROM tasks WHERE project=? ORDER BY id").all(project) as Local[];
  } finally {
    db.close();
  }
}
export function taskNow(id: string) {
  const db = getDb();
  let zone: string;
  try {
    zone = (db.query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string } | null)?.zone ?? "";
  } finally {
    db.close();
  }
  const { data, body } = loadTask(id);
  return { data, body, zone };
}
export const loadBase = (id: string): Base | null => {
  const db = getDb();
  try {
    return db.query("SELECT * FROM github_sync WHERE task_id=?").get(id) as Base | null;
  } finally {
    db.close();
  }
};
export function saveBase(b: Base): void {
  const db = getDb();
  try {
    db.query(
      `INSERT INTO github_sync (task_id,issue,title_l,title_r,body_l,body_r,status_l,state_r,comments_through,synced_at)
       VALUES ($task_id,$issue,$title_l,$title_r,$body_l,$body_r,$status_l,$state_r,$comments_through,$synced_at)
       ON CONFLICT(task_id) DO UPDATE SET issue=$issue,title_l=$title_l,title_r=$title_r,body_l=$body_l,body_r=$body_r,
         status_l=$status_l,state_r=$state_r,comments_through=$comments_through,synced_at=$synced_at`
    ).run({ ...Object.fromEntries(Object.entries(b).map(([k, v]) => [`$${k}`, v])), $synced_at: nowIso() });
  } finally {
    db.close();
  }
}
export const deleteGithubBase = (id: string) => {
  const db = getDb();
  try {
    db.query("DELETE FROM github_sync WHERE task_id=?").run(id);
  } finally {
    db.close();
  }
};

// Every task that already owns an issue ref, in any project and any zone (lower-cased ref -> task ids).
export function loadOwners(): Map<string, string[]> {
  const db = getDb();
  try {
    const out = new Map<string, string[]>();
    for (const r of db.query("SELECT id,github_issue FROM tasks WHERE github_issue<>''").all() as Array<{ id: string; github_issue: string }>) {
      out.set(r.github_issue.toLowerCase(), [...(out.get(r.github_issue.toLowerCase()) ?? []), r.id]);
    }
    return out;
  } finally {
    db.close();
  }
}
export const ownedElsewhere = (ref: string, except: string) => {
  const db = getDb();
  try {
    return db.query("SELECT id FROM tasks WHERE lower(github_issue)=lower(?) AND id<>?").get(ref, except) as { id: string } | null;
  } finally {
    db.close();
  }
};

