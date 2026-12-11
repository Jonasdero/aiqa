#!/usr/bin/env bun

import { runAttach } from "./commands/attach";
import { renderBoard, boardColumns } from "./commands/board";
import { isCheckSection, runCheck } from "./commands/check";
import { runComment } from "./commands/comment";
import { runAddCriterion, runAddTestPlanItem } from "./commands/criteria";
import { renderContext } from "./commands/context";
import { runDependsAdd, runDependsRemove } from "./commands/depends";
import { runDone } from "./commands/done";
import { runEvidenceList } from "./commands/evidence";
import { runFail } from "./commands/fail";
import { runInit } from "./commands/init";
import {
  runLeaseAbandon,
  runLeaseAcquire,
  runLeaseForceRelease,
  runLeaseHeartbeat,
  runLeaseList,
  runLeaseRelease,
} from "./commands/lease";
import { runLink } from "./commands/link";
import { runTaskLinkAdd, runTaskLinkList, runTaskLinkRemove } from "./commands/task-link";
import { listTasks } from "./commands/list";
import { runMove } from "./commands/move";
import { MV_USAGE, runMv } from "./commands/mv";
import { blockedCandidatesForRole, nextForRole, nextWithReason } from "./commands/next";
import { runNew } from "./commands/new";
import { runSimilar } from "./commands/similar";
import { runRecent } from "./commands/recent";
import { runDupReport } from "./commands/dup-report";
import {
  runPapercutAdd,
  runPapercutList,
  runPapercutResolve,
  runPapercutIgnore,
  runPapercutPromote,
  runPapercutDigest,
  formatPapercutLine,
} from "./commands/papercut";
import { isValidPapercutCategory, isValidPapercutStatus, PAPERCUT_CATEGORIES, PAPERCUT_STATUSES } from "./core/papercut";
import { isValidTaskKind, TASK_KINDS } from "./core/task";
import { runPass } from "./commands/pass";
import {
  runPrincipalAdd,
  runPrincipalDisable,
  runPrincipalList,
  runPrincipalTokenList,
  runPrincipalTokenMint,
  runPrincipalTokenRevoke,
} from "./commands/principal";
import { isScope, ZONES, type PrincipalType, type Scope } from "./core/context";
import { runPriority } from "./commands/priority";
import { runPolicySet, runPolicyShow } from "./commands/policy";
import { POLICY_COLUMNS, POLICY_KEYS, policyFlagName, type TaskPolicy } from "./core/policy";
import { formatProjectShow, runProjectList, runProjectSet, runProjectShow } from "./commands/project";
import { formatTemplateShow, runTemplateSet, runTemplateShow } from "./commands/template";
import { runReorderApply, runReorderInteractive } from "./commands/reorder";
import { formatTaskScope, runScopeSet, runScopeShow } from "./commands/scope";
import { formatZoneSetResult, runZoneSet } from "./commands/zone";
import { runRegressionAdd, runRegressionList } from "./commands/regression";
import { runReviewSubmit, runReviewList, annotateReviewCurrency } from "./commands/review";
import { showTask, showTaskJson } from "./commands/show";
import { runDbCommand } from "./commands/db";
import { runExport } from "./commands/export";
import { runImport } from "./commands/import";
import { runSearch } from "./commands/search";
import { runStats } from "./commands/stats";
import { currentCommitHash, runVerify } from "./commands/verify";
import { deleteProject, deleteTask, loadTask, queryChildren, queryTasks, updateVerificationRunCommitHash } from "./core/store";
import { parseFlags } from "./core/flags";
import { autoCommit } from "./core/git";
import { runGitInit, runGitSnapshot, runGitLog, runGitDiff, runGitRestore } from "./commands/git";
import { runServe } from "./commands/serve";
import { runUi } from "./commands/ui";
import { formatGithubSyncReport, runGithubSyncCommand, runGithubUnlink } from "./commands/github";
import { runOutboxList, runOutboxPrune, runOutboxPublish, runOutboxRetry } from "./commands/outbox";
import { isRemoteMode, rejectLeaseTokenArgs, runRemoteCommand } from "./core/remote";
import { redactString } from "./core/redact";
import { runMcpStdio } from "./mcp";

function requireArg(value: string | undefined, usage: string): string {
  if (!value) throw new Error(`Usage: ${usage}`);
  return value;
}

function commitOrWarn(message: string) {
  try {
    autoCommit(message);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("warning: saved, but the git audit commit failed: " + redactString(detail));
  }
}

interface CommandSpec {
  usage: string;
  /** Commands whose trailing args are free-form text and should not be intercepted by --help/-h. */
  freeText?: boolean;
  handler: (args: string[]) => void | Promise<void>;
}

