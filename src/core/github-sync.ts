// Two-way GitHub Issues sync (`aiqa github sync`). Reconciles state instead of consuming the outbox:
// each run reads GitHub (delta since the cursor) and the local tasks, decides per field with a
// 3-way base (table github_sync, migration 012), then applies the actions. `gh` is injected.
// Personal/finance zones and kinds are never read into a gh call. See README "GitHub sync".
import { localHumanContext, type RequestContext } from "./context";
import { getDb } from "./db";
import { appendUnderHeading } from "./frontmatter";
import { GhError, scrubHomePaths, type GhClient } from "./gh";
import { withMutationLock } from "./lock";
import type { ProjectProfile } from "./project";
import { redactString } from "./redact";
import { extractSection, parseBulletLines, replaceSection } from "./sections";
import { createTask, setProjectGithubCursor, updateTask } from "./store";
import { buildTaskBody, DEFAULT_PRIORITY, isValidRisk, nowIso, titleOf, type TaskData, type TaskType } from "./task";
import { applyMove } from "../commands/move";
import { isValidStatus } from "./status";
import { deleteGithubBase, loadBase, loadLocals, loadOwners, ownedElsewhere, saveBase, taskNow, type Base, type Local, type RemoteState } from "./github-store";
export { deleteGithubBase };
import { clipTitle, commentId, fence, footer, footerId, fromIssueContext, fromIssueText, h, hasPulled, issueRef, MARKER, norm, oneLine, ownMarker, parseIssueRef, stripFooter, toIssueText } from "./github-text";

export const BLOCKED_ZONES = ["personal", "finance"];
const BLOCKED_KINDS = ["personal", "finance"]; // defense in depth: the kinds are blocked too
const CREATE_CAP = 50;
const HOUR_MS = 3_600_000;
export { fromIssueContext, fromIssueText, toIssueText } from "./github-text";

// ---- types ----------------------------------------------------------------------------------
export type RemoteIssue = {
  number: number; title: string; body: string; state: string; state_reason: string | null; labels: string[];
  user: string; created_at: string; updated_at: string; repository_url: string; pr: boolean; author_association: string;
};
export type RemoteComment = { id: number; issue_url: string; body: string; user: string; created_at: string; author_association: string };
// Only people with a role in the repository may feed text into the task store.
const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
type Action = { describe: string | null; taskId: string | null; label: string; run: () => void };
export type SyncReport = {
  header: string; dryRun: boolean; planned: string[];
  push: { created: number; updated: number; labels: number; closed: number; comments: number };
  pull: { created: number; moved: number; updated: number; comments: number };
  skipped: string[]; conflicts: string[]; deferred: number; errors: string[];
  aborted: boolean; remaining: number; localWrites: number;
  heldBy: number[]; // issues whose failed pull keeps the cursor where it is
};
const stateOf = (i: RemoteIssue): RemoteState => (i.state === "open" ? "open" : i.state_reason === "not_planned" ? "not_planned" : "completed");
const wantedState = (status: string): RemoteState => (status === "done" ? "completed" : status === "archived" ? "not_planned" : "open");
const isBlocked = (l: { zone: string; type: string }) => BLOCKED_ZONES.includes(l.zone) || BLOCKED_KINDS.includes(l.type);

// ---- gh reads -------------------------------------------------------------------------------
const PROJECTION = "{number,title,body,state,state_reason,labels:[.labels[].name],user:.user.login,created_at,updated_at,repository_url,author_association,pr:(.pull_request!=null)}";
const fetchIssues = (gh: GhClient, repo: string, since: string) =>
  gh.lines<RemoteIssue>(["api", `repos/${repo}/issues?state=all&since=${since}&per_page=100`, "--paginate", "--jq", `.[] | ${PROJECTION} | @json`]);
const fetchComments = (gh: GhClient, repo: string, since: string) =>
  gh.lines<RemoteComment>(["api", `repos/${repo}/issues/comments?since=${since}&per_page=100&sort=created&direction=asc`, "--paginate", "--jq", COMMENT_JQ]);
const fetchSingle = (gh: GhClient, repo: string, n: number) => gh.lines<RemoteIssue>(["api", `repos/${repo}/issues/${n}`, "--jq", `${PROJECTION} | @json`])[0];
const COMMENT_JQ = ".[] | {id,issue_url,body,user:.user.login,created_at,author_association} | @json";
const fetchIssueComments = (gh: GhClient, repo: string, n: number) =>
  gh.lines<RemoteComment>(["api", `repos/${repo}/issues/${n}/comments?per_page=100`, "--paginate", "--jq", COMMENT_JQ]);
