// An example plugin for darts. Copy it into your project's plugins/ folder:
// any .ts / .mts / .js / .mjs file directly in there is loaded at startup
// (subfolders, like this one, are not).
//
// Default-export a tool, or an array of tools. name, description, and
// execute are required; parameters may be omitted (an empty schema is
// filled in). Set autoApprove: true to skip the y/N confirmation, and
// icon to show something other than ⚙ on the tool's line.
//
// .ts plugins need a TS runtime (npm start runs via tsx); the built `darts`
// runs plain node, so .js / .mjs is the portable plugin format.

export default {
  name: 'now',
  description: 'Return the current date and time in UTC (ISO 8601).',
  parameters: {
    type: 'object',
    properties: {},
  },
  autoApprove: true,
  icon: '🕐',
  async execute() {
    return { content: new Date().toISOString() };
  },
};