import { Injectable } from "@angular/core";
import { Frontend } from "tabby-terminal";
import { TerminalCommandStateMachine } from "../lib/terminal_command_state_machine";

/**
 * Keeps one TerminalCommandStateMachine per terminal frontend so the wait loops
 * in the tools and the status badges in the panel share the same state.
 */
@Injectable({ providedIn: "root" })
export class CommandMonitorService {
  private monitors = new WeakMap<Frontend, TerminalCommandStateMachine>();

  get(frontend: Frontend | undefined | null): TerminalCommandStateMachine | null {
    if (!frontend) {
      return null;
    }
    let monitor = this.monitors.get(frontend);
    if (!monitor) {
      monitor = new TerminalCommandStateMachine(frontend);
      this.monitors.set(frontend, monitor);
    }
    return monitor;
  }

  peek(frontend: Frontend | undefined | null): TerminalCommandStateMachine | null {
    if (!frontend) {
      return null;
    }
    return this.monitors.get(frontend) ?? null;
  }

  forceRead(frontend: Frontend | undefined | null): void {
    this.peek(frontend)?.forceRead();
  }

  cancel(frontend: Frontend | undefined | null): void {
    this.peek(frontend)?.cancel();
  }
}
