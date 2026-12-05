import { BehaviorSubject, Observable } from "rxjs";
import { Frontend } from "tabby-terminal";

export type CommandState =
  | "idle"
  | "running"
  | "still_running"
  | "awaiting_input"
  | "alt_screen"
  | "daemon_ready"
  | "context_changed"
  | "cancelled"
  | "completed";

export type CompletionReason =
  | "osc133"
  | "prompt_return"
  | "alt_screen"
  | "awaiting_input"
  | "daemon_ready"
  | "context_changed"
  | "idle_timeout"
  | "hard_timeout"
  | "force_read"
  | "wait_elapsed";

export type CmdClass = "daemon" | "heavy" | "context_switch" | "default";

interface Disposable {
  dispose(): void;
}

export interface PromptBaseline {
  rawLine: string;
  userHost: string | null;
  marker: string | null;
  markerFg: number;
  markerBold: boolean;
  title: string;
  absY: number;
}

export interface CommandStatusSnapshot {
  state: CommandState;
  reason?: CompletionReason;
  exitCode: number | null;
  isSecretPrompt: boolean;
  hasShellIntegration: boolean;
  elapsedMs: number;
  idleMs: number;
  cursorHidden: boolean;
}

export interface CommandWaitResult {
  completed: boolean;
  state: CommandState;
  reason: CompletionReason;
  exitCode: number | null;
  isSecretPrompt: boolean;
  outputDelta: string;
  lastReadAbsY: number;
}

const DAEMON_CMD_RE =
  /^(npm|yarn|pnpm)\s+run\s+(dev|start|watch)\b|^(vite|next\s+dev|uvicorn|gunicorn|tail\s+-f|watch\b|docker\s+compose\s+up\b)/;
const CONTEXT_SWITCH_CMD_RE =
  /^(ssh|su|sudo\s+-i|docker\s+exec\s+-it|kubectl\s+exec|python3?$|node$|psql\b|mysql\b|exec\b)/;
const HEAVY_CMD_RE =
  /\b(apt|apt-get|yum|dnf|pacman|brew|pip|uv|npm|yarn|pnpm|cargo|make|cmake|ninja|docker|kubectl|helm|git\s+(clone|fetch|pull|push)|curl|wget|pytest|go\s+test|rsync|scp|tar|gzip)\b/;

const DAEMON_READY_RE =
  /(listening on|local:\s*https?:\/\/|uvicorn running on|compiled successfully|ready in \d+|watching for file changes|server started)/i;
const AWAITING_INPUT_RE =
  /(\[[yY]\/[nN]\]|\[[nN]\/[yY]\]|\(yes\/no(?:\/\[fingerprint\])?\)|continue\?|overwrite\b|are you sure|press any key|enter passphrase|password(?:\s+for\s+\S+)?:|\?\s*$)/i;
