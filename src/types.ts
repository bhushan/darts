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

/** A file for output too long to keep in the conversation. */
export interface OutputFile {
  write(chunk: string): void;
  /** the path relative to cwd, or null if it could not be written */
  close(): Promise<string | null>;
}

export interface RunContext {
  settings: Settings;
  confirm: ConfirmFn;
  /** aborts when the user cancels the turn */
  signal?: AbortSignal;
  /** called with a file's absolute path right before a tool changes it, for /undo */
  checkpoint?: (file: string) => Promise<void>;
  /** opens a file under .darts/outputs/ for output too long to return */
  openOutput?: () => OutputFile;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  autoApprove?: boolean;
  /**
   * Safe to run alongside other such calls: read-only and never asks the
   * user. Only honoured together with autoApprove.
   */
  concurrent?: boolean;
  /** shown before the tool's name on its line, e.g. '🌐'; default ⚙ */
  icon?: string;
  execute(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult>;
}