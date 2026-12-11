// In-memory GitHub behind the injected `gh` runner. It answers the exact arg shapes the sync uses
// (see src/core/github-sync.ts) and records every call, because at this boundary the call IS the outcome.
import fs from "node:fs";
import type { GhResult, GhRunner } from "../../src/core/gh";
import { mutationLockPath } from "../../src/core/paths";

export type FIssue = {
  number: number; title: string; body: string; state: string; state_reason: string | null; labels: string[];
  user: string; created_at: string; updated_at: string; repository_url: string; pr: boolean; author_association: string;
};
export type FComment = { id: number; issue: number; body: string; user: string; created_at: string; author_association: string };
export type Call = { args: string[]; stdin?: string };

export const isMutating = (args: string[]) =>
  (args[0] === "api" && /^(POST|PATCH|PUT|DELETE)$/.test(args[args.indexOf("-X") + 1] ?? "")) || (args[0] === "label" && args[1] === "create");

// REST-shaped payloads (user objects, label objects, pull_request, null bodies), filtered through the
// real `jq` binary with the exact --jq expression the sync passes, so a typo in a projection fails.
const restIssue = (i: FIssue) => ({
  number: i.number, title: i.title, body: i.body === "" ? null : i.body, state: i.state, state_reason: i.state_reason,
  labels: i.labels.map((name) => ({ name, id: 1 })), user: { login: i.user, id: 9 }, created_at: i.created_at,
  updated_at: i.updated_at, repository_url: i.repository_url, author_association: i.author_association, ...(i.pr ? { pull_request: { url: "x" } } : {}),
});
const restComment = (c: FComment, repo: string) => ({
  id: c.id, issue_url: `https://api.github.com/repos/${repo}/issues/${c.issue}`, body: c.body, user: { login: c.user }, created_at: c.created_at, author_association: c.author_association,
});
function jq(args: string[], payload: unknown): string {
  const expr = args[args.indexOf("--jq") + 1];
  if (expr === undefined) return JSON.stringify(payload);
  const r = Bun.spawnSync(["jq", "-r", expr], { stdin: Buffer.from(JSON.stringify(payload)) });
  if (r.exitCode !== 0) throw new Error(`jq failed for ${expr}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

export class FakeGithub {
  repo = "o/r";
  issues = new Map<number, FIssue>();
  comments: FComment[] = [];
  calls: Call[] = [];
  nextNumber = 1;
  nextCommentId = 5000;
  authStderr: string | null = null;
  rateLimitFromMutation: number | null = null; // fail every mutating call from the Nth one on
  onCall: ((c: Call) => void) | null = null;
  createThen502 = false; // the issue IS created, but GitHub answers 502
  commentPostStatus: number | null = null; // POST issue comments fails with this HTTP status
  commentPostFailAt: number | null = null; // the Nth comment POST fails once with HTTP 422
  patchStatus: number | null = null; // PATCH issue fails with this HTTP status
  createRepoUrl: string | null = null; // the repository_url GitHub reports for a created issue
  login = "aiqa-bot"; // the authenticated account (`gh api user`)
  canonicalName: string | null = null; // what `gh api repos/<repo>` reports as full_name (a rename)
  labelStatus: number | null = null; // POST issue labels fails with this HTTP status
  readsUnderLock: string[][] = []; // reads issued while the mutation lock file existed
  private mutations = 0;
  private commentPosts = 0;

  addIssue(p: Partial<FIssue> & { title: string }): FIssue {
    // Whole seconds like GitHub, and safely after an opt-in made a moment ago.
    const ts = new Date(Math.floor((Date.now() + 2000) / 1000) * 1000).toISOString().replace(".000Z", "Z");
    const i: FIssue = {
      number: this.nextNumber++, body: "", state: "open", state_reason: null, labels: [], user: "colleague",
      created_at: ts, updated_at: ts, repository_url: `https://api.github.com/repos/${this.repo}`, pr: false, author_association: "MEMBER", ...p,
    };
    this.issues.set(i.number, i);
    return i;
  }
  addComment(issue: number, body: string, created_at = new Date().toISOString(), user = "colleague", author_association = user === this.login ? "OWNER" : "MEMBER"): FComment {
    const c = { id: this.nextCommentId++, issue, body, user, created_at, author_association };
    this.comments.push(c);
    this.touch(issue);
    return c;
  }
  touch(n: number) {
    const i = this.issues.get(n);
    if (i) i.updated_at = new Date().toISOString();
  }
  mutatingCalls() {
    return this.calls.filter((c) => isMutating(c.args));
  }
  text() {
    return JSON.stringify(this.calls);
  }

  runner: GhRunner = (args, stdin) => {
    const call: Call = { args, stdin };
    this.calls.push(call);
    if (!isMutating(args) && args[0] === "api" && fs.existsSync(mutationLockPath())) this.readsUnderLock.push(args);
    this.onCall?.(call);
    const ok = (stdout = ""): GhResult => ({ code: 0, stdout, stderr: "" });
    const fail = (stderr: string): GhResult => ({ code: 1, stdout: "", stderr });
    if (args[0] === "auth") return this.authStderr ? fail(this.authStderr) : ok();
    if (isMutating(args)) {
      this.mutations++;
      if (this.rateLimitFromMutation !== null && this.mutations >= this.rateLimitFromMutation) return fail("API rate limit exceeded (HTTP 403)");
    }
    if (args[0] === "label") return ok();
    if (args[0] === "api" && args[1] === "user") return ok(jq(args, { login: this.login }));
    if (args[0] === "api" && args[1] === `repos/${this.repo}`) return ok(jq(args, { full_name: this.canonicalName ?? this.repo }));
    const url = args.find((a) => a.startsWith("repos/")) as string;
    const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
    const rest = url.replace(`repos/${this.repo}/`, "");
    const body = stdin ? JSON.parse(stdin) : {};
    const since = /since=([^&]+)/.exec(url)?.[1] ?? "";
    let m: RegExpExecArray | null;
    if (method === "GET" && rest.startsWith("issues?")) {
      return ok(jq(args, [...this.issues.values()].filter((i) => i.updated_at >= since).map(restIssue)));
    }
    if (method === "GET" && rest.startsWith("issues/comments?")) {
      return ok(jq(args, this.comments.filter((c) => c.created_at >= since).map((c) => restComment(c, this.repo))));
    }
    if (method === "GET" && (m = /^issues\/(\d+)$/.exec(rest))) {
      const i = this.issues.get(Number(m[1]));
      return i ? ok(jq(args, restIssue(i))) : fail("gh: Not Found (HTTP 404)");
    }
    if (method === "POST" && rest === "issues") {
      if (String(body.title).length > 256) return fail("gh: Validation Failed: title is too long (HTTP 422)");
      const i = this.addIssue({ title: body.title, body: body.body, labels: body.labels ?? [], user: "aiqa-bot", author_association: "OWNER" });
      if (this.createRepoUrl) i.repository_url = this.createRepoUrl;
      if (this.createThen502) return fail("gh: Bad Gateway (HTTP 502)");
      return ok(jq(args, restIssue(i)));
    }
    if ((m = /^issues\/(\d+)(?:\/(labels|comments))?(?:\/(.+))?$/.exec(rest.split("?")[0]))) {
      const i = this.issues.get(Number(m[1]));
      if (!i) return fail("gh: Not Found (HTTP 404)");
      if (method === "GET" && m[2] === "comments") {
        return ok(jq(args, this.comments.filter((c) => c.issue === i.number).map((c) => restComment(c, this.repo))));
      }
      if (method === "PATCH" && !m[2]) {
        if (this.patchStatus) return fail(`gh: Validation Failed (HTTP ${this.patchStatus})`);
        if (String(body.title ?? "").length > 256) return fail("gh: Validation Failed: title is too long (HTTP 422)");
        for (const k of ["title", "body", "state"] as const) if (body[k] !== undefined) (i as Record<string, unknown>)[k] = body[k];
        if (body.state) i.state_reason = body.state_reason === "reopened" ? null : (body.state_reason ?? null);
      } else if (method === "POST" && m[2] === "labels") {
        if (this.labelStatus) return fail(`gh: Validation Failed (HTTP ${this.labelStatus})`);
        for (const l of body.labels) if (!i.labels.includes(l)) i.labels.push(l);
      } else if (method === "DELETE" && m[2] === "labels") {
        const name = decodeURIComponent(m[3]);
        if (!i.labels.includes(name)) return fail("gh: Not Found (HTTP 404)");
        i.labels = i.labels.filter((l) => l !== name);
      } else if (method === "POST" && m[2] === "comments") {
        if (++this.commentPosts === this.commentPostFailAt) return fail("gh: Validation Failed (HTTP 422)");
        if (this.commentPostStatus) return fail(`gh: Validation Failed (HTTP ${this.commentPostStatus})`);
        this.addComment(i.number, body.body, new Date().toISOString(), this.login);
      }
      this.touch(i.number);
      return ok();
    }
    return fail(`fake gh: unhandled ${method} ${url}`);
  };
}
