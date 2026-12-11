const KEYS: [string, string][] = [
  ["⌘K / Ctrl+K", "search, or jump to a task or view"],
  ["g then i / a / l / b", "go to Inbox / Activity / Backlog / Board"],
  ["g then s / x / p / t", "go to Search / Papercuts / Projects / Stats"],
  ["j / k", "next / previous task in the list, or card on the board"],
  ["h / l", "previous / next column on the board"],
  ["Enter", "open the selected card"],
  ["Esc", "leave a text field, or close what is open"],
  ["?", "show or hide this list"],
  ["p / f", "pass / fail the open task (a fail needs a note)"],
  ["d", "mark the open task done"],
  ["a / e / t", "backlog: send to AI / archive / move to top"],
  ["n", "write a note or comment"],
  ["⌘Enter / Ctrl+Enter", "post the note as a comment"],
  ["m", "move the open task to another status"],
  ["c", "new task"],
];

function col(rows: [string, string][]): string {
  return rows.map(([k, d]) => `<div class="help-row"><kbd>${k}</kbd><span class="desc">${d}</span></div>`).join("");
}

export function renderHelp(): string {
  const half = Math.ceil(KEYS.length / 2);
  return `
    <div class="help-overlay" data-action="close-help">
      <div class="help-panel" data-action="noop" data-role="help-panel" role="dialog" aria-label="Keyboard shortcuts">
        <div class="help-col"><h3>Navigation</h3>${col(KEYS.slice(0, half))}</div>
        <div class="help-col"><h3>Actions</h3>${col(KEYS.slice(half))}</div>
      </div>
    </div>`;
}