const commentIssue = (c: RemoteComment) => Number(c.issue_url.split("/").pop());

const localTitle = (body: string) => oneLine(titleOf(body));
const localContext = (body: string) => norm((extractSection(body, "## Context") ?? []).slice(1).join("\n"));
const commentBullets = (body: string) => parseBulletLines((extractSection(body, "## Comments") ?? []).slice(1));
const ms = (iso: string) => Date.parse(iso); // timestamps are compared as instants, never as strings
// Local comments with their durable ids (ordinal among identical timestamp+text).
const withIds = (body: string) => {
  const seen = new Map<string, number>();
  return commentBullets(body).map((c) => {
    const key = `${c.ts}\n${c.text}`;
    const ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    return { ...c, id: commentId(c, ordinal) };
  });
};
// Comments are tracked by identity, not by time. `comments_through` (migration 012's column name) holds the
// comma-separated ids of the local comments already pushed; no row with the older timestamp meaning ever
// existed, so there is nothing to convert. Only comments newer than the opt-in instant count.
const pushedIds = (b: Partial<Base>) => new Set((b.comments_through ?? "").split(",").filter(Boolean));
const unpushed = (body: string, since: string, ids: Set<string>) =>
  withIds(body).filter((c) => ms(c.ts) > ms(since) && !c.text.startsWith("[gh @") && !ids.has(c.id));

// What a write may rely on. Hashes are of the plan-time local text; any mismatch cancels the write.
type Expect = { ref: string; title?: string; body?: string; status?: string; comment?: string };

// ---- the run --------------------------------------------------------------------------------
export type SyncOptions = { dryRun?: boolean; now?: () => string; ctx?: RequestContext };