// Single source of truth: command name -> usage text + handler.
// COMMANDS, HELP, and dispatch are all derived from this table.
const COMMAND_TABLE: Record<string, CommandSpec> = {
  init: {
    usage: "aiqa init",
    handler: () => {
      runInit();
    },
  },
  new: {
    usage:
      `aiqa new <${TASK_KINDS.join("|")}> --project <p> --title <t> --description <d> [--risk <low|medium|high|regulated>] [--criteria "a;b"] [--role epic] [--parent <id>] [--related-to <id>] [--zone <${ZONES.join("|")}>] [--no-dup-check] [--dup-reuse <id>|--dup-related <id>|--dup-new|--dup-dismiss] (a medium/high-similarity open task refuses creation until you pick one; --dup-check=review still accepted)`,
    handler: (args) => {
      const [type, ...rest] = args;
      // Phase 10: derived from TASK_KINDS (src/core/workflow.ts), not an inline three-way
      // comparison. That comparison was the one vocabulary site widening `TaskKind` could NOT catch
      // at compile time -- it type-checks fine against 11 kinds while still rejecting 8 of them, so
      // `aiqa new research ...` would have exited 1 forever with a message naming only three kinds.
      if (typeof type !== "string" || !isValidTaskKind(type)) {
        console.error(`Invalid type: ${type}. Expected one of: ${TASK_KINDS.join(", ")}.`);
        console.error(`Usage: ${COMMAND_TABLE.new.usage}`);
        process.exit(1);
      }
      const { flags } = parseFlags(rest);
      const id = runNew(type, flags);
      console.log(id);
      commitOrWarn(`aiqa: new ${id}`);
    },
  },
  list: {
    usage: "aiqa list [--status <status>] [--project <p>] [--all] [--json]  (done/archived are hidden by default; --status or --all shows them)",
    handler: (args) => {
      const { flags } = parseFlags(args);
      const tasks = listTasks({
        status: typeof flags.status === "string" ? flags.status : undefined,
        project: typeof flags.project === "string" ? flags.project : undefined,
        all: flags.all === true,
      });
      if (flags.json) {
        console.log(JSON.stringify(tasks));
        return;
      }
      for (const t of tasks) console.log(`${t.id} [${t.status}] ${t.project} ${t.risk} ${t.title}`);
    },
  },
  show: {
    usage: "aiqa show <id> [--json]",
    handler: (args) => {
      const [id, ...rest] = args;
      requireArg(id, COMMAND_TABLE.show.usage);
      const { flags } = parseFlags(rest);
      if (flags.json) {
        console.log(JSON.stringify(showTaskJson(id)));
        return;
      }
      console.log(showTask(id));
    },
  },
  board: {
    usage: "aiqa board [--project <p>] [--all] [--json]  (done/archived are hidden by default; --all shows them)",
    handler: (args) => {
      const { flags } = parseFlags(args);
      const project = typeof flags.project === "string" ? flags.project : undefined;
      const all = flags.all === true;
      if (flags.json) {
        console.log(JSON.stringify(boardColumns({ project, all })));
        return;
      }
      console.log(renderBoard({ project, all }));
    },
  },
  move: {
    usage: "aiqa move <id> <status> [--lease-token <t>] [--force]",
    handler: (args) => {
      const [id, status, ...flagArgs] = args;
      requireArg(id, COMMAND_TABLE.move.usage);
      requireArg(status, COMMAND_TABLE.move.usage);
      rejectLeaseTokenArgs(flagArgs.filter((arg) => arg.startsWith("--lease-token")));
      const { flags } = parseFlags(flagArgs);
      // Phase 6: --lease-token proves ownership of an active task_leases hold so the in_progress
      // transition gate lets the move through -- prefer AIQA_LEASE_TOKEN over the flag to avoid
      // argv/shell-history/ps exposure (same rationale as `aiqa lease`'s --token).
      const leaseToken = typeof flags["lease-token"] === "string" ? flags["lease-token"] : process.env.AIQA_LEASE_TOKEN;
      // Phase 10 (commit 3): bare --force parses as boolean true (parseFlags), which is exactly
      // what runMove's admin:policies-scoped escape hatch expects -- the local CLI's
      // localHumanContext() default already grants every scope (see runMove's own comment), so a
      // local operator can always use it; the scope check exists for the HTTP surface.
      const force = flags.force === true;
      runMove(id, status, { leaseToken, force });
      console.log(`${id} -> ${status}`);
      commitOrWarn(`aiqa: move ${id} -> ${status}`);
    },
  },
  mv: {
    usage: MV_USAGE,
    handler: (args) => {
      const firstFlag = args.findIndex((arg) => arg.startsWith("--"));
      const ids = firstFlag === -1 ? args : args.slice(0, firstFlag);
      const { flags } = parseFlags(args.slice(ids.length));
      if (ids.length === 0) throw new Error(`Usage: ${COMMAND_TABLE.mv.usage}`);
      const project = typeof flags.project === "string" ? flags.project : "";
      const leaseToken = typeof flags["lease-token"] === "string" ? flags["lease-token"] : process.env.AIQA_LEASE_TOKEN;
      // Same dry-run-without---yes convention as `aiqa delete`: validation always runs, writes need --yes.
      const dryRun = flags.yes !== true;
      const plan = runMv(ids, project, { leaseToken, dryRun });
      if (dryRun) {
        console.log(`Would move ${plan.map((m) => m.id).join(", ")} from ${[...new Set(plan.map((m) => m.from))].join(", ")} to ${project.trim()}. Re-run with --yes to confirm.`);
        return;
      }
      for (const { id, from } of plan) console.log(`${id}: ${from} -> ${project.trim()}`);
      commitOrWarn(`aiqa: mv ${plan.map((m) => m.id).join(" ")} -> ${project.trim()}`);
    },
  },
  fail: {
    usage: "aiqa fail <id> [--note <text>] [--category <product-defect|flaky|environment|spec-ambiguity|missing-data|tooling>]",
    handler: (args) => handleFailOrPass("fail", args),
  },
  pass: {
    usage: "aiqa pass <id> [--note <text>]",
    handler: (args) => handleFailOrPass("pass", args),
  },
  regression: {
    usage: "aiqa regression <add <taskId> [...flags]|list>",
    handler: (args) => {
      const [sub, taskId, ...rest] = args;
      if (sub === "add") {
        requireArg(taskId, COMMAND_TABLE.regression.usage);
        const manualIndex = rest.indexOf("--manual");
        const isManual = manualIndex !== -1;
        const restForFlags = isManual ? [...rest.slice(0, manualIndex), ...rest.slice(manualIndex + 1)] : rest;
        const { flags } = parseFlags(restForFlags);
        if (isManual) flags.manual = true;
        const id = runRegressionAdd(taskId, flags);
        console.log(id);
        commitOrWarn(`aiqa: regression ${taskId} ${id}`);
        return;
      }
      if (sub === "list") {
        for (const r of runRegressionList()) console.log(`${r.id} (${r.taskId}) ${r.title}`);
        return;
      }
      console.error(`Unknown regression subcommand: ${sub}`);
      process.exit(1);
    },
  },
  done: {
    usage: "aiqa done <id>",
    handler: (args) => {
      const [id] = args;
      requireArg(id, COMMAND_TABLE.done.usage);
      runDone(id);
      console.log(`${id} -> done`);
      commitOrWarn(`aiqa: done ${id}`);
    },
  },
  delete: {
    usage: "aiqa delete <id> [--cascade] [--yes]",
    handler: (args) => {
      const [id, ...rest] = args;
      requireArg(id, COMMAND_TABLE.delete.usage);
      const { flags } = parseFlags(rest);
      const cascade = flags.cascade === true;
      // Destructive + non-interactive: without --yes we do a dry run — confirm the task exists
      // (loadTask throws "Task not found: <id>" otherwise), report what WOULD be deleted, and exit
      // without touching anything.
      if (flags.yes !== true) {
        loadTask(id);
        const childCount = queryChildren(id).length;
        const childNote = childCount > 0 ? ` and ${childCount} child task(s)` : "";
        console.log(`Would delete ${id}${childNote}. Re-run with --yes to confirm${childCount > 0 && !cascade ? " (add --cascade to include child tasks)" : ""}.`);
        return;
      }
      const deleted = deleteTask(id, { cascade });
      for (const deletedId of deleted) console.log(deletedId);
      commitOrWarn(`aiqa: delete ${id}`);
    },
  },
  context: {
    usage: "aiqa context <id> --for <role>",
    handler: (args) => {
      const [id] = args;
      requireArg(id, COMMAND_TABLE.context.usage);
      const { flags } = parseFlags(args.slice(1));
      const role = typeof flags.for === "string" ? flags.for : "";
      console.log(renderContext(id, role));
    },
  },
  comment: {
    usage: "aiqa comment <id> <...words>",
    freeText: true,
    handler: (args) => {
      const [id, ...rest] = args;
      requireArg(id, COMMAND_TABLE.comment.usage);
      runComment(id, rest.join(" "));
      console.log(`${id} comment added`);
      commitOrWarn(`aiqa: comment ${id}`);
    },
  },
  check: {
    usage: "aiqa check <id> --section <acceptance|test-plan> --index <n (0-based)>",
    handler: (args) => {
      const [id] = args;
      requireArg(id, COMMAND_TABLE.check.usage);
      const { flags } = parseFlags(args.slice(1));
      const section = typeof flags.section === "string" ? flags.section : "";
      if (typeof flags.index !== "string") throw new Error("--index requires a value");
      const index = Number(flags.index);
      if (!isCheckSection(section)) throw new Error(`--section must be one of: acceptance, test-plan`);
      if (!Number.isInteger(index) || index < 0) throw new Error("--index must be a non-negative integer");
      runCheck(id, section, index);
      console.log(`${id} ${section}[${index}] toggled`);
      commitOrWarn(`aiqa: check ${id}`);
    },
  },
  criteria: {
    usage: "aiqa criteria add <id> <...words>",
    freeText: true,
    handler: (args) => handleCriteriaOrTestplan("criteria", args),
  },
  testplan: {
    usage: "aiqa testplan add <id> <...words>",
    freeText: true,
    handler: (args) => handleCriteriaOrTestplan("testplan", args),
  },
  attach: {
    usage: "aiqa attach <id> [--file <path>] [--caption <text>]",
    handler: (args) => {
      const [id, ...rest] = args;
      requireArg(id, COMMAND_TABLE.attach.usage);
      const { flags } = parseFlags(rest);
      const savedPath = runAttach(id, {
        caption: typeof flags.caption === "string" ? flags.caption : undefined,
        file: typeof flags.file === "string" ? flags.file : undefined,
      });
      console.log(savedPath);
      commitOrWarn(`aiqa: attach ${id}`);
    },
  },
  verify: {
    usage: 'aiqa verify <id> --cmd "<shell command>"',
    handler: (args) => {
      const [id, ...rest] = args;
      requireArg(id, COMMAND_TABLE.verify.usage);
      const { flags } = parseFlags(rest);
      if (typeof flags.cmd !== "string" || flags.cmd.trim().length === 0) {
        throw new Error(`--cmd requires a non-empty value; usage: ${COMMAND_TABLE.verify.usage}`);
      }
      const run = runVerify(id, { cmd: flags.cmd });
      // QA-0056: `run.commitHash` was captured before the bookkeeping commit below exists, so if
      // auto-commit is on it's always one commit behind by the time it lands -- the CLI's own
      // audit commit for THIS verify call, not a real follow-up. Re-read HEAD after that commit
      // fires and, if it moved, correct the stored hash to match so staleness (aiqa show/done) is
      // computed against the commit that actually recorded this run, not its stale predecessor.
      // Only a genuinely later commit -- one that lands after this command has already returned --
      // should ever be able to mark the run stale.
      commitOrWarn(`aiqa: verify ${id} ${run.id}`);
      const settledCommitHash = currentCommitHash(loadTask(id).data);
      if (settledCommitHash && settledCommitHash !== run.commitHash) {
        updateVerificationRunCommitHash(run.id, settledCommitHash);
        run.commitHash = settledCommitHash;
      }
      console.log(`${run.id} exit=${run.exitCode} commit=${run.commitHash || "(no commit)"}`);
    },
  },
  evidence: {
    usage: "aiqa evidence list <id>",
    handler: (args) => {
      const [sub, id] = args;
      if (sub !== "list") {
        console.error(`Unknown evidence subcommand: ${sub}`);
        process.exit(1);
        return;
      }
      requireArg(id, COMMAND_TABLE.evidence.usage);
      for (const filePath of runEvidenceList(id)) console.log(filePath);
    },
  },
  link: {
    usage:
      "aiqa link add <task-id> --system <slug> --relation <slug> --external-id <id> [--url <url>] [--metadata <json>] | " +
      "aiqa link list <task-id> [--json] | aiqa link rm <task-id> --system <slug> --relation <slug> --external-id <id> | " +
      "aiqa link <childId> --parent <parentId> | aiqa link <childId> --detach | aiqa link <id> --related <otherId>",
    handler: (args) => {
      const [sub, taskId, ...subRest] = args;
      if (sub === "add" || sub === "rm") {
        requireArg(taskId, COMMAND_TABLE.link.usage);
        const { flags } = parseFlags(subRest);
        const system = typeof flags.system === "string" ? flags.system : undefined;
        const relation = typeof flags.relation === "string" ? flags.relation : undefined;
        const externalId = typeof flags["external-id"] === "string" ? flags["external-id"] : undefined;
        if (!system || !relation || !externalId) throw new Error(`Usage: ${COMMAND_TABLE.link.usage}`);
        if (sub === "add") {
          if (flags.url !== undefined && typeof flags.url !== "string") throw new Error("--url requires a value");
          if (flags.metadata !== undefined && typeof flags.metadata !== "string") {
            throw new Error("--metadata requires a JSON value");
          }
          const link = runTaskLinkAdd(taskId, {
            system,
            relation,
            externalId,
            ...(typeof flags.url === "string" ? { url: flags.url } : {}),
            ...(typeof flags.metadata === "string" ? { metadata: flags.metadata } : {}),
          });
          console.log(`${link.id} ${taskId} -> ${system}/${relation}/${externalId}`);
          commitOrWarn(`aiqa: link add ${taskId} ${system}/${relation}/${externalId}`);
          return;
        }
        runTaskLinkRemove(taskId, { system, relation, externalId });
        console.log(`${taskId} link removed ${system}/${relation}/${externalId}`);
        commitOrWarn(`aiqa: link rm ${taskId} ${system}/${relation}/${externalId}`);
        return;
      }
      if (sub === "list") {
        requireArg(taskId, COMMAND_TABLE.link.usage);
        const { flags } = parseFlags(subRest);
        const links = runTaskLinkList(taskId);
        if (flags.json) {
          console.log(JSON.stringify(links));
          return;
        }
        for (const link of links) {
          console.log(`${link.id} ${link.system}/${link.relation}/${link.externalId}${link.url ? ` ${link.url}` : ""}`);
        }
        return;
      }
      const [id, ...rest] = args;
      requireArg(id, COMMAND_TABLE.link.usage);
      const { flags } = parseFlags(rest);
      const detach = flags.detach === true;
      const parentId = typeof flags.parent === "string" ? flags.parent : undefined;
      const relatedId = typeof flags.related === "string" ? flags.related : undefined;
      const modesGiven = [detach, parentId !== undefined, relatedId !== undefined].filter(Boolean).length;
      if (modesGiven > 1) {
        throw new Error("Provide exactly one of --parent <id>, --detach, or --related <id>");
      }
      if (modesGiven === 0) {
        throw new Error(`Usage: ${COMMAND_TABLE.link.usage}`);
      }
      if (relatedId !== undefined) {
        runLink(id, { relatedId });
        console.log(`${id} <-> related ${relatedId}`);
        commitOrWarn(`aiqa: link ${id} --related ${relatedId}`);
        return;
      }
      runLink(id, detach ? { detach: true } : { parentId: parentId! });
      console.log(detach ? `${id} detached from parent` : `${id} -> parent ${parentId}`);
      commitOrWarn(detach ? `aiqa: link ${id} --detach` : `aiqa: link ${id} --parent ${parentId}`);
    },
  },
  depends: {
    usage: "aiqa depends <add|remove> <id> --on <otherId>",
    handler: (args) => {
      const [sub, id, ...rest] = args;
      if (sub !== "add" && sub !== "remove") {
        console.error(`Unknown depends subcommand: ${sub}`);
        process.exit(1);
        return;
      }
      requireArg(id, COMMAND_TABLE.depends.usage);
      const { flags } = parseFlags(rest);
      const on = typeof flags.on === "string" ? flags.on : undefined;
      if (!on) throw new Error(`Usage: ${COMMAND_TABLE.depends.usage}`);
      if (sub === "add") {
        runDependsAdd(id, on);
        console.log(`${id} depends on ${on}`);
        commitOrWarn(`aiqa: depends add ${id} --on ${on}`);
      } else {
        runDependsRemove(id, on);
        console.log(`${id} no longer depends on ${on}`);
        commitOrWarn(`aiqa: depends remove ${id} --on ${on}`);
      }
    },
  },
  next: {
    usage: "aiqa next --role <role> [--project <p>] [--session-id <s>] [--json [--explain]]",
    handler: (args) => {
      const { flags } = parseFlags(args);
      const role = typeof flags.role === "string" ? flags.role : "";
      const project = typeof flags.project === "string" ? flags.project : undefined;
      const sessionId = typeof flags["session-id"] === "string" ? flags["session-id"] : undefined;
      const task = nextForRole(role, { project, sessionId });
      // AIQA-0137: --explain (JSON) wraps the result in {task, reason, blockedBy[]} so an agent
      // that got nothing back learns WHY. Plain --json output is unchanged.
      if (flags.json && flags.explain) {
        console.log(JSON.stringify(nextWithReason(role, { project, sessionId, resolvedTask: task })));
        return;
      }
      if (flags.json) {
        console.log(JSON.stringify(task));
        return;
      }
      if (!task) {
        console.log(`No tasks ready for role: ${role}`);
        for (const blocked of blockedCandidatesForRole(role, { project })) {
          for (const dep of blocked.blockedBy) {
            console.log(`  ${blocked.id} is blocked by ${dep.id} (${dep.title}) [needs: done, currently: ${dep.status}]`);
          }
        }
        return;
      }
      console.log(`${task.id} [${task.status}] ${task.project} ${task.risk}`);
    },
  },
  priority: {
    usage: "aiqa priority <id> [<rank>] [--top] [--bottom]",
    handler: (args) => {
      const [id, ...rest] = args;
      requireArg(id, COMMAND_TABLE.priority.usage);
      const rankArg = rest[0] && !rest[0].startsWith("--") ? rest[0] : undefined;
      const { flags } = parseFlags(rankArg !== undefined ? rest.slice(1) : rest);
      const rank = rankArg !== undefined ? Number(rankArg) : undefined;
      runPriority(id, {
        rank,
        top: flags.top === true,
        bottom: flags.bottom === true,
      });
      console.log(`${id} priority updated`);
      commitOrWarn(`aiqa: priority ${id}`);
    },
  },
  reorder: {
    usage: "aiqa reorder [--status <status>] [--project <p>] [--apply <id1,id2,...>]",
    handler: async (args) => {
      const { flags } = parseFlags(args);
      const filters = {
        status: typeof flags.status === "string" ? flags.status : undefined,
        project: typeof flags.project === "string" ? flags.project : undefined,
      };
      if (flags.apply !== undefined) {
        if (typeof flags.apply !== "string") {
          throw new Error("--apply requires a comma-separated list of task ids");
        }
        const requestedIds = flags.apply
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        runReorderApply(requestedIds, filters);
        console.log("Reordered via --apply.");
        commitOrWarn("aiqa: reorder");
        return;
      }
      await runReorderInteractive(filters);
      commitOrWarn("aiqa: reorder");
    },
  },
  db: {
    usage: "aiqa db <subcommand> [...flags]",
    handler: (args) => {
      const [sub, ...rest] = args;
      const { flags } = parseFlags(rest);
      runDbCommand(sub, flags);
      if (sub === "migrate") commitOrWarn("aiqa: db migrate");
    },
  },
  export: {
    usage: "aiqa export markdown",
    handler: (args) => {
      runExport(args[0]);
    },
  },
  import: {
    usage: "aiqa import markdown",
    handler: (args) => {
      runImport(args[0]);
      commitOrWarn("aiqa: import markdown");
    },
  },
  search: {
    usage: "aiqa search <term> [--project <p>] [--all] [--json]  (done/archived are hidden by default; --all includes them, open matches rank first)",
    handler: (args) => {
      const [term, ...rest] = args;
      const { flags } = parseFlags(rest);
      if (typeof term !== "string" || term.startsWith("--")) throw new Error("Search term is required");
      runSearch(term, flags.json === true, {
        project: typeof flags.project === "string" ? flags.project : undefined,
        includeClosed: flags.all === true,
      });
    },
  },
  stats: {
    usage: "aiqa stats [--project <p>] [--json] [--cycle-time]  (includes openCount, staleOpenCount [created > 21 days ago], closedLast14Days)",
    handler: (args) => {
      const { flags } = parseFlags(args);
      runStats({
        project: typeof flags.project === "string" ? flags.project : undefined,
        json: flags.json === true,
        cycleTime: flags["cycle-time"] === true,
      });
    },
  },
  similar: {
    usage: "aiqa similar --project <p> --title <t> [--description <d>] [--json]  (read-only duplicate preflight)",
    handler: (args) => {
      const { flags } = parseFlags(args);
      const project = typeof flags.project === "string" ? flags.project : undefined;
      const title = typeof flags.title === "string" ? flags.title : undefined;
      requireArg(project, COMMAND_TABLE.similar.usage);
      requireArg(title, COMMAND_TABLE.similar.usage);
      runSimilar({
        project,
        title,
        description: typeof flags.description === "string" ? flags.description : "",
        json: flags.json === true,
      });
    },
  },
  recent: {
    usage: "aiqa recent --closed --since <Nd|h> [--project <p>] [--json]",
    handler: (args) => {
      const { flags } = parseFlags(args);
      runRecent({
        closed: flags.closed === true,
        since: typeof flags.since === "string" ? flags.since : undefined,
        project: typeof flags.project === "string" ? flags.project : undefined,
        json: flags.json === true,
      });
    },
  },
  "dup-report": {
    usage: "aiqa dup-report [--weeks <N>] [--since <Nd|h> (wins over --weeks)] [--project <p>] [--json] [--escape-rate]",
    handler: (args) => {
      const { flags } = parseFlags(args);
      runDupReport({
        weeks: flags.weeks !== undefined ? Number(flags.weeks) : undefined,
        project: typeof flags.project === "string" ? flags.project : undefined,
        json: flags.json === true,
        escapeRate: flags["escape-rate"] === true,
        since: typeof flags.since === "string" ? flags.since : undefined,
      });
    },
  },
  git: {
    usage: "aiqa git <init|snapshot|log [id]|diff [id]|restore <id> --from <commit>>",
    handler: (args) => {
      const [sub, ...rest] = args;
      if (sub === "init") {
        runGitInit();
        return;
      }
      if (sub === "snapshot") {
        runGitSnapshot();
        return;
      }
      if (sub === "log") {
        runGitLog(rest[0]);
        return;
      }
      if (sub === "diff") {
        runGitDiff(rest[0]);
        return;
      }
      if (sub === "restore") {
        const [id, ...flagArgs] = rest;
        requireArg(id, COMMAND_TABLE.git.usage);
        const { flags } = parseFlags(flagArgs);
        if (typeof flags.from !== "string") throw new Error("git restore requires --from <commit>");
        runGitRestore(id, flags.from);
        commitOrWarn(`aiqa: git restore ${id} from ${flags.from}`);
        return;
      }
      console.error(`Unknown git subcommand: ${sub}`);
      process.exit(1);
    },
  },
  serve: {
    usage: "aiqa serve [--port <n>] [--open] [--mode local|service]",
    handler: async (args) => {
      const { flags } = parseFlags(args);
      const port = typeof flags.port === "string" ? Number(flags.port) : undefined;
      if (port !== undefined && !Number.isInteger(port)) throw new Error("--port must be an integer");
      let mode: "local" | "service" | undefined;
      if (typeof flags.mode === "string") {
        if (flags.mode !== "local" && flags.mode !== "service") {
          throw new Error(`--mode must be "local" or "service", got "${flags.mode}"`);
        }
        mode = flags.mode;
      } else if (flags.mode !== undefined) {
        throw new Error('--mode requires a value ("local" or "service")');
      }
      await runServe({ port, open: flags.open === true, mode });
    },
  },
  ui: {
    usage: "aiqa ui [--port <n>] [--no-open]  (opens the web UI; starts the server in the background when it is not running)",
    handler: async (args) => {
      const { flags } = parseFlags(args);
      const port = typeof flags.port === "string" ? Number(flags.port) : undefined;
      if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) throw new Error("--port must be an integer from 1 to 65535");
      await runUi({ port, open: flags["no-open"] !== true });
    },
  },
  papercut: {
    usage:
      "aiqa papercut <add --category <c> --message <m> --project <p> [--source <s>] [--model <m>] [--session-id <s>] [--command <c>] [--suspected-cause <c>]|list [--status <s>] [--project <p>] [--category <c>] [--older-than <days>] [--json]|digest [--project <p>]|resolve <id> [--reason <r>]|ignore <id> [--reason <r>]|promote <id> [--type <bug|feature>] [--title <t>]>",
    handler: (args) => {
      const [sub, ...rest] = args;
      if (sub === "add") {
        const { flags } = parseFlags(rest);
        const id = runPapercutAdd(flags);
        console.log(id);
        commitOrWarn(`aiqa: papercut add ${id}`);
        return;
      }
      if (sub === "list") {
        const { flags } = parseFlags(rest);
        if (typeof flags.status === "string" && !isValidPapercutStatus(flags.status)) {
          throw new Error(`--status must be one of: ${PAPERCUT_STATUSES.join(", ")}`);
        }
        if (typeof flags.category === "string" && !isValidPapercutCategory(flags.category)) {
          throw new Error(`--category must be one of: ${PAPERCUT_CATEGORIES.join(", ")}`);
        }
        const olderRaw = flags["older-than"];
        if (olderRaw !== undefined && (typeof olderRaw !== "string" || !/^[1-9]\d*$/.test(olderRaw))) {
          throw new Error("--older-than must be a positive integer (days)");
        }
        const list = runPapercutList({
          status: typeof flags.status === "string" ? flags.status : undefined,
          project: typeof flags.project === "string" ? flags.project : undefined,
          category: typeof flags.category === "string" ? flags.category : undefined,
          olderThanDays: typeof olderRaw === "string" ? Number(olderRaw) : undefined,
        });
        if (flags.json) {
          console.log(JSON.stringify(list));
          return;
        }
        const now = new Date();
        for (const p of [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) console.log(formatPapercutLine(p, now));
        return;
      }
      if (sub === "digest") {
        const { flags } = parseFlags(rest);
        console.log(runPapercutDigest({ project: typeof flags.project === "string" ? flags.project : undefined }));
        return;
      }
      if (sub === "resolve" || sub === "ignore") {
        const [id, ...flagArgs] = rest;
        requireArg(id, COMMAND_TABLE.papercut.usage);
        const { flags } = parseFlags(flagArgs);
        const reason = typeof flags.reason === "string" ? flags.reason : undefined;
        if (sub === "resolve") runPapercutResolve(id, reason);
        else runPapercutIgnore(id, reason);
        console.log(`${id} -> ${sub}d`);
        commitOrWarn(`aiqa: papercut ${sub} ${id}`);
        return;
      }
      if (sub === "promote") {
        const [id, ...flagArgs] = rest;
        requireArg(id, COMMAND_TABLE.papercut.usage);
        const { flags } = parseFlags(flagArgs);
        const type = typeof flags.type === "string" ? flags.type : undefined;
        if (type !== undefined && type !== "bug" && type !== "feature") {
          throw new Error("--type must be one of: bug, feature");
        }
        const title = typeof flags.title === "string" ? flags.title : undefined;
        const newTaskId = runPapercutPromote(id, { type, title });
        console.log(newTaskId);
        commitOrWarn(`aiqa: papercut promote ${id} -> ${newTaskId}`);
        return;
      }
      console.error(`Unknown papercut subcommand: ${sub}`);
      process.exit(1);
    },
  },
  principal: {
    usage:
      "aiqa principal <add <name> --type <human|agent|service>|list|disable <id>|token <mint <principal-id> --scopes <a,b,c> --zones <x,y> [--expires-at <iso>]|list [<principal-id>]|revoke <token-id>>>",
    handler: (args) => {
      const [sub, ...rest] = args;
      if (sub === "add") {
        const [name, ...flagArgs] = rest;
        requireArg(name, COMMAND_TABLE.principal.usage);
        const { flags } = parseFlags(flagArgs);
        const type = typeof flags.type === "string" ? flags.type : "";
        if (type !== "human" && type !== "agent" && type !== "service") {
          throw new Error("--type must be one of: human, agent, service");
        }
        const principal = runPrincipalAdd(name, type as PrincipalType);
        console.log(principal.id);
        return;
      }
      if (sub === "list") {
        for (const p of runPrincipalList()) {
          console.log(`${p.id} [${p.type}]${p.disabledAt ? " (disabled)" : ""} ${p.name}`);
        }
        return;
      }
      if (sub === "disable") {
        const [id] = rest;
        requireArg(id, COMMAND_TABLE.principal.usage);
        runPrincipalDisable(id);
        console.log(`${id} disabled`);
        return;
      }
      if (sub === "token") {
        const [tokenSub, ...tokenRest] = rest;
        if (tokenSub === "mint") {
          const [principalId, ...flagArgs] = tokenRest;
          requireArg(principalId, COMMAND_TABLE.principal.usage);
          const { flags } = parseFlags(flagArgs);
          const scopesRaw = typeof flags.scopes === "string" ? flags.scopes.split(",").map((s) => s.trim()).filter(Boolean) : [];
          for (const s of scopesRaw) {
            if (!isScope(s)) throw new Error(`Unknown scope: ${s}`);
          }
          const zones = typeof flags.zones === "string" ? flags.zones.split(",").map((z) => z.trim()).filter(Boolean) : [];
          const expiresAt = typeof flags["expires-at"] === "string" ? flags["expires-at"] : undefined;
          const { rawToken, record } = runPrincipalTokenMint(principalId, { scopes: scopesRaw as Scope[], zones, expiresAt });
          console.log(`Token ${record.id} minted for ${principalId} -- shown once only, save it now:`);
          console.log(rawToken);
          return;
        }
        if (tokenSub === "list") {
          const [principalId] = tokenRest;
          for (const t of runPrincipalTokenList(principalId)) {
            console.log(
              `${t.id} [${t.principalId}] prefix=${t.tokenPrefix} scopes=${t.scopes.join("|")} zones=${t.zones.join("|")}` +
                `${t.revokedAt ? " (revoked)" : ""}${t.expiresAt ? ` expires=${t.expiresAt}` : ""}`
            );
          }
          return;
        }
        if (tokenSub === "revoke") {
          const [tokenId] = tokenRest;
          requireArg(tokenId, COMMAND_TABLE.principal.usage);
          runPrincipalTokenRevoke(tokenId);
          console.log(`${tokenId} revoked`);
          return;
        }
        console.error(`Unknown principal token subcommand: ${tokenSub}`);
        process.exit(1);
        return;
      }
      console.error(`Unknown principal subcommand: ${sub}`);
      process.exit(1);
    },
  },
  lease: {
    usage:
      "aiqa lease <acquire <task-id> [--ttl-ms <n>] [--json]|heartbeat <lease-id> [--token <t>]|release <lease-id> [--token <t>]|abandon <lease-id> [--token <t>] [--reason <r>]|force-release <lease-id> --reason <r>|list [--task <id>] [--active]>",
    handler: (args) => {
      const [sub, ...rest] = args;
      // --token falls back to AIQA_LEASE_TOKEN to avoid argv/shell-history/ps exposure -- prefer
      // the env var over the flag.
      if (sub === "acquire") {
        const [taskId, ...flagArgs] = rest;
        requireArg(taskId, COMMAND_TABLE.lease.usage);
        const { flags } = parseFlags(flagArgs);
        const ttlMs = typeof flags["ttl-ms"] === "string" ? Number(flags["ttl-ms"]) : undefined;
        const { lease, rawToken } = runLeaseAcquire(taskId, { ttlMs });
        if (flags.json) {
          console.log(JSON.stringify({ leaseId: lease.id, leaseToken: rawToken, expiresAt: lease.expiresAt, versionAtClaim: lease.versionAtClaim }));
          return;
        }
        console.log(`Lease ${lease.id} acquired for ${taskId}, expires ${lease.expiresAt} -- token shown once only, save it now:`);
        console.log(rawToken);
        return;
      }
      if (sub === "heartbeat" || sub === "release" || sub === "abandon") {
        const [leaseId, ...flagArgs] = rest;
        requireArg(leaseId, COMMAND_TABLE.lease.usage);
        rejectLeaseTokenArgs(flagArgs.filter((arg) => arg.startsWith("--token")));
        const { flags } = parseFlags(flagArgs);
        const token = typeof flags.token === "string" ? flags.token : process.env.AIQA_LEASE_TOKEN;
        if (sub === "heartbeat") {
          const ttlMs = typeof flags["ttl-ms"] === "string" ? Number(flags["ttl-ms"]) : undefined;
          const lease = runLeaseHeartbeat(leaseId, { token, ttlMs });
          console.log(`${lease.id} heartbeat -> expires ${lease.expiresAt}`);
          return;
        }
        if (sub === "release") {
          const lease = runLeaseRelease(leaseId, { token });
          console.log(`${lease.id} released`);
          return;
        }
        const reason = typeof flags.reason === "string" ? flags.reason : undefined;
        const lease = runLeaseAbandon(leaseId, { token, reason });
        console.log(`${lease.id} abandoned`);
        return;
      }
      if (sub === "force-release") {
        const [leaseId, ...flagArgs] = rest;
        requireArg(leaseId, COMMAND_TABLE.lease.usage);
        const { flags } = parseFlags(flagArgs);
        const reason = typeof flags.reason === "string" ? flags.reason : "";
        if (!reason) throw new Error("--reason is required");
        const lease = runLeaseForceRelease(leaseId, reason);
        console.log(`${lease.id} force-released`);
        return;
      }
      if (sub === "list") {
        const { flags } = parseFlags(rest);
        const taskId = typeof flags.task === "string" ? flags.task : undefined;
        const activeOnly = flags.active === true;
        for (const l of runLeaseList({ taskId, activeOnly })) {
          console.log(
            `${l.id} [${l.taskId}] principal=${l.principalId} expires=${l.expiresAt}${l.releasedAt ? ` released=${l.releasedAt}` : ""}`
          );
        }
        return;
      }
      console.error(`Unknown lease subcommand: ${sub}`);
      process.exit(1);
    },
  },
  review: {
    usage: "aiqa review <submit <task-id> --verdict <approved|changes_requested|rejected> [--findings <text>] [--json]|list <task-id> [--json]>",
    handler: (args) => {
      const [sub, id, ...rest] = args;
      if (sub === "submit") {
        requireArg(id, COMMAND_TABLE.review.usage);
        const { flags } = parseFlags(rest);
        const verdict = flags.verdict;
        if (verdict !== "approved" && verdict !== "changes_requested" && verdict !== "rejected") {
          throw new Error("--verdict must be one of: approved, changes_requested, rejected");
        }
        const findings = typeof flags.findings === "string" ? flags.findings : undefined;
        const review = runReviewSubmit(id, { verdict, findings });
        if (flags.json) {
          console.log(JSON.stringify(review));
          return;
        }
        console.log(`${review.id} [${review.verdict}] by ${review.reviewerActor} for ${id}`);
        return;
      }
      if (sub === "list") {
        requireArg(id, COMMAND_TABLE.review.usage);
        const { flags } = parseFlags(rest);
        const reviews = runReviewList(id);
        const annotated = annotateReviewCurrency(id, reviews);
        if (flags.json) {
          console.log(JSON.stringify(annotated));
          return;
        }
        for (const r of annotated) {
          console.log(`${r.id} [${r.verdict}] by ${r.reviewerActor} at ${r.createdAt} ${r.current ? "CURRENT" : "STALE"}`);
        }
        return;
      }
      console.error(`Unknown review subcommand: ${sub}`);
      process.exit(1);
    },
  },
  policy: {
    usage:
      "aiqa policy <set <task-id> [--require-fresh-verification[=true|false]] [--require-independent-reviewer[=...]] " +
      "[--enforce-scope[=...]] [--enforce-repo-binding[=...]] [--require-clean-worktree[=...]] " +
      "[--require-verification-success[=...]] [--require-human-approval[=...]]|show <task-id> [--json]>",
    handler: (args) => {
      const [sub, id, ...rest] = args;
      if (sub === "set") {
        requireArg(id, COMMAND_TABLE.policy.usage);
        const { flags } = parseFlags(rest);
        // Phase 9: ONE loop over POLICY_KEYS replaces the previous hand-rolled single-flag parse, so
        // all seven flags share one parser and one error message and can never drift from the
        // TaskPolicy/column mapping (src/core/policy.ts).
        const patch: Partial<TaskPolicy> = {};
        for (const key of POLICY_KEYS) {
          const raw = flags[policyFlagName(key)];
          if (raw === undefined) continue;
          // Bare `--enforce-scope` (no `=value`) parses as boolean true; an explicit `=true`/`=false`
          // parses as that string -- accept both shapes, reject anything else.
          if (raw !== true && raw !== "true" && raw !== "false") {
            throw new Error(`--${policyFlagName(key)} must be =true or =false`);
          }
          patch[key] = raw === true || raw === "true";
        }
        if (Object.keys(patch).length === 0) {
          throw new Error(`no policy flags given. Usage: ${COMMAND_TABLE.policy.usage}`);
        }
        const resolved = runPolicySet(id, patch);
        for (const key of POLICY_KEYS) {
          if (patch[key] !== undefined) console.log(`${id} ${POLICY_COLUMNS[key]}=${resolved[key]}`);
        }
        return;
      }
      if (sub === "show") {
        requireArg(id, COMMAND_TABLE.policy.usage);
        const { flags } = parseFlags(rest);
        const policy = runPolicyShow(id);
        if (flags.json) {
          console.log(JSON.stringify(policy));
          return;
        }
        for (const key of POLICY_KEYS) console.log(`${POLICY_COLUMNS[key]}=${policy[key]}`);
        return;
      }
      console.error(`Unknown policy subcommand: ${sub}`);
      process.exit(1);
    },
  },
  scope: {
    usage: 'aiqa scope <set <id> [--files "a,b"] [--glob "src/foo/**"] [--baseline <commit>]|show <id>>',
    handler: (args) => {
      const [sub, id, ...rest] = args;
      if (sub === "set") {
        requireArg(id, COMMAND_TABLE.scope.usage);
        const { flags } = parseFlags(rest);
        runScopeSet(id, flags);
        console.log(`${id} scope manifest updated`);
        commitOrWarn(`aiqa: scope set ${id}`);
        return;
      }
      if (sub === "show") {
        requireArg(id, COMMAND_TABLE.scope.usage);
        console.log(formatTaskScope(runScopeShow(id)));
        return;
      }
      console.error(`Unknown scope subcommand: ${sub}`);
      process.exit(1);
    },
  },
  github: {
    usage: "aiqa github <sync --project <p> [--dry-run]|unlink <task-id>>",
    handler: (args) => {
      const [sub, ...rest] = args;
      if (sub === "sync") {
        const { flags } = parseFlags(rest);
        const project = flags.project;
        if (typeof project !== "string" || !project.trim()) throw new Error(`Usage: ${COMMAND_TABLE.github.usage}`);
        const dryRun = flags["dry-run"] === true;
        const report = runGithubSyncCommand({ project, dryRun });
        console.log(formatGithubSyncReport(report));
        if (!dryRun && report.localWrites > 0) commitOrWarn(`aiqa: github sync ${project}`);
        if (report.errors.length > 0) process.exitCode = 1;
        return;
      }
      if (sub === "unlink") {
        const id = requireArg(rest[0], COMMAND_TABLE.github.usage);
        const issue = runGithubUnlink(id);
        console.log(`${id} unlinked from ${issue}`);
        commitOrWarn(`aiqa: github unlink ${id}`);
        return;
      }
      console.error(`Unknown github subcommand: ${sub}`);
      console.error(`Usage: ${COMMAND_TABLE.github.usage}`);
      process.exit(1);
    },
  },
  outbox: {
    usage: "aiqa outbox <list [--pending] [--json]|publish [--limit <n>]|retry <id>|prune [--older-than-days <n>]>",
    handler: async (args) => {
      const [sub, id, ...rest] = args;
      if (sub === "list") {
        const { flags } = parseFlags([id, ...rest].filter((arg): arg is string => arg !== undefined));
        const rows = runOutboxList({ pending: flags.pending === true });
        if (flags.json) console.log(JSON.stringify(rows));
        else for (const row of rows) console.log(`${row.id} [${row.eventType}] ${row.aggregateType}/${row.aggregateId} ${row.publishedAt ?? "pending"}`);
        return;
      }
      if (sub === "publish") {
        const { flags } = parseFlags([id, ...rest].filter((arg): arg is string => arg !== undefined));
        const limit = flags.limit === undefined ? undefined : Number(flags.limit);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error("--limit must be a positive integer");
        const result = await runOutboxPublish({ limit });
        console.log(`claimed=${result.claimed} published=${result.published} failed=${result.failed}`);
        return;
      }
      if (sub === "retry") {
        const row = runOutboxRetry(requireArg(id, COMMAND_TABLE.outbox.usage));
        console.log(`${row.id} retry scheduled`);
        return;
      }
      if (sub === "prune") {
        const { flags } = parseFlags([id, ...rest].filter((arg): arg is string => arg !== undefined));
        const olderThanDays = flags["older-than-days"] === undefined ? undefined : Number(flags["older-than-days"]);
        if (olderThanDays !== undefined && (!Number.isInteger(olderThanDays) || olderThanDays < 1)) {
          throw new Error("--older-than-days must be a positive integer");
        }
        console.log(`pruned=${runOutboxPrune({ olderThanDays })}`);
        return;
      }
      console.error(`Unknown outbox subcommand: ${sub}`);
      process.exit(1);
    },
  },
  zone: {
    usage: `aiqa zone set <id> --zone <${ZONES.join("|")}>`,
    handler: (args) => {
      const [sub, id, ...rest] = args;
      if (sub === "set") {
        requireArg(id, COMMAND_TABLE.zone.usage);
        const { flags } = parseFlags(rest);
        const result = runZoneSet(id, flags);
        console.log(formatZoneSetResult(result));
        commitOrWarn(`aiqa: zone set ${id}`);
        return;
      }
      console.error(`Unknown zone subcommand: ${sub}`);
      process.exit(1);
    },
  },
  project: {
    usage:
      "aiqa project <list [--json]|set <name> --repo <path> [--branch <b>] [--test-cmd <c>] [--typecheck-cmd <c>] [--build-cmd <c>] [--default-risk <level>] [--github <owner/repo|off>]|show <name>|delete <name> [--yes]>",
    handler: (args) => {
      const [sub, name, ...rest] = args;
      if (sub === "list") {
        const { flags } = parseFlags([name, ...rest].filter((arg): arg is string => arg !== undefined));
        const projects = runProjectList();
        if (flags.json) console.log(JSON.stringify(projects));
        else for (const project of projects) console.log(project);
        return;
      }
      if (sub === "set") {
        requireArg(name, COMMAND_TABLE.project.usage);
        const { flags } = parseFlags(rest);
        runProjectSet(name, flags);
        console.log(`${name} profile updated`);
        commitOrWarn(`aiqa: project set ${name}`);
        return;
      }
      if (sub === "show") {
        requireArg(name, COMMAND_TABLE.project.usage);
        const profile = runProjectShow(name);
        console.log(formatProjectShow(profile));
        return;
      }
      if (sub === "delete") {
        requireArg(name, COMMAND_TABLE.project.usage);
        const { flags } = parseFlags(rest);
        if (flags.yes === true) {
          const { deletedTasks } = deleteProject(name);
          console.log(`Deleted project ${name} (${deletedTasks} task(s) removed)`);
          commitOrWarn(`aiqa: delete project ${name}`);
          return;
        }
        // Dry run: report how many tasks WOULD be removed and exit without deleting anything.
        const count = queryTasks({ project: name }).length;
        console.log(`Would delete project ${name} and ${count} task(s). Re-run with --yes to confirm.`);
        return;
      }
      console.error(`Unknown project subcommand: ${sub}`);
      process.exit(1);
    },
  },
  template: {
    usage:
      `aiqa template <set --project <p> --type <${TASK_KINDS.join("|")}> --risk <low|medium|high|regulated> ` +
      '[--criteria "line1;line2"] [--testplan "line1;line2"] [--regression-required]' +
      "|show --project <p> --type <t> --risk <r>>",
    handler: (args) => {
      const [sub, ...rest] = args;
      if (sub === "set") {
        const { flags } = parseFlags(rest);
        runTemplateSet(flags);
        console.log(`${flags.project} ${flags.type} ${flags.risk} template updated`);
        commitOrWarn(`aiqa: template set ${flags.project} ${flags.type} ${flags.risk}`);
        return;
      }
      if (sub === "show") {
        const { flags } = parseFlags(rest);
        const project = typeof flags.project === "string" ? flags.project : "";
        const type = typeof flags.type === "string" ? flags.type : "";
        const risk = typeof flags.risk === "string" ? flags.risk : "";
        console.log(formatTemplateShow(runTemplateShow(project, type, risk)));
        return;
      }
      console.error(`Unknown template subcommand: ${sub}`);
      process.exit(1);
    },
  },
  mcp: {
    usage: "aiqa mcp",
    handler: async () => {
      await runMcpStdio();
    },
  },
};