const SECRET_PROMPT_RE = /(password|passphrase|pin|token|sudo).*:\s*$/i;
const REPL_PROMPT_RE = /^(>>>|\.\.\.|In \[\d+\]:|mysql>|postgres[=#]|sqlite>|redis.*>)\s*$/;
const PROMPT_MARKER_RE = /([$#%❯➜λ>])\s*$/;
const USER_HOST_RE = /([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+)/;

const POLL_INTERVAL_MS = 200;
const MAX_OBSERVED_GAP_MS = 60_000;

/**
 * Per-tab state machine that observes the xterm buffer/parser and decides when
 * a running shell command has finished, needs input, or is a daemon/TUI.
 * It feeds both the wait loops of run_shell_command / get_terminal_lines and
 * the status badges in the agent panel.
 */
export class TerminalCommandStateMachine {
  private readonly statusSubject = new BehaviorSubject<CommandStatusSnapshot>({
    state: "idle",
    exitCode: null,
    isSecretPrompt: false,
    hasShellIntegration: false,
    elapsedMs: 0,
    idleMs: 0,
    cursorHidden: false,
  });

  public readonly status$: Observable<CommandStatusSnapshot> =
    this.statusSubject.asObservable();

  private disposables: Disposable[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activeResolver: ((result: CommandWaitResult) => void) | null = null;

  private state: CommandState = "idle";
  private hasShellIntegration = false;
  private cursorHidden = false;
  private currentTitle = "";

  private cmdClass: CmdClass = "default";
  private baseline: PromptBaseline | null = null;
  private cmdStartedAt = 0;
  private lastMutationAt = 0;
  private maxObservedGapMs = 0;
  private altScreenEnteredAt: number | null = null;
  private lastReportedAbsY = 0;
  private hardDeadlineAt = 0;
  private waitDeadlineAt = 0;
  private waitMode: "initial" | "update" = "initial";

  constructor(private readonly frontend: Frontend) {
    this.bindXtermHooks();
  }

  private getXterm(): any | null {
    const anyFrontend = this.frontend as any;
    return anyFrontend?.xterm ?? null;
  }

  private bindXtermHooks(): void {
    const xterm = this.getXterm();
    if (!xterm?.parser) {
      return;
    }

    const register = (
      disposable: Disposable | undefined,
      fn: () => void,
    ): void => {
      try {
        fn();
      } catch {
        // Ignore hook registration failures; fall back to polling only.
      }
      if (disposable) {
        this.disposables.push(disposable);
      }
    };

    register(
      xterm.parser.registerOscHandler(133, (data: string) => {
        this.handleOsc133(data);
        return false;
      }),
      () => undefined,
    );

    const registerOsc = (code: number, assign: (value: string) => void) => {
      try {
        const d = xterm.parser.registerOscHandler(code, (data: string) => {
          assign(data);
          return false;
        });
        if (d) {
          this.disposables.push(d);
        }
      } catch {
        // ignore
      }
    };
    registerOsc(0, (value) => (this.currentTitle = value));
    registerOsc(2, (value) => (this.currentTitle = value));

    const registerCsi = (final: "l" | "h", hide: boolean) => {
      try {
        const d = xterm.parser.registerCsiHandler(
          { prefix: "?", final },
          (params: number[]) => {
            if (Array.isArray(params) && params.includes(25)) {
              this.cursorHidden = hide;
              this.markActivity();
            }
            return false;
          },
        );
        if (d) {
          this.disposables.push(d);
        }
      } catch {
        // ignore
      }
    };
    registerCsi("l", true);
    registerCsi("h", false);

    try {
      const d = xterm.onWriteParsed(() => this.markActivity());
      if (d) {
        this.disposables.push(d);
      }
    } catch {
      // ignore
    }
  }

  public destroy(): void {
    this.stopPolling();
    if (this.activeResolver) {
      this.resolveWait("force_read", null, false);
    }
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore
      }
    }
    this.disposables = [];
    this.statusSubject.complete();
  }

  public getSnapshot(): CommandStatusSnapshot {
    return this.statusSubject.value;
  }

  public isBusy(): boolean {
    return (
      this.state !== "idle" &&
      this.state !== "completed" &&
      this.state !== "cancelled"
    );
  }

  public prepareBeforeSend(cmd: string): void {
    this.cmdClass = this.classifyCommand(cmd);
    this.baseline = this.capturePromptBaseline();
    this.lastReportedAbsY = this.baseline.absY;
    this.cmdStartedAt = Date.now();
    this.lastMutationAt = this.cmdStartedAt;
    this.maxObservedGapMs = 0;
    this.altScreenEnteredAt = null;
    this.transition("running", undefined, null, false);
  }

  public waitForCommand(maxTotalMs = 120_000): Promise<CommandWaitResult> {
    this.waitMode = "initial";
    const now = Date.now();
    this.hardDeadlineAt = now + maxTotalMs;
    this.waitDeadlineAt = this.hardDeadlineAt;

    return new Promise<CommandWaitResult>((resolve) => {
      this.activeResolver = resolve;
      this.startPolling();
    });
  }

  /**
   * Blocks until completion, an actionable state (awaiting input / alt-screen /
   * daemon ready), or the full wait window elapses — never on a lone spinner or
   * progress-bar tick.
   */
  public waitForUpdate(waitSeconds: number): Promise<CommandWaitResult> {
    const clampedMs = Math.max(1000, Math.min(waitSeconds * 1000, 60_000));
    this.waitMode = "update";
    this.waitDeadlineAt = Date.now() + clampedMs;
    this.hardDeadlineAt = Date.now() + clampedMs + 1000;

    if (this.state === "idle" || this.state === "completed" || this.state === "cancelled") {
      return Promise.resolve(this.buildResult("prompt_return", null, false));
    }

    return new Promise<CommandWaitResult>((resolve) => {
      this.activeResolver = resolve;
      this.startPolling();
    });
  }

  public forceRead(): void {
    if (!this.activeResolver) {
      return;
    }
    this.transition("still_running", "force_read", null, false);
    this.resolveWait("force_read", null, false);
  }

  /**
   * Marks the tracked command as cancelled. Resolves any pending wait and moves
   * to the terminal "cancelled" state so the UI hides the status badge instead
   * of showing a misleading "still running".
   */
  public cancel(): void {
    this.transition("cancelled", "force_read", null, false);
    this.resolveWait("force_read", null, false);
  }

  private handleOsc133(payload: string): void {
    const parts = String(payload).split(";");
    const code = parts[0];

    if (code === "A" || code === "B" || code === "C" || code === "D" || code === "P") {
      this.hasShellIntegration = true;
    }

    if (
      code === "D" &&
      this.state !== "idle" &&
      this.state !== "completed" &&
      this.state !== "cancelled"
    ) {
      const parsed =
        parts.length > 1 && parts[1] !== "" ? Number.parseInt(parts[1], 10) : null;
      const exitCode =
        parsed !== null && !Number.isNaN(parsed) ? parsed : null;
      this.transition("completed", "osc133", exitCode, false);
      this.resolveWait("osc133", exitCode, false);
    }
  }

  private markActivity(): void {
    const now = Date.now();
    if (this.lastMutationAt > 0) {
      const gap = now - this.lastMutationAt;
      if (gap > this.maxObservedGapMs && gap < MAX_OBSERVED_GAP_MS) {
        this.maxObservedGapMs = gap;
      }
    }
    this.lastMutationAt = now;

    if (
      this.state === "still_running" ||
      this.state === "awaiting_input" ||
      this.state === "context_changed" ||
      (this.state === "alt_screen" &&
        this.getBufferType() === "normal")
    ) {
      this.transition("running", undefined, null, false);
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => this.tick(), POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private tick(): void {
    if (
      !this.activeResolver ||
      this.state === "idle" ||
      this.state === "completed" ||
      this.state === "cancelled"
    ) {
      this.stopPolling();
      return;
    }

    const now = Date.now();
    const elapsedMs = now - this.cmdStartedAt;
    const idleMs = now - this.lastMutationAt;

    // 1. Alternate screen (TUI / pager).
    if (this.getBufferType() === "alternate") {
      if (this.altScreenEnteredAt === null) {
        this.altScreenEnteredAt = now;
      }
      if (now - this.altScreenEnteredAt >= 1200) {
        this.transition("alt_screen", "alt_screen", null, false);
        this.resolveWait("alt_screen", null, false);
        return;
      }
      this.emitTimingUpdate(elapsedMs, idleMs);
      return;
    }
    this.altScreenEnteredAt = null;

    // 2. Context switch (ssh / su / REPL).
    if (this.cmdClass === "context_switch" && idleMs >= 1500 && elapsedMs >= 500) {
      const curLine = this.getCurrentLineText();
      const isNewPrompt =
        REPL_PROMPT_RE.test(curLine) || this.isDifferentUserHostPrompt(curLine);
      if (isNewPrompt && this.isCursorAtLineEnd()) {
        this.baseline = this.capturePromptBaseline();
        this.transition("context_changed", "context_changed", null, false);
        this.resolveWait("context_changed", null, false);
        return;
      }
    }

    // 3. Prompt return (fallback when OSC 133 is absent).
    if (this.cmdClass !== "context_switch" && this.evaluatePromptReturn(elapsedMs, idleMs)) {
      this.transition("completed", "prompt_return", null, false);
      this.resolveWait("prompt_return", null, false);
      return;
    }

    // 4. Interactive input prompt.
    if (idleMs >= 1200 && this.getCursorX() > 0 && this.isCursorAtLineEnd()) {
      const curLine = this.getCurrentLineText();
      if (AWAITING_INPUT_RE.test(curLine)) {
        const isSecret = SECRET_PROMPT_RE.test(curLine);
        this.transition("awaiting_input", "awaiting_input", null, isSecret);
        this.resolveWait("awaiting_input", null, isSecret);
        return;
      }
    }

    // 5. Daemon ready detection.
    if (this.cmdClass === "daemon" && idleMs >= 2000) {
      const recentText = this.readDeltaRaw();
      if (DAEMON_READY_RE.test(recentText)) {
        this.transition("daemon_ready", "daemon_ready", null, false);
        this.resolveWait("daemon_ready", null, false);
        return;
      }
    }

    // 6. Wait window for get_terminal_lines(wait_seconds).
    if (this.waitMode === "update" && now >= this.waitDeadlineAt) {
      this.transition("still_running", "wait_elapsed", null, false);
      this.resolveWait("wait_elapsed", null, false);
      return;
    }

    // 7. Adaptive idle timeout (initial run_shell_command only).
    if (this.waitMode === "initial") {
      const idleThreshold = this.computeIdleThresholdMs(elapsedMs);
      if (idleMs >= idleThreshold) {
        this.transition("still_running", "idle_timeout", null, false);
        this.resolveWait("idle_timeout", null, false);
        return;
      }
    }

    // 8. Hard total deadline.
    if (now >= this.hardDeadlineAt) {
      this.transition("still_running", "hard_timeout", null, false);
      this.resolveWait("hard_timeout", null, false);
      return;
    }

    this.emitTimingUpdate(elapsedMs, idleMs);
  }

  private evaluatePromptReturn(elapsedMs: number, idleMs: number): boolean {
    if (!this.baseline) {
      return false;
    }
    const absY = this.getAbsCursorY();

    // Echo-gate: shell must have accepted the CR and moved past the command line.
    if (absY <= this.baseline.absY || elapsedMs < 200) {
      return false;
    }
    if (this.cursorHidden) {
      return false;
    }
    if (idleMs < 300) {
      return false;
    }
    if (!this.isCursorAtLineEnd()) {
      return false;
    }

    const line = this.getCurrentLineText();
    if (!this.isStrictPromptLine(line)) {
      return false;
    }

    let score = 0;
    const userHostMatch = line.match(USER_HOST_RE);
    if (this.baseline.userHost && userHostMatch && userHostMatch[1] === this.baseline.userHost) {
      score += 3;
    }

    const markerMatch = line.match(PROMPT_MARKER_RE);
    if (this.baseline.marker && markerMatch && markerMatch[1] === this.baseline.marker) {
      score += 2;
    }

    const style = this.getLastNonSpaceCellStyle();
    if (
      style &&
      style.fg === this.baseline.markerFg &&
      style.bold === this.baseline.markerBold
    ) {
      score += 2;
    }

    if (this.baseline.title && this.currentTitle === this.baseline.title) {
      score += 2;
    }

    const prefixLen = Math.min(8, this.baseline.rawLine.length);
    if (prefixLen >= 3 && line.startsWith(this.baseline.rawLine.slice(0, prefixLen))) {
      score += 2;
    }

    return score >= 4;
  }

  private isStrictPromptLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed || trimmed.length > 160) {
      return false;
    }
    if (/\d+%/.test(trimmed)) {
      return false;
    }
    if (/[a-zA-Z0-9][%$#>]$/.test(trimmed)) {
      return false;
    }
    return PROMPT_MARKER_RE.test(trimmed);
  }

  private isDifferentUserHostPrompt(line: string): boolean {
    const match = line.match(USER_HOST_RE);
    if (!match || !this.isStrictPromptLine(line)) {
      return false;
    }
    return !this.baseline?.userHost || match[1] !== this.baseline.userHost;
  }

  private computeIdleThresholdMs(elapsedMs: number): number {
    if (this.cmdClass === "daemon") {
      return 3500;
    }
    if (this.cmdClass === "context_switch") {
      return 4500;
    }

    const base = this.cmdClass === "heavy" ? 12_000 : 7000;
    const cap = this.cmdClass === "heavy" ? 45_000 : 25_000;
    const lindy = Math.min(elapsedMs * 0.35, 18_000);
    const gap = Math.min(this.maxObservedGapMs * 2.2, 20_000);

    let threshold = Math.min(cap, Math.max(base, lindy, gap));
    if (this.cursorHidden) {
      threshold = Math.min(cap + 10_000, threshold * 1.5);
    }
    return threshold;
  }

  private classifyCommand(cmd: string): CmdClass {
    const c = cmd.trim();
    if (DAEMON_CMD_RE.test(c)) {
      return "daemon";
    }
    if (CONTEXT_SWITCH_CMD_RE.test(c)) {
      return "context_switch";
    }
    if (HEAVY_CMD_RE.test(c)) {
      return "heavy";
    }
    return "default";
  }

  private capturePromptBaseline(): PromptBaseline {
    const rawLine = this.getCurrentLineText();
    const userHostMatch = rawLine.match(USER_HOST_RE);
    const markerMatch = rawLine.match(PROMPT_MARKER_RE);
    const style = this.getLastNonSpaceCellStyle();

    return {
      rawLine,
      userHost: userHostMatch ? userHostMatch[1] : null,
      marker: markerMatch ? markerMatch[1] : null,
      markerFg: style ? style.fg : -1,
      markerBold: style ? style.bold : false,
      title: this.currentTitle,
      absY: this.getAbsCursorY(),
    };
  }

  private getBuffer(): any | null {
    const xterm = this.getXterm();
    return xterm?.buffer?.active ?? null;
  }

  private getBufferType(): string {
    return this.getBuffer()?.type ?? "normal";
  }

  private getAbsCursorY(): number {
    const buf = this.getBuffer();
    if (!buf) {
      return 0;
    }
    return buf.baseY + buf.cursorY;
  }

  private getCursorX(): number {
    return this.getBuffer()?.cursorX ?? 0;
  }

  private getCurrentLineText(): string {
    const buf = this.getBuffer();
    if (!buf) {
      return "";
    }
    const line = buf.getLine(this.getAbsCursorY());
    return line ? line.translateToString(true) : "";
  }

  private isCursorAtLineEnd(): boolean {
    const line = this.getCurrentLineText();
    return this.getCursorX() >= line.trimEnd().length;
  }

  private getLastNonSpaceCellStyle(): { fg: number; bold: boolean } | null {
    const buf = this.getBuffer();
    if (!buf) {
      return null;
    }
    const line = buf.getLine(this.getAbsCursorY());
    if (!line) {
      return null;
    }
    const cursorX = this.getCursorX();
    for (let col = Math.min(cursorX, line.length - 1); col >= 0; col--) {
      const cell = line.getCell(col);
      if (cell && cell.getChars().trim().length > 0) {
        return { fg: cell.getFgColor(), bold: cell.isBold() === 1 };
      }
    }
    return null;
  }

  private readDeltaRaw(): string {
    const buf = this.getBuffer();
    if (!buf) {
      return "";
    }
    const endAbsY = this.getAbsCursorY();
    const startAbsY = Math.max(0, this.lastReportedAbsY + 1);
    const lines: string[] = [];

    for (let y = startAbsY; y <= endAbsY; y++) {
      const line = buf.getLine(y);
      if (!line) {
        continue;
      }
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }

    return this.compressLinesForLlm(lines);
  }

  private compressLinesForLlm(lines: string[]): string {
    const MAX_HEAD = 40;
    const MAX_TAIL = 80;
    if (lines.length <= MAX_HEAD + MAX_TAIL) {
      return lines.join("\n");
    }
    const omitted = lines.length - MAX_HEAD - MAX_TAIL;
    return [
      ...lines.slice(0, MAX_HEAD),
      `\n[... ${omitted} lines omitted ...]\n`,
      ...lines.slice(lines.length - MAX_TAIL),
    ].join("\n");
  }

  private buildResult(
    reason: CompletionReason,
    exitCode: number | null,
    isSecretPrompt: boolean,
  ): CommandWaitResult {
    const outputDelta = this.readDeltaRaw();
    this.lastReportedAbsY = this.getAbsCursorY();
    return {
      completed: this.state === "completed",
      state: this.state,
      reason,
      exitCode,
      isSecretPrompt,
      outputDelta,
      lastReadAbsY: this.lastReportedAbsY,
    };
  }

  private resolveWait(
    reason: CompletionReason,
    exitCode: number | null,
    isSecretPrompt: boolean,
  ): void {
    this.stopPolling();
    const resolver = this.activeResolver;
    this.activeResolver = null;
    if (resolver) {
      resolver(this.buildResult(reason, exitCode, isSecretPrompt));
    }
  }

  private transition(
    next: CommandState,
    reason: CompletionReason | undefined,
    exitCode: number | null,
    isSecretPrompt: boolean,
  ): void {
    this.state = next;
    const now = Date.now();
    this.statusSubject.next({
      state: next,
      reason,
      exitCode,
      isSecretPrompt,
      hasShellIntegration: this.hasShellIntegration,
      elapsedMs: this.cmdStartedAt ? now - this.cmdStartedAt : 0,
      idleMs: this.lastMutationAt ? now - this.lastMutationAt : 0,
      cursorHidden: this.cursorHidden,
    });
  }

  private emitTimingUpdate(elapsedMs: number, idleMs: number): void {
    const prev = this.statusSubject.value;
    this.statusSubject.next({
      ...prev,
      elapsedMs,
      idleMs,
      hasShellIntegration: this.hasShellIntegration,
      cursorHidden: this.cursorHidden,
    });
  }
}
