import { Injectable } from "@angular/core";
import { Frontend } from "tabby-terminal";
import { Subject } from "rxjs";

export interface TerminalContext {
  content: string;
  cursorPosition?: { row: number; col: number };
  isAlternateScreen: boolean;
  rows: number;
  cols: number;
}

/**
 * Patterns that identify a shell prompt line. Kept deliberately strict: apt /
 * build output can legitimately end with `%`, `>` or `#`, so a bare trailing
 * punctuation char is not enough on its own.
 */
export const PROMPT_PATTERNS = [
  /[$#>%❯➜]\s*$/,
  /PS[^>]*>\s*$/i,
];

export const PROMPT_WITH_COMMAND_PATTERNS = [
  /[$#>%❯➜]\s+\S/,
  /PS[^>]*>\s+\S/i,
];

/**
 * Reject lines that merely *end* with a prompt-like character but are clearly
 * program output rather than a prompt: percentages, progress counters, math.
 */
function looksLikeProgramOutput(line: string): boolean {
  // e.g. "0%", "45 %", "12% [Waiting for headers]" — percentage progress.
  if (/\d\s*%/.test(line)) {
    return true;
  }
  return false;
}

export function isPromptLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return false;
  }
  // Program output that happens to end in `%` must not read as a prompt.
  if (looksLikeProgramOutput(trimmed)) {
    return false;
  }
  // Must end with a prompt marker.
  if (!/[$#>%❯➜]\s*$/.test(trimmed)) {
    return false;
  }
  // A prompt marker must never be attached directly to alphanumerics
  // (e.g. "abc%", "v1.2.3#") — those are program output, not prompts.
  if (/[A-Za-z0-9][$#>%❯➜]\s*$/.test(trimmed)) {
    return false;
  }
  return true;
}

export function isPromptWithCommand(line: string): boolean {
  return PROMPT_WITH_COMMAND_PATTERNS.some((p) => p.test(line));
}

export interface TerminalBufferPosition {
  row: number;
}

/** Result of a command-completion wait. */
export interface CommandCompletionResult {
  /** True when completion was reported by an OSC 133;D marker. */
  viaOsc: boolean;
  /** Exit code from OSC 133;D;<code>, when available. */
  exitCode: number | null;
}

/**
 * A subscribed OSC 133 command-completion channel. While active, the service
 * watches for the `133;D;<exit_code>` marker emitted by shell integration
 * (FinalTerm / OSC 133) and resolves {@link promise} once it arrives.
 */
export interface CommandCompletionWatcher {
  /** Resolves on OSC 133;D, or with viaOsc=false when the grace window elapses. */
  promise: Promise<CommandCompletionResult>;
  /** Removes the OSC handler and clears the timer. */
  dispose(): void;
}

@Injectable({ providedIn: "root" })
export class TerminalContextService {
  private forceReadTopic = new Subject<Frontend>();
  private pendingForceRead = new Set<Frontend>();

  /**
   * Signal listeners (e.g. a running run_shell_command wait loop) to read
   * the terminal output immediately instead of waiting for the next poll.
   */
  forceReadFor(frontend: Frontend): void {
    this.pendingForceRead.add(frontend);
    this.forceReadTopic.next(frontend);
    setTimeout(() => this.pendingForceRead.delete(frontend), 5000);
  }

  /**
   * Resolves as soon as forceReadFor is called for the given frontend, or
   * when the timeout elapses (no event). Resolves true when triggered by a
   * force-read event, false on timeout/abort. Signal-aware: aborts cleanly.
   */
  waitForForceRead(
    frontend: Frontend,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.pendingForceRead.has(frontend)) {
        this.pendingForceRead.delete(frontend);
        resolve(true);
        return;
      }

      const subscription = this.forceReadTopic.subscribe((target) => {
        if (target === frontend) {
          this.pendingForceRead.delete(target);
          cleanup();
          resolve(true);
        }
      });

      const timeout = setTimeout(() => {
        this.pendingForceRead.delete(frontend);
        cleanup();
        resolve(false);
      }, timeoutMs);

      const onAbort = () => {
        this.pendingForceRead.delete(frontend);
        cleanup();
        resolve(false);
      };

      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        subscription.unsubscribe();
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    });
  }

  /**
   * Watches for the OSC 133;D command-completion marker on the terminal's
   * parser. The watcher must be installed *before* the command is sent,
   * otherwise the 133;D emitted right after a fast command is missed.
   *
   * If no 133;D arrives within `graceMs` (e.g. the shell has no shell
   * integration), the returned promise resolves with viaOsc=false so the
   * caller can fall back to prompt/stability detection.
   */
  watchForCommandCompletion(
    frontend: Frontend,
    graceMs = 1500,
  ): CommandCompletionWatcher {
    const xterm = this.getXterm(frontend);

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposable: { dispose(): void } | undefined;
    let resolvePromise!: (value: CommandCompletionResult) => void;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        disposable?.dispose();
      } catch {
        // Ignore disposal errors from the underlying parser.
      }
      disposable = undefined;
    };

    const promise = new Promise<CommandCompletionResult>((resolve) => {
      resolvePromise = resolve;
    });

    const finish = (result: CommandCompletionResult) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(result);
    };

    const registerOsc = (xterm as any)?.parser?.registerOscHandler;
    if (typeof registerOsc !== "function") {
      // No OSC support in this Tabby build: report immediately so the caller
      // uses the prompt/stability path without any artificial delay.
      finish({ viaOsc: false, exitCode: null });
      return { promise, dispose: cleanup };
    }

    try {
      disposable = (xterm as any).parser.registerOscHandler(
        133,
        (payload: string) => {
          // OSC 133 shapes: "A", "B", "C", "D", "D;<exit_code>", etc.
          const parts = String(payload).split(";");
          if (parts[0] === "D") {
            const code = parts.length > 1 ? Number(parts[1]) : NaN;
            finish({
              viaOsc: true,
              exitCode: Number.isFinite(code) ? code : null,
            });
          }
          // Returning false keeps xterm's own OSC 133 handling intact.
          return false;
        },
      );
    } catch {
      finish({ viaOsc: false, exitCode: null });
      return { promise, dispose: cleanup };
    }

    if (settled) {
      // Handler fired synchronously (already completed): nothing to schedule.
      return { promise, dispose: cleanup };
    }

    timer = setTimeout(() => {
      finish({ viaOsc: false, exitCode: null });
    }, graceMs);

    return { promise, dispose: cleanup };
  }

  captureBufferPosition(frontend: Frontend): TerminalBufferPosition | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    return {
      row: buffer.baseY + buffer.cursorY,
    };
  }

  getContentSince(
    frontend: Frontend,
    position: TerminalBufferPosition,
    maxLines = 500,
  ): TerminalContext | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    const lines: string[] = [];
    const totalRows = buffer.baseY + buffer.cursorY + 1;
    const startRow = Math.max(0, Math.min(position.row, totalRows - 1));
    const boundedStartRow = Math.max(startRow, totalRows - maxLines);

    for (let i = boundedStartRow; i < totalRows; i++) {
      const line = buffer.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }

    return {
      content: lines.join("\n"),
      cursorPosition: {
        row: buffer.cursorY,
        col: buffer.cursorX,
      },
      isAlternateScreen: buffer.type === "alternate",
      rows: xterm.rows,
      cols: xterm.cols,
    };
  }

  getLastNLines(frontend: Frontend, n: number): TerminalContext | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    const lines: string[] = [];

    const totalRows = buffer.baseY + buffer.cursorY + 1;
    const startRow = Math.max(0, totalRows - n);

    for (let i = startRow; i < totalRows; i++) {
      const line = buffer.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }

    return {
      content: lines.join("\n"),
      cursorPosition: {
        row: buffer.cursorY,
        col: buffer.cursorX,
      },
      isAlternateScreen: buffer.type === "alternate",
      rows: xterm.rows,
      cols: xterm.cols,
    };
  }

  getVisibleContent(frontend: Frontend): TerminalContext | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    const lines: string[] = [];

    const { viewportY } = buffer;
    for (let i = 0; i < xterm.rows; i++) {
      const line = buffer.getLine(viewportY + i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }

    return {
      content: lines.join("\n"),
      cursorPosition: {
        row: buffer.cursorY,
        col: buffer.cursorX,
      },
      isAlternateScreen: buffer.type === "alternate",
      rows: xterm.rows,
      cols: xterm.cols,
    };
  }

  getSelection(frontend: Frontend): string | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const selection = xterm.getSelection();
    return selection && selection.trim().length > 0 ? selection : null;
  }

  getLastCommandContext(
    frontend: Frontend,
    maxLines = 100,
  ): TerminalContext | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    const lines: string[] = [];

    const totalRows = buffer.baseY + buffer.cursorY + 1;
    const startRow = Math.max(0, totalRows - maxLines);

    for (let i = startRow; i < totalRows; i++) {
      const line = buffer.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }

    // Find the last line that looks like it has a prompt with a command
    // Work backwards from the second-to-last line (last line is often the current prompt)
    let commandStartIndex = -1;

    for (let i = lines.length - 2; i >= 0; i--) {
      const line = lines[i];
      const trimmedLine = line.trim();

      if (!trimmedLine) {
        continue;
      }

      // Check if this line has a prompt with command on the same line
      if (isPromptWithCommand(line)) {
        commandStartIndex = i;
        break;
      }

      // Check if this is a bare prompt and the next line has content (the command output started)
      if (isPromptLine(trimmedLine)) {
        // This is a prompt line - check if there's content after it
        if (i + 1 < lines.length && lines[i + 1].trim()) {
          commandStartIndex = i;
          break;
        }
      }
    }

    // If we found a command start, return from there to end (but not the last line if it's a new prompt)
    let relevantLines: string[] = [];
    if (commandStartIndex >= 0) {
      relevantLines = lines.slice(commandStartIndex);

      // Remove the last line if it's just an empty prompt
      const lastLine = relevantLines[relevantLines.length - 1]?.trim();
      if (
        lastLine &&
        isPromptLine(lastLine) &&
        !isPromptWithCommand(lastLine)
      ) {
        relevantLines = relevantLines.slice(0, -1);
      }
    } else {
      // Fallback: just return last 20 lines
      relevantLines = lines.slice(-20);
    }

    return {
      content: relevantLines.join("\n"),
      cursorPosition: {
        row: buffer.cursorY,
        col: buffer.cursorX,
      },
      isAlternateScreen: buffer.type === "alternate",
      rows: xterm.rows,
      cols: xterm.cols,
    };
  }

  /**
   * Get the entire scrollback buffer (use with caution - can be large)
   */
  getFullBuffer(frontend: Frontend, maxLines = 1000): TerminalContext | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    const lines: string[] = [];

    const totalRows = buffer.baseY + buffer.cursorY + 1;
    const startRow = Math.max(0, totalRows - maxLines);

    for (let i = startRow; i < totalRows; i++) {
      const line = buffer.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }

    return {
      content: lines.join("\n"),
      cursorPosition: {
        row: buffer.cursorY,
        col: buffer.cursorX,
      },
      isAlternateScreen: buffer.type === "alternate",
      rows: xterm.rows,
      cols: xterm.cols,
    };
  }

  private getXterm(frontend: Frontend): any | null {
    const xtermFrontend = frontend as any;
    if (xtermFrontend?.xterm) {
      return xtermFrontend.xterm;
    }

    return null;
  }

  /**
   * Returns a hash of the visible viewport text plus the cursor coordinates.
   * Used to detect *any* change on screen — including in-place rewrites of a
   * progress bar via carriage returns, which do not add new lines and would
   * otherwise look "stable".
   */
  getViewportSnapshot(frontend: Frontend): string | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    const parts: string[] = [];
    const { viewportY } = buffer;
    for (let i = 0; i < xterm.rows; i++) {
      const line = buffer.getLine(viewportY + i);
      parts.push(line ? line.translateToString(true) : "");
    }
    return `${buffer.cursorX}:${buffer.cursorY}:${parts.join("\n")}`;
  }

  /** Returns the full text of the line the cursor currently sits on. */
  getCurrentCursorLine(frontend: Frontend): string | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    const buffer = xterm.buffer.active;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY);
    return line ? line.translateToString(true) : null;
  }

  /** Returns the cursor column within the current line. */
  getCursorColumn(frontend: Frontend): number | null {
    const xterm = this.getXterm(frontend);
    if (!xterm) {
      return null;
    }

    return xterm.buffer.active.cursorX as number;
  }

  /** True when the terminal is currently showing the alternate screen (TUI). */
  isAlternateScreen(frontend: Frontend): boolean {
    if (typeof frontend.isAlternateScreenActive === "function") {
      return frontend.isAlternateScreenActive();
    }
    const xterm = this.getXterm(frontend);
    return xterm?.buffer?.active?.type === "alternate";
  }

  /** Extracts the leading prompt token of a line (up to path/dir), trimmed. */
  extractPromptPrefix(line: string | null): string | null {
    if (!line) {
      return null;
    }
    const trimmed = line.replace(/\s+$/, "");
    if (!trimmed) {
      return null;
    }
    // Keep everything up to and including the first prompt delimiter.
    const match = /^[^\n]{0,80}?([$#>%❯➜])/.exec(trimmed);
    return match ? match[0].trim() : null;
  }
}
