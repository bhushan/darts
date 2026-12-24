import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTempDir } from './test-utils.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'src', 'cli.ts');
const tsx = import.meta.resolve('tsx');
const EXPECT = '/usr/bin/expect';

// Piped tests can't see key handling, so this one runs in a real pty.
describe('cli on a terminal', () => {
  it(
    'redraws the input box and shows command hints on each keypress',
    { skip: !existsSync(EXPECT) },
    async () => {
      await withTempDir(async (cwd) => {
        const script = `
          set timeout 15
          set stty_init "rows 30 columns 100"
          spawn $env(T_NODE) --import $env(T_TSX) $env(T_CLI)
          expect -brace { "╰" {} timeout { exit 2 } eof { exit 3 } }
          after 500
          send "/cl"
          expect -brace { -re {/(\\x1b\\[[0-9;]*m)+ cl} {} timeout { exit 4 } eof { exit 5 } }
          send "ear\\r"
          expect -brace { "conversation cleared" {} timeout { exit 6 } eof { exit 7 } }
          send "/exit\\r"
          expect -brace { eof {} timeout { exit 8 } }
        `;
        const child = spawn(EXPECT, ['-c', script], {
          cwd,
          env: {
            ...process.env,
            HOME: cwd,
            TERM: 'xterm-256color',
            LC_ALL: 'en_US.UTF-8',
            OPENAI_API_KEY: 'test-key',
            OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
            T_NODE: process.execPath,
            T_TSX: tsx,
            T_CLI: cliEntry,
          },
        });
        let output = '';
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
        const code = await new Promise((resolve) => child.on('close', resolve));
        assert.equal(code, 0, `expect exited ${code}:\n${JSON.stringify(output)}`);
      });
    },
  );
});

const TMUX = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((p) => existsSync(p));

// One model turn: a tool call, then a final answer.
const LONG_ANSWER =
  "Hi! How can I help you today? Whether it's a code question, debugging, or building something new, I'm ready to assist.";

// call === null: answer every request with LONG_ANSWER, in small pieces.
let screens = 0;

function startToolMock(
  call: { name: string; arguments: string } | null = { name: 'read_file', arguments: '{"path":"hello.txt"}' },
  delay = 0, // ms before each answer ends, to keep a turn running
  think = 0, // ms before each answer starts
  starting = 0, // requests answered with "still starting" first
): Promise<{ url: string; close: () => void; requests: string[] }> {
  const requests: string[] = []; // raw request bodies, newest last
  const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const ch = (delta: unknown, fr: string | null = null) =>
    sse({ choices: [{ index: 0, delta, finish_reason: fr }] });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push(body);
      if (requests.length <= starting) {
        res.writeHead(503, { 'content-type': 'application/json', 'x-should-retry': 'false' });
        res.end(JSON.stringify({ error: { message: 'starting', code: 'model_starting' } }));
        return;
      }
      const { messages } = JSON.parse(body);
      const last = messages.at(-1);
      // an agent started by run_tasks writes the file its prompt names
      const task = /^TASK write (\S+)/.exec(messages.find((m: { role: string }) => m.role === 'user')?.content ?? '')?.[1];
      const next = task ? { name: 'write_file', arguments: JSON.stringify({ path: task, content: 'x\n' }) } : call;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (call === null) {
        const pieces = LONG_ANSWER.match(/.{1,4}/gs) ?? [];
        const body = pieces.map((t) => ch({ role: 'assistant', content: t })).join('');
        setTimeout(() => {
          res.write(body);
          setTimeout(() => res.end(ch({}, 'stop') + 'data: [DONE]\n\n'), delay);
        }, think);
        return;
      }
      let out =
        last.role === 'user'
          ? ch({
              role: 'assistant',
              tool_calls: [
                { index: 0, id: 'c1', type: 'function', function: next },
              ],
            }) + ch({}, 'tool_calls')
          : ch({ role: 'assistant', content: task ? 'task finished' : 'Done.' }) + ch({}, 'stop');
      out += 'data: [DONE]\n\n';
      res.end(out);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, close: () => server.close(), requests });
    });
  });
}