function handleFailOrPass(command: "fail" | "pass", args: string[]) {
  const [id] = args;
  requireArg(id, COMMAND_TABLE[command].usage);
  const { flags } = parseFlags(args.slice(1));
  if (flags.note === true) {
    throw new Error("--note requires a value; if the value itself starts with --, use --note=<value>");
  }
  const note = typeof flags.note === "string" ? flags.note : "";
  if (command === "fail") {
    if (flags.category === true) {
      throw new Error("--category requires a value; if the value itself starts with --, use --category=<value>");
    }
    const category = typeof flags.category === "string" ? flags.category : undefined;
    runFail(id, note, category);
  } else {
    runPass(id, note);
  }
  console.log(`${id} -> ${command === "fail" ? "manual_test_failed" : "recorded pass"}`);
  commitOrWarn(command === "fail" ? `aiqa: fail ${id}` : `aiqa: pass ${id}`);
}

function handleCriteriaOrTestplan(command: "criteria" | "testplan", args: string[]) {
  const [sub, id, ...rest] = args;
  if (sub !== "add") {
    console.error(`Unknown ${command} subcommand: ${sub}`);
    process.exit(1);
  }
  requireArg(id, COMMAND_TABLE[command].usage);
  if (command === "criteria" && rest[0]?.startsWith("--")) {
    throw new Error(`Unknown flag ${rest[0]}: \`aiqa criteria add\` takes the criterion text as plain words (usage: ${COMMAND_TABLE.criteria.usage})`);
  }
  const text = rest.join(" ");
  if (command === "criteria") runAddCriterion(id, text);
  else runAddTestPlanItem(id, text);
  console.log(`${id} ${command === "criteria" ? "criterion" : "test-plan item"} added`);
  commitOrWarn(`aiqa: add ${command === "criteria" ? "criterion" : "test-plan item"} to ${id}`);
}

