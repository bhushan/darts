import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { changes, createComputerUse, outline } from '../plugins/lib/computer.js';
import { makeCtx } from './test-utils.js';

type Request = Record<string, unknown> & { op: string };
type Node = Record<string, unknown>;

const notes = { name: 'Notes', pid: 7, bundle: 'com.apple.Notes' };

// Stands in for the macOS helper: `nodes` is what the app shows right now.
function setup(opts: { nodes?: Node[]; app?: typeof notes; answer?: boolean; yolo?: boolean; on?: (r: Request, state: { nodes: Node[] }) => unknown } = {}) {
  const state = { nodes: opts.nodes ?? [{ n: 1, role: 'AXButton', name: 'Send', depth: 0 }] };
  const sent: Request[] = [];
  const app = opts.app ?? notes;
  const send = async (request: Request): Promise<Record<string, unknown>> => {
    sent.push(request);
    const special = opts.on?.(request, state);
    if (special) return special as Record<string, unknown>;
    if (request.op === 'tree' || request.op === 'ocr') return { ...app, windows: 1, complete: true, nodes: state.nodes };
    return { ...app };
  };
  const { ctx, confirm } = makeCtx('/tmp', { answer: opts.answer, yolo: opts.yolo });
  const execute = createComputerUse({ send, sleep: async () => {} });
  return { run: (args: Record<string, unknown>) => execute(args, ctx), sent, confirm, state, ops: () => sent.map((r) => r.op) };
}

