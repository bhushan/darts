import { setTimeout as sleep } from 'node:timers/promises';
import { createComputerUse } from './lib/computer.js';
import { send } from './lib/mac-helper.js';

/** @type {import('../src/types.js').ToolDef} */
export default {
  name: 'computer_use',
  icon: '👆',
  description: `Read and operate any macOS app, browsers included, in the background, with the user's own windows and sign-ins. Prefer another tool when one can do the job (web_fetch for a public page, bash for files and commands).
look shows a window as text, with a [number] on everything you can act on; web pages come whole, not just the visible part. click and type take that number as element. Each action answers with what changed, so look again only when you need more.
Actions: apps (what is running); open (app and/or url; front: true only if the app must be in front); look (app; find to filter, element for one element's full text, ocr: true if an app shows nothing); click (element; double, right); type (element, text, added at the end; replace, submit); press (app, keys; no system-wide shortcuts); scroll (app or element, pages); menu (app, path like "File > Export"; a partial path lists the items).
Never send, buy, delete or post anything the user did not ask for.`,
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['apps', 'open', 'look', 'click', 'type', 'press', 'scroll', 'menu'] },
      app: { type: 'string', description: 'App name, e.g. "Google Chrome".' },
      element: { type: 'number', description: 'A [number] from look.' },
      url: { type: 'string', description: 'open: an http(s) address.' },
      front: { type: 'boolean' },
      find: { type: 'string', description: 'look: only lines containing this text.' },
      ocr: { type: 'boolean', description: 'look: read the front window from a picture.' },
      text: { type: 'string', description: 'type: the text.' },
      replace: { type: 'boolean', description: 'type: replace what is there instead of adding to it.' },
      submit: { type: 'boolean', description: 'type: press return afterwards.' },
      double: { type: 'boolean' },
      right: { type: 'boolean' },
      keys: { type: 'string', description: 'press: e.g. "cmd+s", "return", "down".' },
      pages: { type: 'number', description: 'scroll: pages down, negative for up (default 1).' },
      path: { type: 'string', description: 'menu: e.g. "File > Export".' },
    },
    required: ['action'],
  },
  // asks for itself: once to read an app, and before every action
  autoApprove: true,
  execute: createComputerUse({ send, sleep }),
};
