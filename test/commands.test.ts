import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { REPL_COMMANDS, filterCommands } from '../src/commands.js';

describe('REPL_COMMANDS', () => {
  it('lists every built-in command with help text', () => {
    const names = REPL_COMMANDS.map((c) => c.name);
    assert.deepEqual(names, ['/clear', '/session', '/undo', '/yolo', '/exit']);
    for (const c of REPL_COMMANDS) {
      assert.ok(c.name.startsWith('/'), 'command names start with a slash');
      assert.ok(c.help.length > 0, 'every command carries help text');
    }
  });
});

describe('filterCommands', () => {
  it('returns nothing when the input does not start with /', () => {
    assert.deepEqual(filterCommands(''), []);
    assert.deepEqual(filterCommands('hello'), []);
    // a slash mid-line is not a command
    assert.deepEqual(filterCommands('see /clear'), []);
  });

  it('returns every command for a bare /', () => {
    assert.deepEqual(filterCommands('/'), REPL_COMMANDS);
  });

  it('narrows by prefix as the user types', () => {
    assert.deepEqual(filterCommands('/c'), [REPL_COMMANDS[0]]);
    assert.deepEqual(filterCommands('/cl'), [REPL_COMMANDS[0]]);
    assert.deepEqual(filterCommands('/se'), [REPL_COMMANDS[1]]);
    assert.deepEqual(filterCommands('/u'), [REPL_COMMANDS[2]]);
    assert.deepEqual(filterCommands('/y'), [REPL_COMMANDS[3]]);
    assert.deepEqual(filterCommands('/e'), [REPL_COMMANDS[4]]);
  });

  it('keeps the first-word match while arguments follow', () => {
    assert.deepEqual(filterCommands('/session '), [REPL_COMMANDS[1]]);
    assert.deepEqual(filterCommands('/session alpha'), [REPL_COMMANDS[1]]);
  });

  it('returns nothing for an unknown or over-typed prefix', () => {
    assert.deepEqual(filterCommands('/z'), []);
    assert.deepEqual(filterCommands('/clearx'), []);
  });
});