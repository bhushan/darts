import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanOutput, scriptCommand, shellNote } from '../src/shell.js';

describe('scriptCommand', () => {
  it('uses BSD script on macOS: log file, then the command', () => {
    assert.deepEqual(scriptCommand('darwin', '/t/log', '/bin/zsh', 'ls -la'), {
      file: 'script',
      args: ['-q', '/t/log', '/bin/zsh', '-c', 'ls -la'],
    });
  });

  it('uses util-linux script on Linux, passing the exit code through', () => {
    assert.deepEqual(scriptCommand('linux', '/t/log', '/bin/bash', 'ls'), {
      file: 'script',
      args: ['-q', '-e', '-c', 'ls', '/t/log'],
    });
  });

  it('has no recipe elsewhere', () => {
    assert.equal(scriptCommand('win32', '/t/log', 'cmd', 'dir'), null);
  });
});

describe('cleanOutput', () => {
  it('drops colours, other escapes and CRLF line ends', () => {
    assert.equal(cleanOutput('\x1b[32mgreen\x1b[0m\r\n\x1b]0;title\x07ok\r\n'), 'green\nok');
  });

  it('keeps only the last state of a line redrawn with carriage returns', () => {
    assert.equal(cleanOutput('10%\r50%\r100%\r\ndone\r\n'), '100%\ndone');
  });

  it('applies backspaces', () => {
    assert.equal(cleanOutput('abx\bc\n'), 'abc');
  });

  it('trims trailing blank lines and spaces', () => {
    assert.equal(cleanOutput('a  \n\n\n'), 'a');
  });
});

describe('shellNote', () => {
  it('tells the model what was run, the exit code and the output', () => {
    const note = shellNote('npm test', 1, '2 failing');
    assert.match(note, /npm test/);
    assert.match(note, /exit code 1/);
    assert.match(note, /2 failing/);
  });

  it('says when there was no output', () => {
    assert.match(shellNote('true', 0, ''), /no output/);
  });

  it('keeps the end of long output and says how much was cut', () => {
    const out = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
    const note = shellNote('big', 0, out, 1000);
    assert.ok(note.length < 1300, String(note.length));
    assert.match(note, /line 4999/);
    assert.doesNotMatch(note, /line 0\n/);
    assert.match(note, /first \d+ characters cut/);
  });
});
