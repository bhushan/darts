export interface Settings {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTurns: number;
  yolo: boolean;
  fresh: boolean;
  /** run this repo's plugins and MCP servers without asking */
  trust: boolean;
  /** estimated context tokens at which older messages are summarized */
  compactAt: number;
  cwd: string;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** the user said no; the tool never ran */
  declined?: boolean;
}

export type ConfirmFn = (action: string, preview: string) => Promise<boolean>;

export interface RunContext {
  settings: Settings;
  confirm: ConfirmFn;
  /** aborts when the user cancels the turn */
  signal?: AbortSignal;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  autoApprove?: boolean;
  /** shown before the tool's name on its line, e.g. '🌐'; default ⚙ */
  icon?: string;
  execute(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult>;
}