import { Frontend } from "tabby-terminal";
import { CommandMonitorService } from "../services/command_monitor.service";
import { TerminalContextService } from "../services/terminal_context.service";
import { Tool, ToolArgDefinition } from "./tool_types";

interface GetTerminalLinesArgs {
  lines: number;
  /** Optional time to wait for the command to make progress before reading. */
  wait_seconds?: number;
}

export class GetTerminalLinesTool implements Tool {
  constructor(
    private frontend: Frontend,
    private terminalContext: TerminalContextService,
    private commandMonitor: CommandMonitorService,
  ) {}

  name(): string {
    return "get_terminal_lines";
  }

  description(): string {
    return [
      "Returns the last N lines from the current terminal buffer.",
      "When a command is still running, pass wait_seconds to block until it finishes or needs input, instead of calling this repeatedly in a tight loop.",
    ].join(" ");
  }

  arguments(): ToolArgDefinition[] {
    return [
      {
        name: "lines",
        type: "number",
        description: "Number of recent terminal lines to return.",
        required: true,
      },
      {
        name: "wait_seconds",
        type: "number",
        description:
          "Optional delay in seconds (max 60). Blocks until the running command finishes or needs input, then returns the accumulated output.",
        required: false,
      },
    ];
  }

  async exec(args: GetTerminalLinesArgs): Promise<string> {
    const requestedLines = Number.isFinite(args.lines) ? Math.floor(args.lines) : 0;
    const lines = Math.max(1, Math.min(500, requestedLines || 50));

    await this.waitForProgress(args.wait_seconds);

    const context = this.terminalContext.getLastNLines(this.frontend, lines);
    if (!context) {
      throw new Error("Terminal frontend is not ready.");
    }

    return context.content || "No terminal content available.";
  }

  async execSimulated(args: GetTerminalLinesArgs): Promise<string> {
    const lines = Math.max(1, Math.min(500, Math.floor(args.lines || 50)));
    return `Simulated terminal snapshot for last ${lines} lines.`;
  }

  /**
   * When wait_seconds is provided and a command is still running, block until it
   * completes or needs input (via the shared state machine), rather than
   * returning immediately on the first spinner/progress tick.
   */
  private async waitForProgress(waitSeconds?: number): Promise<void> {
    const seconds = Number(waitSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return;
    }

    const monitor = this.commandMonitor.peek(this.frontend);
    if (!monitor || !monitor.isBusy()) {
      // No active command tracked: fall back to a bounded viewport-change wait.
      await this.waitForViewportChange(this.frontend, seconds);
      return;
    }

    await monitor.waitForUpdate(seconds);
  }

  private async waitForViewportChange(
    frontend: Frontend,
    seconds: number,
  ): Promise<void> {
    const deadline = Date.now() + Math.min(60, seconds) * 1000;
    let lastSnapshot = this.terminalContext.getViewportSnapshot(frontend);

    while (Date.now() < deadline) {
      await this.sleep(300);
      const snapshot = this.terminalContext.getViewportSnapshot(frontend);
      if (snapshot !== lastSnapshot) {
        return;
      }
      lastSnapshot = snapshot;
    }
  }

  private sleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}
