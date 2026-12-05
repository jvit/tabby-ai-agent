import { BaseTerminalTabComponent } from "tabby-terminal";
import { CommandMonitorService } from "../services/command_monitor.service";
import { Tool, ToolArgDefinition } from "./tool_types";

export class CancelCommandTool implements Tool {
  constructor(
    private terminal: BaseTerminalTabComponent<any>,
    private commandMonitor: CommandMonitorService,
  ) {}

  name(): string {
    return "cancel_command";
  }

  description(): string {
    return "Sends Ctrl-C to the active terminal to cancel the currently running foreground command.";
  }

  arguments(): ToolArgDefinition[] {
    return [];
  }

  async exec(): Promise<string> {
    if (!this.terminal.frontend) {
      throw new Error("Terminal frontend is not ready.");
    }

    // Release any pending wait loop so the agent is not left blocked.
    this.commandMonitor.cancel(this.terminal.frontend);
    this.terminal.sendInput("\x03");
    return "Sent Ctrl-C to the active terminal.";
  }

  async execSimulated(): Promise<string> {
    return "Simulated sending Ctrl-C to the active terminal.";
  }
}