const COMMANDS = new Set(Object.keys(COMMAND_TABLE));

const HELP: Record<string, string> = Object.fromEntries(
  Object.entries(COMMAND_TABLE).map(([name, spec]) => [name, spec.usage])
);

function printUsage() {
  console.error("Usage: aiqa <command> [...args]");
  console.error(`Commands: ${[...COMMANDS].join(", ")}`);
}

function printAllHelp() {
  console.log("Usage: aiqa <command> [...args]");
  console.log("");
  for (const cmd of COMMANDS) console.log(`  ${HELP[cmd]}`);
}

function printCommandHelp(command: string) {
  console.log(`Usage: ${HELP[command]}`);
}

/** Lowest Bun version this CLI is tested against. Keep in sync with package.json "engines.bun". */
const MIN_BUN_VERSION = "1.3.0";

/** Compares two dotted version strings (e.g. "1.3.8" vs "1.3.0"). Returns <0, 0, or >0. */
function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const partsB = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const diff = (partsA[i] ?? 0) - (partsB[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function warnIfBunTooOld() {
  // AIQA_FAKE_BUN_VERSION lets tests exercise the old-version warning path without needing
  // an actual outdated Bun binary installed.
  const version = process.env.AIQA_FAKE_BUN_VERSION || (typeof Bun !== "undefined" ? Bun.version : undefined);
  if (!version) return;
  if (compareVersions(version, MIN_BUN_VERSION) < 0) {
    console.error(
      `warning: aiqa is tested against Bun >=${MIN_BUN_VERSION}, but detected ${version}. Some commands may misbehave.`
    );
  }
}

async function main() {
  warnIfBunTooOld();
  const argv = process.argv.slice(2);
  if (argv[0] === "--help" || argv[0] === "-h") {
    printAllHelp();
    return;
  }
  const [command, ...args] = argv;
  if (!command) {
    printUsage();
    process.exit(1);
  }
  const spec = COMMAND_TABLE[command];
  if (!spec) {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
  }
  if (!spec.freeText && (args.includes("--help") || args.includes("-h"))) {
    printCommandHelp(command);
    return;
  }
  if (command === "mcp") {
    await spec.handler(args);
    return;
  }
  if (isRemoteMode()) {
    await runRemoteCommand(command, args);
    return;
  }
  await spec.handler(args);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