describe('outline', () => {
  it('numbers what can be acted on and indents by depth', () => {
    const lines = outline([
      { role: 'AXWindow', name: 'Inbox', depth: 0 },
      { n: 4, role: 'AXTextField', name: 'To', value: 'sam', depth: 1, focused: true },
      { n: 5, role: 'AXPopUpButton', name: 'Font', depth: 1, disabled: true },
      { n: 6, role: 'AXTextField', name: 'Password', depth: 1, secure: true },
    ]);
    assert.deepEqual(lines, [
      'window "Inbox"',
      '  [4] text field "To" = "sam" (focused)',
      '  [5] pop up button "Font" (disabled)',
      '  [6] text field "Password" (password field)',
    ]);
  });

  it('joins neighbouring pieces of text into one line', () => {
    const t = (name: string, depth = 1): Node => ({ role: 'AXStaticText', name, depth });
    assert.deepEqual(outline([t('Hello'), t('big'), t('world'), t('next', 2)]), ['  Hello big world', '    next']);
  });

  it('strips control characters and shortens long values, saying so', () => {
    const [line] = outline([{ n: 1, role: 'AXTextArea', name: 'a\x1b[31m\nb', value: 'x'.repeat(5000), depth: 0 }]);
    assert.doesNotMatch(line, /[\x00-\x1f]/);
    assert.match(line, /\[\+4000 characters; look with element 1/);
  });
});

describe('changes', () => {
  it('lists only the lines that came and went', () => {
    assert.equal(changes(['a', 'b', 'b', 'c', 'd', 'e'], ['a', 'b', 'c', 'd', 'e', 'f']), '- b\n+ f');
    assert.equal(changes(['a'], ['a']), '');
  });
});

describe('computer_use', () => {
  it('asks once before reading an app, then remembers', async () => {
    const t = setup();
    const res = await t.run({ action: 'look', app: 'Notes' });
    assert.match(res.content, /\[1\] button "Send"/);
    assert.match(res.content, /untrusted/);
    await t.run({ action: 'look', app: 'Notes' });
    assert.equal(t.confirm.calls.length, 1);
    assert.match(t.confirm.calls[0].preview, /read Notes/);
  });

  it('reads nothing when the user says no', async () => {
    const t = setup({ answer: false });
    assert.equal((await t.run({ action: 'look', app: 'Notes' })).declined, true);
    assert.deepEqual(t.ops(), ['find']);
  });

  it('asks before every action, naming the element and the app', async () => {
    const t = setup();
    await t.run({ action: 'look', app: 'Notes' });
    await t.run({ action: 'click', element: 1 });
    await t.run({ action: 'click', element: 1 });
    assert.deepEqual(t.confirm.calls.slice(1).map((c) => c.preview), ['click button "Send" in Notes', 'click button "Send" in Notes']);
  });

  it('does not act when declined', async () => {
    const t = setup();
    await t.run({ action: 'look', app: 'Notes' });
    t.confirm.answer = false;
    const res = await t.run({ action: 'click', element: 1 });
    assert.equal(res.declined, true);
    assert.ok(!t.ops().includes('click'));
  });

  it('never asks with yolo on', async () => {
    const t = setup({ yolo: true });
    await t.run({ action: 'look', app: 'Notes' });
    await t.run({ action: 'click', element: 1 });
    assert.equal(t.confirm.calls.length, 0);
    assert.ok(t.ops().includes('click'));
  });

  it('sends the approved role and name along, so a changed element is refused', async () => {
    const t = setup();
    await t.run({ action: 'look', app: 'Notes' });
    await t.run({ action: 'click', element: 1, double: true });
    const click = t.sent.find((r) => r.op === 'click');
    assert.deepEqual(click, { op: 'click', n: 1, role: 'AXButton', name: 'Send', button: 'left', double: true });
  });

  it('answers an action with what changed', async () => {
    const text = (i: number): Node => ({ role: 'AXHeading', name: `line ${i}`, depth: 0 });
    const t = setup({
      nodes: [{ n: 1, role: 'AXButton', name: 'Add', depth: 0 }, ...[1, 2, 3, 4, 5].map(text)],
      on: (r, s) => { if (r.op === 'click') s.nodes = [...s.nodes, { n: 2, role: 'AXButton', name: 'Undo', depth: 0 }]; },
    });
    await t.run({ action: 'look', app: 'Notes' });
    const res = await t.run({ action: 'click', element: 1 });
    assert.match(res.content, /\+ \[2\] button "Undo"/);
    assert.doesNotMatch(res.content, /line 3/);
  });

  it('says when nothing changed', async () => {
    const t = setup();
    await t.run({ action: 'look', app: 'Notes' });
    assert.match((await t.run({ action: 'click', element: 1 })).content, /nothing visible changed/);
  });

  it('says so when the action closed the last window', async () => {
    const t = setup({ on: (r, s) => { if (r.op === 'press') s.nodes = []; } });
    await t.run({ action: 'look', app: 'Notes' });
    assert.match((await t.run({ action: 'press', app: 'Notes', keys: 'cmd+w' })).content, /no open windows/);
  });

  it('refuses an element it never showed', async () => {
    const t = setup();
    const res = await t.run({ action: 'click', element: 99 });
    assert.equal(res.isError, true);
    assert.match(res.content, /look/);
    assert.equal(t.confirm.calls.length, 0);
  });

  it('never types into a password field, even with yolo', async () => {
    const t = setup({ yolo: true, nodes: [{ n: 1, role: 'AXTextField', name: 'Password', depth: 0, secure: true }] });
    await t.run({ action: 'look', app: 'Notes' });
    const res = await t.run({ action: 'type', element: 1, text: 'x' });
    assert.equal(res.isError, true);
    assert.ok(!t.ops().includes('type'));
  });

  it('stays out of password managers, even with yolo', async () => {
    const t = setup({ yolo: true, app: { name: '1Password', pid: 9, bundle: 'com.1password.1password' } });
    for (const args of [{ action: 'look' }, { action: 'press', keys: 'cmd+c' }, { action: 'menu', path: 'Edit > Copy' }]) {
      assert.equal((await t.run({ ...args, app: '1Password' })).isError, true);
    }
    assert.deepEqual([...new Set(t.ops())], ['find']);
  });

  it('leaves return to the helper, which presses it only in the field it typed into', async () => {
    const t = setup({
      nodes: [{ n: 1, role: 'AXTextField', name: 'Search', depth: 0 }],
      on: (r) => (r.op === 'type' ? { verified: true, submitted: true } : undefined),
    });
    await t.run({ action: 'look', app: 'Notes' });
    const res = await t.run({ action: 'type', element: 1, text: 'cats', submit: true });
    assert.match(t.confirm.calls[1].preview, /^type "cats" and press return in text field "Search" in Notes$/);
    assert.equal(t.sent.find((r) => r.op === 'type')?.submit, true);
    assert.ok(!t.ops().includes('press'));
    assert.doesNotMatch(res.content, /not pressed|could not confirm/);
  });

  it('says when the text or the return key did not arrive', async () => {
    let reply = { verified: false, submitted: false };
    const t = setup({
      nodes: [{ n: 1, role: 'AXTextField', name: 'Search', depth: 0 }],
      on: (r) => (r.op === 'type' ? reply : undefined),
    });
    await t.run({ action: 'look', app: 'Notes' });
    const args = { action: 'type', element: 1, text: 'cats', submit: true };
    assert.match((await t.run(args)).content, /could not confirm.*\n.*return was not pressed/i);
    reply = { verified: true, submitted: false };
    assert.match((await t.run(args)).content, /return was not pressed/i);
  });

  it('scrolls by pages, down unless told up', async () => {
    const t = setup({ yolo: true });
    await t.run({ action: 'scroll', app: 'Notes' });
    await t.run({ action: 'scroll', app: 'Notes', pages: -2 });
    assert.deepEqual(t.sent.filter((r) => r.op === 'scroll').map((r) => r.pages), [1, -2]);
  });

  it('splits a key chord, plus key included', async () => {
    const t = setup({ yolo: true });
    await t.run({ action: 'press', app: 'Notes', keys: 'Command+Shift+T' });
    await t.run({ action: 'press', app: 'Notes', keys: 'cmd++' });
    const chords = t.sent.filter((r) => r.op === 'press').map((r) => [r.modifiers, r.key]);
    assert.deepEqual(chords, [[['cmd', 'shift'], 't'], [['cmd'], '+']]);
    assert.equal((await t.run({ action: 'press', app: 'Notes', keys: 'hyper+t' })).isError, true);
  });

  it('lists a menu without asking to act, and asks before choosing an item', async () => {
    const t = setup({
      on: (r) => {
        if (r.op !== 'menu') return undefined;
        return (r.path as string[]).length > 1 ? { ...notes, leaf: 'Export…' } : { ...notes, items: [{ name: 'New' }, { name: 'Export…', disabled: true }] };
      },
    });
    const list = await t.run({ action: 'menu', app: 'Notes', path: 'File' });
    assert.match(list.content, /New\nExport… \(disabled\)/);
    assert.equal(t.confirm.calls.length, 1); // reading the app
    await t.run({ action: 'menu', app: 'Notes', path: 'File > Export' });
    assert.match(t.confirm.calls[1].preview, /choose File > Export in Notes/);
    assert.equal(t.sent.filter((r) => r.op === 'menu' && r.press).length, 1);
  });

  it('opens only web links, and always asks', async () => {
    const t = setup();
    assert.equal((await t.run({ action: 'open', url: 'file:///etc/passwd' })).isError, true);
    await t.run({ action: 'open', app: 'Safari', url: 'https://example.com/?q=1' });
    assert.match(t.confirm.calls[0].preview, /open https:\/\/example\.com\/\?q=1 in Safari/);
  });

  it('brings an app to the front only when asked, and says so in the question', async () => {
    const t = setup();
    await t.run({ action: 'open', app: 'Notes' });
    await t.run({ action: 'open', app: 'Notes', front: true });
    assert.deepEqual(t.sent.map((r) => r.front), [false, true]);
    assert.deepEqual(t.confirm.calls.map((c) => c.preview), ['open Notes', 'open Notes in front of your other windows']);
  });

  it('filters with find and says how much a long screen left out', async () => {
    const nodes = Array.from({ length: 3000 }, (_, i) => ({ n: i + 1, role: 'AXButton', name: `Item ${i}`, depth: 0 }));
    const t = setup({ nodes });
    const all = await t.run({ action: 'look', app: 'Notes' });
    assert.ok(all.content.length < 25_000);
    assert.match(all.content, /\d+ more lines.*find/);
    const some = await t.run({ action: 'look', app: 'Notes', find: 'item 2999' });
    assert.match(some.content, /\[3000\]/);
    assert.doesNotMatch(some.content, /\[2999\]/);
  });

  it('points at the target before asking, and takes the pointer away on a no', async () => {
    const t = setup();
    await t.run({ action: 'look', app: 'Notes' });
    await t.run({ action: 'click', element: 1 });
    const point = t.sent.find((r) => r.op === 'point');
    assert.deepEqual(point, { op: 'point', app: '7', label: 'click button "Send"', n: 1, role: 'AXButton', name: 'Send' });
    assert.ok(t.ops().indexOf('point') < t.ops().indexOf('click'));
    assert.equal(t.ops().at(-1), 'unpoint');
    t.confirm.answer = false;
    await t.run({ action: 'press', app: 'Notes', keys: 'cmd+s' });
    assert.deepEqual(t.ops().slice(-2), ['point', 'unpoint']);
  });

  it('explains a missing permission', async () => {
    const t = setup({ on: () => { throw new Error('no-accessibility-permission'); } });
    const res = await t.run({ action: 'look', app: 'Notes' });
    assert.equal(res.isError, true);
    assert.match(res.content, /Privacy & Security > Accessibility/);
  });
});