describe('cli screen (tmux)', () => {
  // Runs darts in a 100x30 tmux pane against the mock; `drive` types into it.
  async function onScreen(
    call: { name: string; arguments: string } | null | undefined,
    drive: (
      keys: (text: string) => void,
      waitFor: (text: string | RegExp) => Promise<string>,
      inBox: () => void,
      press: (...args: string[]) => void,
      requests: string[],
      tmux: (...args: string[]) => string,
    ) => Promise<void>,
    columns = 100,
    opts: { delay?: number; think?: number; runs?: number; starting?: number } = {},
  ): Promise<void> {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'hello.txt'), 'hello world\n');
      const mock = await startToolMock(call, opts.delay, opts.think, opts.starting);
      // a server of its own: the last one may still be shutting down
      const sock = `darts-test-${process.pid}-${++screens}`;
      const tmux = (...args: string[]) => execFileSync(TMUX!, ['-L', sock, ...args], { encoding: 'utf8' });
      const env = `env HOME=${cwd} TERM=xterm-256color LANG=en_US.UTF-8 OPENAI_API_KEY=k OPENAI_BASE_URL=${mock.url} AGENT_MODEL=mock`;
      try {
        tmux('new-session', '-d', '-s', 't', '-x', String(columns), '-y', '30', '-c', cwd,
          `${Array(opts.runs ?? 1).fill(`${env} ${process.execPath} --import ${tsx} ${cliEntry}`).join('; ')}; sleep 30`);
        // a RegExp can tell a real prompt from the echoed command line
        const waitFor = async (text: string | RegExp): Promise<string> => {
          let screen = '';
          for (let i = 0; i < 100; i++) {
            screen = tmux('capture-pane', '-p', '-t', 't');
            if (typeof text === 'string' ? screen.includes(text) : text.test(screen)) return screen;
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.fail(`never saw ${JSON.stringify(text)}:\n${screen}`);
        };
        await waitFor('╰');
        const keys = (text: string) => {
          tmux('send-keys', '-t', 't', '-l', text);
          tmux('send-keys', '-t', 't', 'Enter');
        };
        // the cursor sits on the box's input row, right after the prompt
        const inBox = () => {
          const screen = tmux('capture-pane', '-p', '-t', 't').split('\n');
          const [x, y] = tmux('display', '-p', '-t', 't', '#{cursor_x},#{cursor_y}').trim().split(',').map(Number);
          assert.match(screen[y] ?? '', /^│ ❯/, `cursor at ${x},${y}:\n${screen.join('\n')}`);
          assert.equal(x, 4, `cursor at ${x},${y}:\n${screen.join('\n')}`);
        };
        const press = (...args: string[]) => void tmux('send-keys', '-t', 't', ...args);
        await drive(keys, waitFor, inBox, press, mock.requests, tmux);
      } finally {
        try { tmux('kill-server'); } catch { /* already gone */ }
        mock.close();
      }
    });
  }

  it('/yolo typed mid-turn flips the status bar at once instead of queuing', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor) => {
      keys('hi');
      await waitFor(/· confirm ·/);
      keys('/yolo');
      await waitFor(/· yolo ·/);
      const screen = await waitFor('yolo on:'); // drawn just after the bar
      assert.ok(!screen.includes('ready to assist'), `the turn had already ended:\n${screen}`);
      assert.doesNotMatch(screen, /queued: \/yolo/, screen);
      keys('/yolo');
      await waitFor(/· confirm ·/);
      await waitFor('ready to assist');
    }, 100, { delay: 4000 });
  });

  it('asks the user to wait while the model server starts', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor) => {
      keys('hi');
      const waiting = await waitFor(/the model server is starting, please wait/);
      assert.doesNotMatch(waiting, /thinking/);
      assert.doesNotMatch(await waitFor('ready to assist'), /server is starting/);
    }, 100, { starting: 1 });
  });

  it('/yolo typed while darts is thinking keeps its message', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor) => {
      keys('hi');
      await waitFor(/thinking/i);
      keys('/yolo');
      await waitFor('yolo on:');
      assert.match(await waitFor('ready to assist'), /yolo on:/);
    }, 100, { think: 2500 });
  });

  it('draws a finished tool line once, with ✅', { skip: !TMUX }, async () => {
    await onScreen(undefined, async (keys, waitFor) => {
      keys('read it');
      const screen = await waitFor('Done.');
      const toolLines = screen.split('\n').filter((l) => l.includes('read_file'));
      assert.deepEqual(toolLines.map((l) => l.trimEnd()), ['✅ 📄 read_file hello.txt'], screen);
    });
  });

  const EDIT = { name: 'edit_file', arguments: JSON.stringify({ path: 'hello.txt', old_string: 'hello', new_string: 'hi' }) };
  const pause = (ms = 300) => new Promise((r) => setTimeout(r, ms));

  it('y answers the Yes/No toggle at once and the answer stays on its line', { skip: !TMUX }, async () => {
    await onScreen(EDIT, async (keys, waitFor, _inBox, press) => {
      keys('change it');
      await waitFor(/❯ No/);
      await pause(500); // a new question ignores keys at first
      press('y');
      const screen = await waitFor('Done.');
      const lines = screen.split('\n').map((l) => l.trimEnd());
      const at = lines.findIndex((l) => l.startsWith('Run?'));
      assert.equal(lines[at], 'Run? Yes', screen);
      assert.equal(lines[at + 1], 'Done.', screen);
    });
  });

  it('ignores a key pressed as the question appears', { skip: !TMUX }, async () => {
    await onScreen(EDIT, async (keys, waitFor, _inBox, press) => {
      keys('change it');
      for (let i = 0; i < 3; i++) press('y'); // typed before anything was asked
      await waitFor(/❯ No/);
      press('y');
      await pause(500);
      assert.doesNotMatch(await waitFor('╰'), /Run\? Yes$/m);
      press('n');
      assert.match(await waitFor('Done.'), /^Run\? No$/m);
    });
  });

  it('a declined tool line gets ❌ instead of ✅', { skip: !TMUX }, async () => {
    await onScreen(EDIT, async (keys, waitFor, _inBox, press) => {
      keys('change it');
      await waitFor(/❯ No/);
      await pause(500); // a new question ignores keys at first
      press('n');
      const screen = await waitFor('Done.');
      const toolLines = screen.split('\n').filter((l) => / edit_file /.test(l));
      assert.deepEqual(toolLines.map((l) => l.trimEnd()), ['❌ ✏️ edit_file hello.txt'], screen);
    });
  });

  const TASKS = { name: 'run_tasks', arguments: JSON.stringify({ tasks: [
    { name: 'one', prompt: 'TASK write one.txt' }, { name: 'two', prompt: 'TASK write two.txt' }] }) };

  it('tasks ask one at a time, say who they are, and keep the screen tidy', { skip: !TMUX }, async () => {
    await onScreen(TASKS, async (keys, waitFor, inBox, press) => {
      keys('do both');
      const first = await waitFor(/❯ No/);
      await pause(500); // a new question ignores keys at first
      assert.equal(first.match(/❯ No/g)?.length, 1, first);
      assert.match(first, /^(one|two) · write_file: /m, first);
      press('y');
      const second = await waitFor(/Run\? Yes[\s\S]*❯ No/);
      await pause(500); // a new question ignores keys at first
      press('n');
      const screen = await waitFor(/^Done\.$/m);
      assert.match(second + screen, /one · write_file/);
      assert.match(second + screen, /two · write_file/);
      assert.match(screen, /^✅ 🧵 run_tasks one, two$/m, screen);
      for (const name of ['one', 'two']) {
        assert.match(screen, new RegExp(`^  ● ${name}  📝 write_file ${name}\\.txt$`, 'm'), screen);
        assert.match(screen, new RegExp(`^  ● ${name}  ✅ task finished$`, 'm'), screen);
      }
      assert.equal(screen.match(/run_tasks/g)?.length, 1, screen);
      await pause();
      inBox();
    });
  });

  it('the toggle starts on No; arrows move it and enter picks', { skip: !TMUX }, async () => {
    await onScreen(EDIT, async (keys, waitFor, _inBox, press) => {
      keys('change it');
      let screen = await waitFor(/Run\? +Yes +❯ No/);
      await pause(500); // a new question ignores keys at first
      press('Left');
      screen = await waitFor(/Run\? ❯ Yes +No/);
      press('Right');
      screen = await waitFor(/Run\? +Yes +❯ No/);
      press('Enter');
      screen = await waitFor('Done.');
      assert.match(screen, /^Run\? No$/m, screen);
    });
  });

  it('typing during the toggle never answers it or lands in the box', { skip: !TMUX }, async () => {
    await onScreen(EDIT, async (keys, waitFor, inBox, press) => {
      keys('change it');
      await waitFor(/❯ No/);
      await pause(500); // a new question ignores keys at first
      press('-l', 'also');
      await pause();
      let screen = await waitFor('╰');
      assert.doesNotMatch(screen, /also/, screen);
      assert.match(screen, /❯ No/, screen); // still waiting
      press('n');
      screen = await waitFor('Done.');
      assert.match(screen, /^Run\? No$/m, screen);
      await pause();
      inBox();
    });
  });

  it('a tool line keeps its row when the confirmation scrolls the screen', { skip: !TMUX }, async () => {
    await onScreen(EDIT, async (keys, waitFor, _inBox, press) => {
      keys('!seq 1 40');
      await waitFor(/^40$/m);
      await waitFor('╰');
      keys('change it');
      await waitFor(/❯ No/);
      await pause(500); // a new question ignores keys at first
      press('y');
      const screen = await waitFor('Done.');
      const toolLines = screen.split('\n').filter((l) => / edit_file /.test(l));
      assert.deepEqual(toolLines.map((l) => l.trimEnd()), ['✅ ✏️ edit_file hello.txt'], screen);
      assert.match(screen, /^edit_file: hello\.txt$/m, screen);
    });
  });

  it('redraws the screen at the new size after a resize', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, inBox, _press, _requests, tmux) => {
      keys('hi');
      await waitFor('assist.');
      await pause();
      for (const [x, y] of [[60, 20], [120, 34], [45, 16]]) {
        tmux('resize-window', '-t', 't', '-x', String(x), '-y', String(y));
        await pause(500);
        const screen = await waitFor('╰');
        const lines = screen.split('\n');
        const top = lines.findIndex((l) => l.startsWith('╭'));
        assert.equal([...lines[top]].length, x, screen);
        assert.equal([...lines[top + 2]].length, x, screen);
        assert.match(lines[top + 2], /^╰─+╯$/, screen);
        // no piece of an older, wider box is left anywhere
        assert.equal(lines.filter((l) => /[╭╰╮╯]/.test(l)).length, 2, screen);
        assert.match(screen, /assist\.$/m, screen);
        inBox();
      }
      keys('again'); // still works at the new size
      await waitFor(/❯ again/);
    });
  });

  it('keeps the cursor in the input box, also after a wrapped answer', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, inBox) => {
      inBox();
      keys('hi');
      await waitFor('assist.');
      await new Promise((r) => setTimeout(r, 300));
      inBox();
      keys('/session');
      await waitFor('sessions');
      await new Promise((r) => setTimeout(r, 300));
      inBox();
    }, 52);
  });

  it('ctrl-c clears the input box and never quits at the prompt', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, inBox, press) => {
      press('-l', 'half typed');
      await waitFor('❯ half typed');
      press('C-c');
      await new Promise((r) => setTimeout(r, 300));
      let screen = await waitFor('╰');
      assert.doesNotMatch(screen, /half typed/, screen);
      inBox();
      press('C-c'); // on an empty box too: darts stays up
      await new Promise((r) => setTimeout(r, 300));
      keys('hi');
      screen = await waitFor('assist.');
      inBox();
    });
  });

  it('!command runs in the terminal and takes typed input', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, inBox) => {
      keys("!printf 'name? '; read x; echo got-$x");
      await waitFor(/^name\?$/m);
      keys('bob');
      await waitFor('got-bob');
      await waitFor('╰');
      await new Promise((r) => setTimeout(r, 300));
      inBox();
      keys('hi'); // the REPL works again afterwards
      await waitFor('assist.');
    });
  });

  it('!command can read hidden input, like a sudo password', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, inBox, _press, requests) => {
      keys("!stty -echo; printf 'Password:'; read p; stty echo; echo; echo len-${#p}");
      await waitFor(/^Password:/m);
      keys('hunter22');
      const screen = await waitFor('len-8');
      assert.doesNotMatch(screen, /hunter22/, screen);
      await waitFor('╰');
      await new Promise((r) => setTimeout(r, 300));
      inBox();
      keys('hi');
      await waitFor('assist.');
      const sent = requests.at(-1) ?? '';
      assert.match(sent, /len-8/, sent);
      assert.doesNotMatch(sent, /hunter22/, sent);
    });
  });

  it('ctrl-c stops a !command without quitting darts', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, inBox, press) => {
      keys('!echo started; sleep 30');
      await waitFor(/^started$/m);
      press('C-c');
      await waitFor(/^exit \d+$/m); // the code depends on the shell and script(1)
      await new Promise((r) => setTimeout(r, 300));
      inBox();
      keys('hi');
      await waitFor('assist.');
    });
  });

  it('/yolo says whether it is on or off', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor) => {
      keys('/yolo');
      await waitFor('yolo on');
      keys('/yolo');
      await waitFor('yolo off');
    });
  });

  it('command hints never erase the last lines of the transcript', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, _inBox, press) => {
      keys('!seq 1 40');
      await waitFor(/^40$/m); // the output, not the 40 in the typed command
      await waitFor('╰');
      press('-l', '/');
      const shown = await waitFor('/session');
      assert.match(shown, /^│ \/ +│$/m, shown); // / takes the prompt's place
      press('BSpace');
      await new Promise((r) => setTimeout(r, 300));
      const screen = await waitFor('╰');
      for (const n of ['38', '39', '40']) assert.match(screen, new RegExp(`^${n}$`, 'm'), screen);
    });
  });

  it('!command output reaches the model with its exit code', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, _inBox, _press, requests) => {
      keys("!printf '\\033[31mred-marker\\033[0m\\n'; exit 3");
      await waitFor(/^exit 3$/m);
      await waitFor('╰');
      keys('what happened?');
      await waitFor('assist.');
      const messages = JSON.parse(requests.at(-1) ?? '{}').messages as { role: string; content: string }[];
      const note = messages.find((m) => m.role === 'user' && m.content.includes('red-marker'));
      assert.ok(note, JSON.stringify(messages));
      assert.match(note.content, /exit code 3/);
      assert.doesNotMatch(note.content, /\x1b/); // colours stripped
      assert.equal(messages.at(-1)?.content, 'what happened?');
    });
  });

  it('the input box turns red while the line starts with !', { skip: !TMUX }, async () => {
    await onScreen(null, async (_keys, waitFor, inBox, press) => {
      press('-l', '!ls');
      let screen = await waitFor('shell command');
      const top = screen.split('\n').find((l) => l.includes('shell command')) ?? '';
      assert.match(top, /^╭/, screen);
      assert.match(screen, /^│ ! ls +│$/m, screen); // ! takes the prompt's place
      press('BSpace', 'BSpace');
      press('BSpace');
      await new Promise((r) => setTimeout(r, 300));
      screen = await waitFor('╰');
      assert.doesNotMatch(screen, /shell command/, screen);
      inBox();
    });
  });

  it('shows a message typed mid-turn above the box until it runs', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor) => {
      keys('first'); // its answer takes 2.5s to end
      await waitFor(/^❯ first$/m);
      keys('second one');
      let screen = await waitFor(/^ +queued: second one$/m);
      const lines = screen.split('\n');
      const at = lines.findIndex((l) => /queued: second one/.test(l));
      assert.match(lines[at + 1], /esc: interrupt and send now/, screen);
      assert.match(lines[at + 2], /^╭/, screen); // right above the box
      screen = await waitFor(/^❯ second one$/m);
      await new Promise((r) => setTimeout(r, 300));
      screen = await waitFor('╰');
      assert.doesNotMatch(screen, /queued:/, screen);
    }, 100, { delay: 2500 });
  });

  it('esc interrupts a turn and sends the queued messages next, as one', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, _inBox, press, requests) => {
      keys('first'); // its answer takes 2.5s to end
      await waitFor(/^❯ first$/m);
      keys('second one');
      keys('third');
      await waitFor(/^ +queued: third$/m);
      press('Escape');
      await waitFor(/^\[interrupted\]$/m);
      await waitFor(/^❯ second one\n❯ third$/m);
      // one request for the steer, which sees the interrupted turn before it
      const deadline = Date.now() + 5000;
      while (requests.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.equal(requests.length, 2);
      const messages = JSON.parse(requests[1]).messages as { role: string; content: string }[];
      assert.deepEqual(messages.slice(1).map((m) => m.role), ['user', 'assistant', 'user']);
      assert.match(messages[2].content, /\[interrupted by the user\]$/);
      assert.equal(messages[3].content, 'second one\nthird');
    }, 100, { delay: 2500 });
  });

  it('up arrow brings back messages from an earlier run', { skip: !TMUX }, async () => {
    await onScreen(null, async (keys, waitFor, inBox, press) => {
      keys('remember me');
      await waitFor('assist.');
      keys('/exit');
      await waitFor(/^│ ❯ +│$/m); // the second run's empty box
      await new Promise((r) => setTimeout(r, 500));
      press('Up');
      await waitFor(/^│ \/ exit +│$/m);
      press('Up');
      await waitFor(/^│ ❯ remember me +│$/m);
      press('Down', 'Down');
      await waitFor(/^│ ❯ +│$/m);
      inBox();
    }, 100, { runs: 2 });
  });
});
