import { BaseTerminalTabComponent } from "tabby-terminal";
import { CommandMonitorService } from "../services/command_monitor.service";
import {
  CommandWaitResult,
  CompletionReason,
} from "./terminal_command_state_machine";
import { Tool, ToolArgDefinition, ToolExecutionContext } from "./tool_types";

interface RunShellCommandArgs {
  command: string;
  risk_level: string;
  explanation: string;
}

export class RunShellCommandTool implements Tool {
  constructor(
    private terminal: BaseTerminalTabComponent<any>,
    private commandMonitor: CommandMonitorService,
  ) {}

  name(): string {
    return "run_shell_command";
  }

  description(): string {
    return [
      "Requests execution of a shell command in the current terminal tab.",
      "Always include the exact command, a short risk_level, and a user-facing explanation.",
    ].join(" ");
  }

  arguments(): ToolArgDefinition[] {
    return [
      {
        name: "command",
        type: "string",
        description: "Exact shell command to send to the active terminal.",
        required: true,
      },
      {
        name: "risk_level",
        type: "string",
        description: "Short risk label such as low, medium, or high.",
        required: true,
      },
      {
        name: "explanation",
        type: "string",
        description: "Short explanation of what the command does and why it is needed.",
        required: true,
      },
    ];
  }

  async exec(
    args: RunShellCommandArgs,
    context?: ToolExecutionContext,
  ): Promise<string> {
    const frontend = this.terminal.frontend;
    if (!frontend) {
      throw new Error("Terminal frontend is not ready.");
    }
    this.throwIfAborted(context?.signal);

    const monitor = this.commandMonitor.get(frontend);
    if (!monitor) {
      throw new Error("Command monitor is not available.");
    }

    // Snapshot the prompt and start tracking *before* sending the command.
    monitor.prepareBeforeSend(args.command);

    this.terminal.sendInput(`${args.command}\r`);
    context?.onStateChange?.({
      status: "executing",
      output: "Command approved. Sending to terminal...",
    });

    const abortListener = () => monitor.cancel();
    context?.signal?.addEventListener("abort", abortListener, { once: true });
    try {
      const result = await monitor.waitForCommand();
      return this.renderResult(result);
    } finally {
      context?.signal?.removeEventListener("abort", abortListener);
    }
  }

  async execSimulated(args: RunShellCommandArgs): Promise<string> {
    return `Simulated terminal output for: ${args.command}`;
  }

  private renderResult(result: CommandWaitResult): string {
    const output = this.sanitize(result.outputDelta) || "No terminal output captured.";
    if (result.completed) {
      if (result.exitCode !== null && result.exitCode !== 0) {
        return `${output}\n\n[Exit code: ${result.exitCode}]`;
      }
      return output;
    }
    return `${output}${this.noteForReason(result.reason)}`;
  }

  /** Collapse ANSI escapes and in-place carriage-return rewrites. */
  private sanitize(output: string): string {
    if (!output) {
      return "";
    }
    // Strip common ANSI escape sequences.
    const withoutAnsi = output.replace(
      // eslint-disable-next-line no-control-regex
      /\u001b\[[0-9;?]*[ -/]*[@-~]/g,
      "",
    );
    const lines = withoutAnsi.split(/\r?\n/);
    const normalized: string[] = [];
    for (const line of lines) {
      if (line.includes("\r")) {
        normalized.push(line.split("\r").pop() ?? "");
      } else {
        normalized.push(line);
      }
    }
    return normalized.join("\n").replace(/[ \t\u200b]+$/gm, "").trim();
  }

  private noteForReason(reason: CompletionReason): string {
    const prefix =
      "\n\n[Status: STILL_RUNNING. The output above is partial — the command has NOT been confirmed as finished.";
    switch (reason) {
      case "awaiting_input":
        return `${prefix} The terminal looks like it is waiting for interactive input; the user must complete it in the terminal tab.]`;
      case "alt_screen":
        return `${prefix} A full-screen interactive program (TUI/pager) is active in the terminal tab.]`;
      case "context_changed":
        return `${prefix} The session changed context (e.g. SSH/REPL). Re-read the terminal before continuing.]`;
      case "daemon_ready":
        return `${prefix} A background server appears to be ready and keeps running. Do not wait for it to exit.]`;
      case "idle_timeout":
      case "hard_timeout":
      default:
        return `${prefix} Call get_terminal_lines with wait_seconds to read further output; do NOT re-run the command.]`;
    }
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new DOMException("Operation was aborted.", "AbortError");
    }
  }
}
