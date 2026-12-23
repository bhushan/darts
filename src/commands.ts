// The REPL's slash commands: one list feeds the help text, the banner and
// the autocomplete hints above the input box.

export interface Command {
  name: string;
  help: string;
}

export const REPL_COMMANDS: Command[] = [
  { name: '/clear', help: 'reset the session (memory + .darts/session.json)' },
  {
    name: '/session',
    help: "list sessions; /session <name> loads or starts one ('default' = the unnamed)",
  },
  { name: '/undo', help: "put back the files the agent's last turn changed (write/edit, not bash)" },
  { name: '/yolo', help: 'toggle confirmation mode' },
  { name: '/exit', help: 'quit (bare exit/quit also work)' },
];

// Hint matching: only a line that *starts* with '/' is a command in the
// making. The first word is matched by prefix, so the hint for '/session'
// stays up while its argument is typed, but '/clearx' matches nothing.
export function filterCommands(input: string): Command[] {
  if (!input.startsWith('/')) return [];
  const word = input.split(/\s+/)[0];
  return REPL_COMMANDS.filter((c) => c.name.startsWith(word));
}