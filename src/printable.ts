// Text from a model, a file or a window goes to the terminal, where control
// characters could move the cursor, erase a line or write to the clipboard,
// and invisible ones could reorder what a question says. They are replaced
// visibly; new lines and tabs stay.
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

export function printable(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(UNSAFE, '\ufffd');
}

/** For names and paths: nothing in them may start a new line either. */
export const oneLine = (s: string): string => printable(s).replace(/\s+/g, ' ');

/** A question's text: blank space must not push its start off the screen, and added lines must not pass for darts' own. */
export const question = (s: string): string =>
  printable(s).replace(/\n\s*\n/g, '\n').replace(/[^\S\n]{20,}/g, (m) => ` [${m.length} spaces] `).trimEnd().replace(/\n/g, '\n  │ ');