export function runGithubSync(profile: ProjectProfile, gh: GhClient, opts: SyncOptions = {}): SyncReport {
  const repo = profile.githubRepo as string;
  const since = profile.githubSince as string;
  const now = opts.now ?? nowIso;
  const ctx = opts.ctx ?? localHumanContext();
  const rep: SyncReport = {
    header: `${profile.project} <-> ${repo}`, dryRun: !!opts.dryRun, planned: [],
    push: { created: 0, updated: 0, labels: 0, closed: 0, comments: 0 }, pull: { created: 0, moved: 0, updated: 0, comments: 0 },
    skipped: [], conflicts: [], deferred: 0, errors: [], aborted: false, remaining: 0, localWrites: 0, heldBy: [],
  };
  if (!authOk(gh)) throw new Error("gh is not authenticated. Run `gh auth login`.");
  // Resolve who we are and where the repo lives now, before anything is written.
  const canonical = gh.run(["api", `repos/${repo}`, "--jq", ".full_name"]).trim();
  if (canonical.toLowerCase() !== repo.toLowerCase()) {
    throw new Error(`GitHub now reports ${repo} as ${canonical} (renamed or transferred). Run \`aiqa project set ${profile.project} --github ${canonical}\`, then sync again.`);
  }
  const login = gh.run(["api", "user", "--jq", ".login"]).trim();
  const runStart = now();
  const window = new Date(Date.parse(profile.githubCursor ?? since) - HOUR_MS).toISOString();

  const delta = new Map<number, RemoteIssue>();
  for (const i of fetchIssues(gh, repo, window)) delta.set(i.number, i);
  const comments = fetchComments(gh, repo, window);
  // Only comments aiqa itself posted (by the authenticated account) are markers; a colleague's are ordinary comments.
  const trusted = (x: { user: string; author_association: string }) => x.user === login || TRUSTED_ASSOCIATIONS.includes(x.author_association);
  const isOwnMarker = (c: RemoteComment) => c.user === login && ownMarker(c.body) !== null;

  const all = loadLocals(profile.project);
  const blocked = all.filter(isBlocked);
  const locals = all.filter((l) => !isBlocked(l));
  const sameRepo = (r: string) => r.toLowerCase() === repo.toLowerCase();
  const actions: Action[] = [];
  const err = (msg: string) => rep.errors.push(scrubHomePaths(redactString(msg)));
  const owned = loadOwners();
  const ownersOf = (n: number) => owned.get(issueRef(repo, n).toLowerCase()) ?? [];
  // Who owns which issue number in this project. Two tasks on one number (in any project) are all skipped.
  const owners = new Map<number, Local[]>();
  const mapped: Array<{ t: Local; n: number }> = [];
  for (const t of locals) {
    if (!t.github_issue) continue;
    const ref = parseIssueRef(t.github_issue);
    if (!ref || !sameRepo(ref.repo)) {
      err(`${t.id}: github_issue "${t.github_issue}" is not an issue of ${repo}; nothing written`);
      continue;
    }
    owners.set(ref.number, [...(owners.get(ref.number) ?? []), t]);
  }
  const blockedRefs = new Map<number, Local>();
  const why = (b: Local) => `${BLOCKED_ZONES.includes(b.zone) ? "zone" : "kind"} ${BLOCKED_ZONES.includes(b.zone) ? b.zone : b.type}`;
  for (const b of blocked) {
    const ref = parseIssueRef(b.github_issue);
    if (!ref || !sameRepo(ref.repo)) continue;
    blockedRefs.set(ref.number, b);
    rep.skipped.push(`${b.id} (${why(b)})`);
  }
  // An issue claimed by more than one task anywhere (any project, any zone) gets no writes from any run.
  const dupes = new Set<number>();
  for (const [refLower, ids] of owned) {
    const m = /^(.+)#(\d+)$/.exec(refLower);
    if (ids.length < 2 || !m || !sameRepo(m[1])) continue;
    dupes.add(Number(m[2]));
    err(`${ids.join(", ")} all point at #${m[2]}; fix the duplicate link (aiqa github unlink <id>)`);
  }
  for (const [n, ts] of owners) if (!dupes.has(n)) mapped.push({ t: ts[0], n });

  // Footer index: open issues that name a task. Used only to adopt after a crash.
  const claims = new Map<string, RemoteIssue[]>();
  for (const i of delta.values()) {
    const id = !i.pr && i.state === "open" && i.user === login ? footerId(i.body) : undefined; // only our own issues can claim a task
    if (id) claims.set(id, [...(claims.get(id) ?? []), i]);
  }

  // Singles: mapped tasks with local changes that are missing from the delta.
  const singles = new Map<number, RemoteIssue>();
  for (const { t, n } of mapped) {
    if (delta.has(n)) continue;
    const base = loadBase(t.id);
    if (base && base.issue === t.github_issue && h(localTitle(t.body)) === base.title_l && h(localContext(t.body)) === base.body_l &&
        t.status === base.status_l && unpushed(t.body, since, pushedIds(base)).length === 0) continue;
    try {
      singles.set(n, fetchSingle(gh, repo, n));
    } catch (e) {
      if (e instanceof GhError && e.rateLimited) throw e;
      err(e instanceof GhError && (e.status === 404 || e.status === 410)
        ? `${t.id} -> #${n} not found on GitHub (deleted or transferred). Run \`aiqa github unlink ${t.id}\` to create a fresh issue.`
        : `${t.id} -> #${n}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const issueOf = (n: number) => delta.get(n) ?? singles.get(n);
  const labelsEnsured = new Set<string>();
  const add = (taskId: string | null, describe: string | null, run: () => void, label = taskId ?? "pull") => actions.push({ taskId, describe, label, run });
  const comments_ = (n: number) => `${n} comment${n === 1 ? "" : "s"}`;

  // Comments are the only since-based fetch, and imports/remote-only pulls/labels exist only in the delta:
  // a failure there must not move the cursor past them. The report names the issue.
  let holdCursor = false;
  const held = (fn: () => void, issueNumber?: number) => () => {
    try {
      fn();
    } catch (e) {
      holdCursor = true;
      if (issueNumber !== undefined && !rep.heldBy.includes(issueNumber)) rep.heldBy.push(issueNumber);
      throw e;
    }
  };

  // The checks every write relies on, read in one go: the project's sync settings are unchanged and, for a
  // task, it is still in this project, not blocked, still linked as planned, and still has the planned
  // text/status. Called inside the mutation lock right before each write.
  const recheckProfile = () => {
    const db = getDb();
    try {
      const prof = db.query("SELECT github_repo,github_since FROM project_profiles WHERE project=?").get(profile.project) as
        { github_repo: string | null; github_since: string | null } | null;
      if (prof?.github_repo?.toLowerCase() !== repo.toLowerCase() || prof.github_since !== since) throw new Error("GitHub sync settings changed during sync");
    } finally {
      db.close();
    }
  };
  const recheck = (id: string, ex: Expect) => {
    recheckProfile();
    const db = getDb();
    let row: { project: string; zone: string; type: string; status: string; github_issue: string; body: string } | null;
    try {
      row = db.query("SELECT project,zone,type,status,github_issue,body FROM tasks WHERE id=?").get(id) as typeof row;
    } finally {
      db.close();
    }
    if (!row || row.project !== profile.project) throw new Error("the task left the project during sync");
    if (isBlocked(row)) throw new Error("zone or kind is blocked from GitHub sync");
    if (row.github_issue !== ex.ref) throw new Error("the GitHub link changed during sync");
    if ((ex.title !== undefined && h(localTitle(row.body)) !== ex.title) || (ex.body !== undefined && h(localContext(row.body)) !== ex.body)) {
      throw new Error("changed during sync; not overwritten");
    }
    if (ex.status !== undefined && row.status !== ex.status) throw new Error("status changed during sync; nothing written");
    if (ex.comment !== undefined && !withIds(row.body).some((c) => c.id === ex.comment)) throw new Error("the comment changed during sync");
  };
  // ONE outbound write (or local write) as a critical section: gh calls are synchronous, so nobody can change
  // the task between this check and the write. Pacing is paid after the lock is released.
  const guarded = <T>(id: string, ex: Expect, fn: () => T): T => {
    const out = withMutationLock(() => {
      recheck(id, ex);
      return fn();
    });
    gh.settle();
    return out;
  };
  const send = (args: string[], stdin?: string) => gh.run(args, stdin, true);
  const ensureLabel = (name: string) => {
    if (labelsEnsured.has(name)) return;
    gh.run(["label", "create", name, "--repo", repo, "--force", "--color", "0e8a16", "--description", "aiqa status"]);
    labelsEnsured.add(name);
  };
  // Only `aiqa:<status>` labels belong to aiqa. Any other label, aiqa:-prefixed or not, is left alone.
  const ours = (l: string) => l.startsWith("aiqa:") && isValidStatus(l.slice(5));
  const labelsOff = (cur: string[], status: string) => cur.filter(ours).join() !== `aiqa:${status}`;
  const reconcileLabels = (id: string, n: number, current: string[], status: string) => {
    const ref = issueRef(repo, n);
    const want = `aiqa:${status}`;
    const stale = current.filter((l) => ours(l) && l !== want);
    recheck(id, { ref, status });
    if (!current.includes(want)) {
      ensureLabel(want);
      guarded(id, { ref, status }, () => send(["api", `repos/${repo}/issues/${n}/labels`, "-X", "POST", "--input", "-"], JSON.stringify({ labels: [want] })));
      rep.push.labels++;
    }
    for (const name of stale) {
      try {
        guarded(id, { ref, status }, () => send(["api", "-X", "DELETE", `repos/${repo}/issues/${n}/labels/${encodeURIComponent(name)}`]));
        rep.push.labels++;
      } catch (e) {
        if (!(e instanceof GhError && e.status === 404)) throw e;
      }
    }
  };

  // Comments pushed locally carry a marker naming the task, the timestamp and the identity. The marker is
  // looked up on the target issue itself (not the delta window), among aiqa's own comments, so a retry
  // after a crash finds it.
  const pushComments = (id: string, n: number, b: Partial<Base>, commit: () => void) => {
    const ref = issueRef(repo, n);
    const ids = pushedIds(b);
    let remote: RemoteComment[] | null = null;
    for (const c of unpushed(taskNow(id).body, since, ids).sort((x, y) => ms(x.ts) - ms(y.ts))) {
      const marker = `${MARKER}comment ${id}@${c.ts}:${c.id} -->`;
      remote ??= fetchIssueComments(gh, repo, n);
      if (!remote.some((r) => r.user === login && ownMarker(r.body) === marker)) {
        guarded(id, { ref, comment: c.id }, () => send(["api", `repos/${repo}/issues/${n}/comments`, "-X", "POST", "--input", "-"], JSON.stringify({ body: `${toIssueText(c.text)}\n\n${marker}` })));
        rep.push.comments++;
      }
      ids.add(c.id);
      b.comments_through = [...ids].join(",");
      commit();
    }
  };
  const pullCommentsFor = (id: string, n: number) => held(() => {
    const ref = issueRef(repo, n);
    const todo = (body: string) => comments.filter((c) => commentIssue(c) === n && !isOwnMarker(c) && trusted(c) && !hasPulled(body, c.id))
      .sort((a, b) => ms(b.created_at) - ms(a.created_at));
    if (!todo(taskNow(id).body).length) return;
    guarded(id, { ref }, () => {
      const cur = taskNow(id);
      const keep = todo(cur.body);
      if (!keep.length) return;
      const lines = keep.map((c) => `- ${c.created_at}: [gh @${oneLine(c.user)} #${c.id}] ${fromIssueText(c.body)}`);
      updateTask(id, cur.data, appendUnderHeading(cur.body, "## Comments", lines), "github.comment", { issue: ref, count: keep.length });
      rep.pull.comments += keep.length;
      rep.localWrites++;
    });
  }, n);

  // ---- push + pull for a task that has an issue -------------------------------------------
  function planMapped(t: Local, n: number, issue: RemoteIssue, base: Base | null, link?: () => void) {
    const ref = issueRef(repo, n);
    if (issue.pr) {
      err(`${t.id} -> #${n} is a pull request, not an issue; nothing written`);
      return;
    }
    if (!issue.repository_url.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`)) {
      err(`${t.id} -> #${n} belongs to another repository (transferred); nothing written`);
      return;
    }
    const fresh = !base || base.issue !== ref;
    const b: Partial<Base> = fresh ? { task_id: t.id, issue: ref, comments_through: "" } : { ...base };
    const commit = () => {
      recheck(t.id, { ref });
      if (b.title_l !== undefined && b.title_r !== undefined && b.body_l !== undefined && b.body_r !== undefined && b.status_l !== undefined && b.state_r !== undefined) saveBase(b as Base);
    };
    if (link) add(t.id, `would link ${t.id} to ${ref} (found by its footer)`, () => { link(); rep.localWrites++; });
    const lt = localTitle(t.body), lb = localContext(t.body);
    const rt = oneLine(issue.title), hasFooter = footerId(issue.body) !== undefined;
    const rb = stripFooter(issue.body);
    const rs = stateOf(issue);
    const patch: Record<string, string> = {};
    const patchWhy: string[] = [];
    const copies: Array<{ name: "title" | "body"; remote: string }> = [];
    let pushedTitle = "", pushedBody = "";

    // 3-way decision for one text field.
    const field = (name: "title" | "body", local: string, remote: string, pull: () => void) => {
      const lc = fresh || h(local) !== b[`${name}_l`];
      // No base (DB rebuilt, second machine, link set by hand): remote text that differs from ours counts as changed.
      const rc = fresh || h(remote) !== b[`${name}_r`];
      const sent = name === "title" ? clipTitle(toIssueText(local)) : toIssueText(local);
      // Equal also when our text is exactly what an import of the remote text stores (redaction included):
      // an import whose base was lost must not look like a local edit.
      const imported = norm(redactString(name === "body" ? fromIssueContext(remote) : remote));
      const equal = norm(sent) === remote || local === imported;
      const refresh = () => { b[`${name}_l`] = h(local); b[`${name}_r`] = h(remote); commit(); };
      if (!lc && !rc) return;
      if (equal) return add(t.id, null, refresh);
      if (!lc && rc) return add(t.id, `would pull ${name} of ${t.id} from #${n}`, pull);
      if (lc && rc) copies.push({ name, remote }); // posted before the PATCH
      patch[name] = name === "body" && hasFooter ? `${sent}${footer(t.id)}` : sent;
      if (name === "title") pushedTitle = sent; else pushedBody = sent;
      patchWhy.push(name);
    };
    const pullField = (name: "title" | "body") => held(() => {
      guarded(t.id, { ref, [name]: h(name === "title" ? lt : lb) }, () => {
        const cur = taskNow(t.id);
        const next = name === "title"
          ? (/^#\s+.+$/m.test(cur.body) ? cur.body.replace(/^#\s+.+$/m, () => `# ${rt}`) : `# ${rt}\n${cur.body}`)
          : replaceSection(cur.body, "## Context", fromIssueContext(rb).split("\n"));
        updateTask(t.id, cur.data, next, "github.pull", { issue: ref, field: name });
        rep.localWrites++;
        // The base records what was written (as stored: updateTask redacts), in this same section.
        const stored = redactString(next);
        b[`${name}_l`] = h(name === "title" ? localTitle(stored) : localContext(stored));
        b[`${name}_r`] = h(name === "title" ? rt : rb);
        rep.pull.updated++;
        commit();
      });
    }, n);
    field("title", lt, rt, pullField("title"));
    field("body", lb, rb, pullField("body"));

    // state: aiqa status <-> open/closed
    const want = wantedState(t.status);
    const sl = fresh || t.status !== b.status_l, sr = !fresh && rs !== b.state_r;
    const stateRefresh = (status: string) => { b.status_l = status; b.state_r = rs; commit(); };
    if (sl || sr) {
      // Remote-only change always goes through the pull rules (a reopened RFR task must reach backlog).
      if (!sl && sr) {
        const target = rs === "completed" ? (["done", "ready_for_final_review"].includes(t.status) ? null : "ready_for_final_review")
          : rs === "not_planned" ? (t.status === "archived" ? null : "archived")
          : (["done", "archived", "ready_for_final_review"].includes(t.status) ? "backlog" : null);
        if (!target) add(t.id, null, () => stateRefresh(t.status));
        else add(t.id, `would move ${t.id} to ${target} (#${n} is ${rs})`, held(() => {
          // The status check and the move share one critical section (applyMove: the lock is already held).
          guarded(t.id, { ref, status: t.status }, () => {
            applyMove(t.id, target, {}, ctx);
            rep.pull.moved++;
            rep.localWrites++;
            stateRefresh(target); // the status that was set, recorded in the same section
          });
        }, n));
      } else if (want === rs) {
        add(t.id, null, () => stateRefresh(t.status));
      } else {
        if (sl && sr) rep.conflicts.push(`${t.id} state: kept aiqa status ${t.status}; #${n} was ${rs}`);
        patch.state = want === "open" ? "open" : "closed";
        patch.state_reason = want === "open" ? "reopened" : want;
        patchWhy.push(want === "open" ? "reopen" : "close");
      }
    }
    if (patchWhy.length) {
      add(t.id, `would update #${n} (${patchWhy.join(", ")}${copies.length ? "; old GitHub text saved as a comment" : ""})`, () => {
        // The overwritten GitHub text is saved first (its own write): if this comment fails, the PATCH never runs.
        // The copy goes through the same sanitizer as any outgoing text, so redacted parts of the old GitHub text
        // live on only in GitHub's own history, by design. Its marker (task, issue, field, text hash) makes a
        // retry skip it.
        let existing: RemoteComment[] | null = null;
        for (const { name, remote } of copies) {
          const marker = `${MARKER}conflict ${t.id} ${ref} ${name} ${h(remote).slice(0, 12)} -->`;
          existing ??= fetchIssueComments(gh, repo, n);
          if (!existing.some((c) => c.user === login && ownMarker(c.body) === marker)) {
            const safe = toIssueText(remote), f = fence(safe);
            guarded(t.id, { ref }, () => send(["api", `repos/${repo}/issues/${n}/comments`, "-X", "POST", "--input", "-"], JSON.stringify({
              body: `aiqa kept its own ${name} for this issue. The GitHub ${name} before the overwrite:\n\n${f}\n${safe}\n${f}\n\n${marker}`,
            })));
          }
          rep.conflicts.push(`${t.id} ${name}: kept aiqa text; GitHub text saved as a comment on #${n}`);
        }
        // A conflict overwrites GitHub text. Re-read the issue (outside the lock: no GitHub read ever waits inside
        // it) and compare every field this PATCH overwrites with what was planned; a change keeps it for next run.
        const fresh = copies.length ? fetchSingle(gh, repo, n) : null;
        guarded(t.id, { ref, title: patch.title !== undefined ? h(lt) : undefined, body: patch.body !== undefined ? h(lb) : undefined, status: patch.state !== undefined ? t.status : undefined }, () => {
          if (fresh) {
            const moved = [patch.title !== undefined && oneLine(fresh.title) !== rt ? "title" : "", patch.body !== undefined && stripFooter(fresh.body) !== rb ? "body" : "",
              patch.state !== undefined && stateOf(fresh) !== rs ? "state" : ""].filter(Boolean);
            if (moved.length) throw new Error(`${moved.join(" and ")} changed on GitHub during sync; not overwritten`);
          }
          send(["api", `repos/${repo}/issues/${n}`, "-X", "PATCH", "--input", "-"], JSON.stringify(patch));
          rep.push.updated += patch.title !== undefined || patch.body !== undefined || patch.state === "open" ? 1 : 0;
          if (patch.state && patch.state !== "open") rep.push.closed++;
          if (patch.title !== undefined) { b.title_l = h(lt); b.title_r = h(pushedTitle); }
          if (patch.body !== undefined) { b.body_l = h(lb); b.body_r = h(pushedBody); }
          if (patch.state !== undefined) { b.status_l = t.status; b.state_r = want; }
          commit();
        });
      });
    }
    if (labelsOff(issue.labels, t.status) || patch.state || sr)
      add(t.id, `would reconcile aiqa:* labels on #${n}`, held(() => reconcileLabels(t.id, n, issue.labels, taskNow(t.id).data.status), n));
    const pending = unpushed(t.body, since, pushedIds(b));
    if (pending.length) add(t.id, `would post ${comments_(pending.length)} to #${n}`, () => pushComments(t.id, n, b, commit));
    if (comments.some((c) => commentIssue(c) === n && !isOwnMarker(c) && trusted(c))) add(t.id, null, pullCommentsFor(t.id, n));
  }

  // ---- unmapped open local tasks: adopt or create ------------------------------------------
  let creates = 0;
  // Runs inside the critical section of the caller (guarded with an empty link).
  const claimLink = (id: string, ref: string) => {
    const other = ownedElsewhere(ref, id);
    if (other) throw new Error(`${ref} is already linked to ${other.id}`);
    const cur = taskNow(id);
    updateTask(id, { ...cur.data, github_issue: ref }, cur.body, "github.link", { issue: ref });
  };
  for (const t of locals) {
    if (t.github_issue || ["done", "archived"].includes(t.status)) continue;
    const claim = claims.get(t.id) ?? [];
    if (claim.length > 1) {
      err(`${t.id}: issues ${claim.map((i) => `#${i.number}`).join(", ")} all claim it by footer; unlink or close the extras`);
      continue;
    }
    if (claim.length === 1) {
      const i = claim[0];
      if (ownersOf(i.number).length) {
        err(`${t.id}: #${i.number} is already linked to ${ownersOf(i.number).join(", ")}; not adopted`);
        continue;
      }
      planMapped(t, i.number, i, null, () => guarded(t.id, { ref: "" }, () => claimLink(t.id, issueRef(repo, i.number))));
      continue;
    }
    if (creates >= CREATE_CAP) {
      rep.deferred++;
      continue;
    }
    creates++;
    const pendingComments = unpushed(t.body, since, new Set()).length;
    add(t.id, `would create an issue for ${t.id}${pendingComments ? ` and post ${comments_(pendingComments)}` : ""}`, () => {
      const lt = localTitle(t.body), lb = localContext(t.body);
      const title = clipTitle(toIssueText(lt)), text = toIssueText(lb);
      const want = `aiqa:${t.status}`;
      recheck(t.id, { ref: "", status: t.status });
      ensureLabel(want);
      let created: { n: number; ref: string } | undefined;
      let b!: Base;
      guarded(t.id, { ref: "", title: h(lt), body: h(lb), status: t.status }, () => {
        // The response names the repository it was created in: never record a mapping to another one.
        const out = send(["api", `repos/${repo}/issues`, "-X", "POST", "--input", "-", "--jq", '"\\(.number)\\t\\(.repository_url)"'],
          JSON.stringify({ title, body: `${text}${footer(t.id)}`, labels: [want] }));
        const [num, url] = out.trim().split("\t");
        const n = Number(num);
        if (!Number.isInteger(n) || n < 1) throw new Error("GitHub did not return an issue number");
        if (!url?.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`)) throw new Error(`GitHub created #${n} in another repository (${url}); not linked`);
        rep.push.created++;
        claimLink(t.id, issueRef(repo, n));
        rep.localWrites++;
        created = { n, ref: issueRef(repo, n) };
        b = { task_id: t.id, issue: created.ref, title_l: h(lt), title_r: h(title), body_l: h(lb), body_r: h(text), status_l: t.status, state_r: "open", comments_through: "", synced_at: "" };
        saveBase(b);
      });
      if (created) pushComments(t.id, created.n, b, () => saveBase(b));
    });
  }

  // ---- mapped tasks ------------------------------------------------------------------------
  for (const { t, n } of mapped) {
    const issue = issueOf(n); // none: unchanged on both sides, or already reported as an error
    if (issue) planMapped(t, n, issue, loadBase(t.id));
  }

  // ---- unmapped remote issues --------------------------------------------------------------
  // GitHub timestamps have second precision: the second containing the opt-in instant is ambiguous, so only
  // issues created strictly after that second are imported.
  const cutoff = Math.floor(ms(since) / 1000) * 1000;
  const untrusted = new Set<number>();
  for (const c of comments) if (!trusted(c) && owners.has(commentIssue(c))) untrusted.add(commentIssue(c));
  for (const i of [...delta.values()].sort((a, b) => a.number - b.number)) {
    if (i.pr || owners.has(i.number) || ownersOf(i.number).length) continue; // mapped by some task, in any project or zone
    if (blockedRefs.has(i.number)) continue; // already reported as skipped
    const named = i.user === login ? footerId(i.body) : undefined;
    if (named) {
      const local = locals.find((l) => l.id === named);
      const bt = blocked.find((b) => b.id === named);
      if (bt) rep.skipped.push(`${bt.id} (${why(bt)}; named by the footer of #${i.number})`);
      else if (!local) rep.skipped.push(`orphan #${i.number} (footer names a task that is not in ${profile.project})`);
      continue; // adopted above, or never adopted
    }
    if (i.state !== "open" || ms(i.created_at) <= cutoff) continue;
    if (!trusted(i)) {
      untrusted.add(i.number);
      continue;
    }
    if (!i.repository_url.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`)) {
      err(`#${i.number} belongs to another repository (transferred); not imported`);
      continue;
    }
    const labels = i.labels;
    const kind: TaskType = labels.some((l) => ["bug", "type: fix"].includes(l)) ? "bug" : labels.some((l) => ["enhancement", "type: feature"].includes(l)) ? "feature" : "research";
    const risk = isValidRisk(profile.defaultRisk) ? profile.defaultRisk : "medium";
    const ref = issueRef(repo, i.number);
    add(null, `would create a ${kind} task from #${i.number} "${oneLine(i.title)}"`, held(() => {
      const ts = now();
      const fields: Omit<TaskData, "id"> = {
        type: kind, project: profile.project, status: "backlog", risk, priority: DEFAULT_PRIORITY, repo: "", branch: "",
        commit: "", pr: "", linear_id: "", github_issue: ref, regression_required: "false",
        created_at: ts, updated_at: ts, parent_id: null, role: "task",
      };
      const title = oneLine(i.title) || "(untitled)";
      const body = appendUnderHeading(
        buildTaskBody({ ...fields, id: "" } as TaskData, title, fromIssueContext(i.body ?? "")),
        "## History", `- ${ts}: github: opened by @${oneLine(i.user)} (${ref})`
      );
      // The task and its base are written in one lock section, from the exact values written (createTask
      // redacts the body). A crash between the two commits is still recovered by the field rule "our text is
      // exactly what an import of the remote text stores": no PATCH, only a base refresh.
      const id = withMutationLock(() => {
        recheckProfile();
        const other = ownedElsewhere(ref, "");
        if (other) throw new Error(`${ref} is already linked to ${other.id}`);
        const newId = createTask(fields, body, { source: "github", issue: ref }, ctx);
        const stored = redactString(body);
        saveBase({ task_id: newId, issue: ref, title_l: h(localTitle(stored)), title_r: h(oneLine(i.title)),
          body_l: h(localContext(stored)), body_r: h(norm(i.body ?? "")), status_l: "backlog", state_r: "open", comments_through: "", synced_at: "" });
        return newId;
      });
      rep.pull.created++;
      rep.localWrites++;
      reconcileLabels(id, i.number, i.labels, "backlog");
      pullCommentsFor(id, i.number)();
    }, i.number), `#${i.number}`);
  }

  for (const n of [...untrusted].sort((a, b) => a - b)) rep.skipped.push(`#${n} (author not a member)`);
  if (opts.dryRun) {
    rep.planned = actions.filter((a) => a.describe).map((a) => a.describe as string);
    return rep;
  }
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    try {
      if (a.taskId) {
        const cur = taskNow(a.taskId);
        if (isBlocked({ zone: cur.zone, type: cur.data.type })) throw new Error("zone or kind is blocked from GitHub sync");
      }
      a.run();
    } catch (e) {
      if (e instanceof GhError && e.rateLimited) {
        rep.aborted = true;
        holdCursor = true;
        rep.remaining = actions.length - i;
        err(`GitHub rate limit or an unconfirmed write stopped the run with ${rep.remaining} action(s) left: ${e.message}. Run sync again later.`);
        break;
      }
      err(`${a.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!holdCursor) setProjectGithubCursor(profile.project, runStart, repo, since);
  return rep;
}

function authOk(gh: GhClient): boolean {
  try {
    gh.run(["auth", "status", "--active", "--hostname", "github.com"]);
    return true;
  } catch (e) {
    if (e instanceof GhError && e.notStarted) throw e;
    return false; // never echo stderr: it names the account
  }
}
