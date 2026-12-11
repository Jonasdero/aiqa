import { migrateFromMarkdown, previewForceMigrate, runDoctor } from "../core/store";

export function runDbCommand(sub: string, flags: Record<string, string | boolean>): void {
  if (sub === "migrate") {
    const force = flags.force === true;
    if (force && flags.yes !== true) {
      const { tasks, events, files } = previewForceMigrate();
      throw new Error(
        `Would delete ${tasks} task(s) and ${events} event(s). Found ${files} task file(s) in Markdown to import. ` +
        "A backup is written first. Re-run with --force --yes to confirm.");
    }
    const counts = migrateFromMarkdown({ force });
    if (counts.backup) console.log(`Backup written to ${counts.backup}`);
    for (const f of counts.skipped ?? []) console.error(`Warning: skipped task file ${f}: missing or invalid id.`);
    console.log(`Migrated ${counts.tasks} task(s) and ${counts.regressions} regression(s) into SQLite.`);
    if (counts.quarantined || counts.resetDone) {
      console.error("Warning: Markdown-only recovery is unverified. Zones, reviews, verification runs, policies and test results are not in the Markdown files.");
    }
    if (counts.quarantined) {
      console.error(`${counts.quarantined} task(s) have no recoverable zone and are in the "recovered" zone. Only wildcard principals can see them. Run \`aiqa zone set <id> --zone <zone>\` for each task.`);
    }
    if (counts.resetDone) {
      console.error(`${counts.resetDone} task(s) declared done without evidence and were reset to backlog. Run the normal pass and done steps again.`);
    }
    return;
  }
  if (sub === "doctor") {
    const res = runDoctor();
    if (res.ok) { console.log("aiqa db doctor: OK"); return; }
    console.error("aiqa db doctor found problems:");
    for (const p of res.problems) console.error(`- ${p}`);
    process.exit(1);
  }
  throw new Error(`Unknown db subcommand: ${sub}`);
}
