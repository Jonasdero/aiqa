// A task body's title lives in its `# <title>` line. Split into its own zero-dependency module
// (rather than living in core/task.ts, which pulls in node:fs/node:path transitively) so the
// browser UI bundle (src/server/build.ts, target: "browser") can import the exact same
// implementation as the server-side core/store.ts and server/api.ts without dragging node-only
// modules into the client bundle.
export function titleOf(body: string): string {
  const m = body.match(/^#\s+(.+)$/m);
  return m ? m[1] : "(untitled)";
}
