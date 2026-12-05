import {
  Component,
  Input,
  OnInit,
  OnDestroy,
  EventEmitter,
  Output,
  ViewChild,
  ElementRef,
} from "@angular/core";
import { ConfigService, NotificationsService, PlatformService } from "tabby-core";
import { BaseTerminalTabComponent, Frontend } from "tabby-terminal";
import { GetTerminalLinesTool } from "../lib/get_terminal_lines.tool";
import {
  buildSystemPrompt,
  LLMChatSession,
  LLMHistoryItem,
} from "../lib/llm_chat_session";
import {
  SessionStore,
  StoredSession,
  StoredSessionSummary,
} from "../lib/session_store";
import {
  addUsage,
  emptySessionUsage,
  formatCost,
  formatTokens,
  SessionUsage,
  summarizeUsage,
} from "../lib/pricing";
import { Tool, ToolExecutionState } from "../lib/tool_types";
import { RunShellCommandTool } from "../lib/run_shell_command.tool";
import { CancelCommandTool } from "../lib/cancel_command.tool";
import { TerminalContextService } from "../services/terminal_context.service";
import { CommandMonitorService } from "../services/command_monitor.service";
import { CommandState } from "../lib/terminal_command_state_machine";
import { AskUserTool } from "../lib/ask_user.tool";

type ChatRole = "user" | "assistant" | "reasoning" | "tool";
type ToolCallStatus =
  | "awaiting_approval"
  | "awaiting_user_input"
  | "awaiting_terminal_input"
  | "executing"
  | "blocked"
  | "still_running"
  | "completed"
  | "error";

interface ToolCallViewModel {
  id: string;
  name: string;
  args: any;
  status: ToolCallStatus;
  output: string | null;
  errorMessage: string | null;
  command: string | null;
  riskLevel: string | null;
  explanation: string | null;
  question: string | null;
  choices: string[];
  outputCollapsed?: boolean;
}

interface PendingUserInputRequest {
  resolve: (answer: string) => void;
  reject: (error: Error) => void;
  settled: boolean;
  draftAnswer: string;
  abortHandler?: () => void;
}

interface ChatMessageViewModel {
  id: string;
  role: ChatRole;
  content: string;
  streaming: boolean;
  collapsed?: boolean;
  toolCallIds?: string[];
  toolCallId?: string | null;
}

/** View model used to render a persisted session inside the viewer modal. */
type HistoryMessageViewModel = ChatMessageViewModel;

@Component({
  selector: "ai-agent-panel",
  templateUrl: "./agent_panel.html",
  styleUrls: ["./agent_panel.scss"],
})
export class AIPanelComponent implements OnInit, OnDestroy {
  @Input() frontend: Frontend | undefined;
  @Input() terminal: BaseTerminalTabComponent<any> | undefined;
  @Output() closed = new EventEmitter<void>();
  @Output() insertCommand = new EventEmitter<string>();
  @Output() executeCommand = new EventEmitter<string>();
  @ViewChild("messagesContainer")
  messagesContainer?: ElementRef<HTMLElement>;
  @ViewChild("promptInput")
  promptInput?: ElementRef<HTMLTextAreaElement>;
  @ViewChild("askUserInput")
  askUserInput?: ElementRef<HTMLInputElement>;

  private userIsNearBottom = true;

  draftPrompt = "";
  messages: ChatMessageViewModel[] = [];
  toolCalls: ToolCallViewModel[] = [];
  sending = false;
  lastError: string | null = null;
  sessionUsage = emptySessionUsage();

  private chatSession: LLMChatSession | null = null;
  private currentAbortController: AbortController | null = null;
  private streamingAssistantMessageId: string | null = null;
  private streamingReasoningMessageId: string | null = null;
  private sessionTools: Tool[] = [];
  private pendingToolApprovals = new Map<
    string,
    {
      resolve: (approved: boolean) => void;
      settled: boolean;
    }
  >();
  private pendingUserInputs = new Map<string, PendingUserInputRequest>();
  private sessionStore: SessionStore;
  private initialHistory: LLMHistoryItem[] | undefined;
  private statusSubscription: { unsubscribe(): void } | null = null;

  /** Live status of the running command, driven by the state machine. */
  commandState: CommandState = "idle";
  commandElapsedMs = 0;
  commandHasIntegration = false;

  historyOpen = false;
  historySessions: StoredSessionSummary[] = [];
  historyViewerOpen = false;
  historyViewerSession: StoredSession | null = null;
  historyViewerMessages: HistoryMessageViewModel[] = [];
  historyViewerToolCalls: ToolCallViewModel[] = [];
  historyError: string | null = null;

  @ViewChild("historyMessagesContainer")
  historyMessagesContainer?: ElementRef<HTMLElement>;
  @ViewChild("historyMenu")
  historyMenu?: ElementRef<HTMLElement>;

  constructor(
    private config: ConfigService,
    private terminalContext: TerminalContextService,
    private commandMonitor: CommandMonitorService,
    private platform: PlatformService,
    private notifications: NotificationsService,
  ) {
    this.sessionStore = new SessionStore(this.platform.getConfigPath());
  }

  ngOnInit(): void {
    this.config.store.aiAgent ??= {};
    this.config.store.aiAgent.llmEndpoint ??= "";
    this.config.store.aiAgent.apiToken ??= "";
    this.config.store.aiAgent.model ??= "default";
    this.config.store.aiAgent.autoApproveLowRiskCommands ??= false;
    this.config.store.aiAgent.additionalRequestParametersText ??= "";
    this.config.store.aiAgent.additionalRequestParameters ??= {};
    this.config.store.aiAgent.additionalSystemPrompt ??= "";
    this.config.store.aiAgent.hideTerminalOutput ??= false;
    this.config.store.aiAgent.historyLimit ??= 5;
    this.config.store.aiAgent.showTokenUsage ??= true;
    this.config.store.aiAgent.includeUsageInStream ??= true;
    this.config.store.aiAgent.injectShellIntegration ??= false;
    this.migrateForceReadHotkey();
    this.initializeSession();
    document.addEventListener("click", this.handleDocumentClick, true);
    document.addEventListener("keydown", this.handleDocumentKeydown, true);
  }

  ngOnDestroy(): void {
    document.removeEventListener("click", this.handleDocumentClick, true);
    document.removeEventListener("keydown", this.handleDocumentKeydown, true);
    this.statusSubscription?.unsubscribe();
    this.statusSubscription = null;
    this.currentAbortController?.abort();
    this.cancelPendingApprovals();
    this.cancelPendingUserInputs();
    this.chatSession = null;
  }

  get endpointConfigured(): boolean {
    return Boolean(this.getEndpoint());
  }

  /** True while a command is tracked as running (not idle/completed/cancelled). */
  get commandActive(): boolean {
    return (
      this.commandState !== "idle" &&
      this.commandState !== "completed" &&
      this.commandState !== "cancelled"
    );
  }

  get commandElapsedLabel(): string {
    return `${Math.round(this.commandElapsedMs / 1000)}s`;
  }

  get canSend(): boolean {
    return (
      this.endpointConfigured &&
      Boolean(this.terminal) &&
      !this.sending &&
      this.draftPrompt.trim().length > 0
    );
  }

  async sendMessage(): Promise<void> {
    const prompt = this.draftPrompt.trim();
    if (!prompt || this.sending) {
      return;
    }

    if (!this.endpointConfigured) {
      this.lastError =
        "Set an LLM endpoint in plugin settings before starting a chat.";
      return;
    }

    if (!this.terminal) {
      this.lastError =
        "No active terminal tab is available for tool execution.";
      return;
    }

    if (!this.chatSession) {
      this.initializeSession();
    }

    if (!this.chatSession) {
      this.lastError = "Failed to initialize the chat session.";
      return;
    }

    this.lastError = null;
    this.sending = true;
    this.currentAbortController = new AbortController();
    this.draftPrompt = "";
    this.resetTextareaHeight();
    this.clearStreamingDrafts();
    this.appendMessage({
      id: this.generateId("user"),
      role: "user",
      content: prompt,
      streaming: false,
    });

    try {
      await this.chatSession.chat({
        userMessage: prompt,
        silent: true,
        onToken: async (token) => {
          this.appendStreamingToken("assistant", token);
        },
        onReasoningToken: async (token) => {
          this.appendStreamingToken("reasoning", token);
        },
        onPushHistory: async (message) => {
          this.commitHistoryMessage(message);
          this.persistActiveSession();
        },
        onUsage: (usage) => {
          this.sessionUsage = addUsage(this.sessionUsage, usage);
          this.persistActiveSession();
        },
        onToolCall: async (toolCallId, toolName, args) => {
          const needsApproval = toolName === "run_shell_command";
          const needsUserInput = toolName === "ask_user";
          const autoApproved =
            needsApproval && this.shouldAutoApproveLowRiskCommand(args);
          this.upsertToolCall(
            this.toToolCallViewModel(toolCallId, toolName, args, {
              status: needsUserInput
                ? "awaiting_user_input"
                : needsApproval
                ? autoApproved
                  ? "executing"
                  : "awaiting_approval"
                : "executing",
              output: needsUserInput
                ? "Waiting for user input in the agent panel."
                : needsApproval
                ? autoApproved
                  ? "Auto-approved low-risk command. Sending to terminal..."
                  : null
                : "Executing tool...",
              errorMessage: null,
            }),
          );

          if (!needsApproval) {
            return true;
          }

          if (autoApproved) {
            return true;
          }

          return await new Promise<boolean>((resolve) => {
            this.pendingToolApprovals.set(toolCallId, {
              resolve,
              settled: false,
            });
          });
        },
        onToolResult: async (toolCallId, toolName, args, output) => {
          const existingToolCall = this.toolCalls.find(
            (item) => item.id === toolCallId,
          );
          const executionState = this.getToolExecutionState(output);

          if (existingToolCall && executionState) {
            this.upsertToolCall({
              ...existingToolCall,
              status: executionState.status,
              output: executionState.output ?? null,
              errorMessage: null,
            });
            return;
          }

          this.upsertToolCall(
            this.toToolCallViewModel(toolCallId, toolName, args, {
              status: output.includes("not allowed")
                ? "blocked"
                : output.includes("Status: STILL_RUNNING")
                ? "still_running"
                : "completed",
              output,
              errorMessage: null,
            }),
          );
        },
        onToolError: async (
          toolCallId,
          _details,
          toolName,
          args,
          errorMessage,
        ) => {
          this.upsertToolCall(
            this.toToolCallViewModel(toolCallId, toolName, args, {
              status: "error",
              output: null,
              errorMessage,
            }),
          );
        },
        signal: this.currentAbortController.signal,
      });
    } catch (error) {
      if (this.isAbortError(error)) {
        this.finalizeStreamingDrafts();
        this.markActiveToolCallsStopped();
      } else {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.clearStreamingDrafts();
      }
    } finally {
      this.currentAbortController = null;
      this.sending = false;
      this.focusPrompt();
    }
  }

  stopCurrentResponse(): void {
    if (!this.sending) {
      return;
    }

    this.cancelPendingApprovals();
    if (this.hasExecutingShellCommand) {
      this.terminal?.sendInput("\x03");
    }
    this.currentAbortController?.abort();
    this.finalizeStreamingDrafts();
    this.markActiveToolCallsStopped();
    this.cancelPendingUserInputs();
  }

  forceReadNow(): void {
    if (this.frontend) {
      this.terminalContext.forceReadFor(this.frontend);
      this.commandMonitor.forceRead(this.frontend);
    }
  }

  handleComposerKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void this.sendMessage();
    }
  }

  handleContainerKeydown(event: KeyboardEvent): void {
    event.stopPropagation();
    for (const [hotkeyId, handler] of Object.entries(this.hotkeyHandlers)) {
      const keystrokes = (this.config.store as any).hotkeys?.[hotkeyId] as string[] | undefined;
      if (keystrokes?.length && keystrokes.some(k => this.matchKeystroke(k, event))) {
        event.preventDefault();
        handler();
        return;
      }
    }
  }

  private hotkeyHandlers: Record<string, () => void> = {
    'toggle-ai-agent-panel': () => this.closed.emit(),
    'approve-ai-agent-command': () => this.approveLastPendingCommand(),
    'decline-ai-agent-command': () => this.declineLastPendingCommand(),
    'stop-ai-agent-response': () => this.stopCurrentResponse(),
    'clear-ai-agent-chat': () => this.clearChat(),
    'force-read-terminal': () => this.forceReadNow(),
  };

  private matchKeystroke(keystroke: string, event: KeyboardEvent): boolean {
    const parts = keystroke.split('-');
    if (parts.length < 2) return false;
    const key = parts.pop()!.toLowerCase();
    const hasCtrl = parts.includes('Ctrl');
    const hasMeta = parts.some(p => ['⌘', 'Win', 'Super', 'Meta'].includes(p));
    const hasAlt = parts.some(p => ['⌥', 'Alt'].includes(p));
    const hasShift = parts.includes('Shift');
    const eventKey = event.key?.toLowerCase();
    const codeKey = event.code?.replace(/^(Key|Digit|Arrow)/, '').toLowerCase();
    return (
      event.ctrlKey === hasCtrl &&
      event.altKey === hasAlt &&
      event.metaKey === hasMeta &&
      event.shiftKey === hasShift &&
      (eventKey === key || codeKey === key)
    );
  }

  autoResizeTextarea(): void {
    const textarea = this.promptInput?.nativeElement;
    if (!textarea) {
      return;
    }

    if (!this.draftPrompt) {
      textarea.style.height = "";
      return;
    }

    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 120)}px`;
  }

  clearChat(): void {
    if (this.sending) {
      this.currentAbortController?.abort();
    }
    this.archiveActiveSession();
    this.messages = [];
    this.toolCalls = [];
    this.lastError = null;
    this.sessionUsage = emptySessionUsage();
    this.clearStreamingDrafts();
    this.cancelPendingApprovals();
    this.cancelPendingUserInputs();
    this.initializeSession();
  }

  copyMessage(message: ChatMessageViewModel): void {
    const text = message?.content;
    if (!text) {
      return;
    }
    try {
      this.platform.setClipboard({ text });
      this.notifications.notice("Copied to clipboard");
    } catch {
      this.notifications.error("Failed to copy to clipboard");
    }
  }


  approveToolCall(toolCallId: string): void {
    const approval = this.pendingToolApprovals.get(toolCallId);
    if (!approval || approval.settled) {
      return;
    }

    approval.settled = true;
    this.upsertToolCall({
      ...this.mustGetToolCall(toolCallId),
      status: "executing",
      output: "Command approved. Sending to terminal...",
      errorMessage: null,
    });
    approval.resolve(true);
    this.pendingToolApprovals.delete(toolCallId);
  }

  declineToolCall(toolCallId: string): void {
    const approval = this.pendingToolApprovals.get(toolCallId);
    if (!approval || approval.settled) {
      return;
    }

    approval.settled = true;
    this.upsertToolCall({
      ...this.mustGetToolCall(toolCallId),
      status: "blocked",
      output: "Command was declined by the user.",
      errorMessage: null,
    });
    approval.resolve(false);
    this.pendingToolApprovals.delete(toolCallId);
  }

  approveLastPendingCommand(): void {
    const pending = this.toolCalls.find(
      (tc) => tc.status === "awaiting_approval",
    );
    if (pending) {
      this.approveToolCall(pending.id);
    }
  }

  declineLastPendingCommand(): void {
    const pending = this.toolCalls.find(
      (tc) => tc.status === "awaiting_approval",
    );
    if (pending) {
      this.declineToolCall(pending.id);
    }
  }

  submitUserAnswer(toolCallId: string, answer?: string): void {
    const request = this.pendingUserInputs.get(toolCallId);
    if (!request || request.settled) {
      return;
    }

    const toolCall = this.mustGetToolCall(toolCallId);
    const rawAnswer = answer ?? request.draftAnswer;
    const trimmedAnswer = rawAnswer.trim();

    if (!trimmedAnswer) {
      return;
    }

    this.upsertToolCall({
      ...toolCall,
      status: "executing",
      output: `User answered: ${trimmedAnswer}`,
      errorMessage: null,
    });
    request.resolve(trimmedAnswer);
  }

  updatePendingUserAnswer(toolCallId: string, value: string): void {
    const request = this.pendingUserInputs.get(toolCallId);
    if (!request || request.settled) {
      return;
    }

    request.draftAnswer = value;
  }

  getPendingUserAnswer(toolCallId: string): string {
    return this.pendingUserInputs.get(toolCallId)?.draftAnswer ?? "";
  }

  trackMessage(_index: number, message: ChatMessageViewModel): string {
    return message.id;
  }

  trackToolCall(_index: number, toolCall: ToolCallViewModel): string {
    return toolCall.id;
  }

  trackHistorySession(_index: number, session: StoredSessionSummary): string {
    return session.id;
  }

  trackHistoryMessage(_index: number, message: HistoryMessageViewModel): string {
    return message.id;
  }

  toggleMessageCollapsed(messageId: string, preview = false): void {
    const toggle = (message: HistoryMessageViewModel) =>
      message.id === messageId
        ? { ...message, collapsed: !message.collapsed }
        : message;

    if (preview) {
      this.historyViewerMessages = this.historyViewerMessages.map(toggle);
      return;
    }
    this.messages = this.messages.map(toggle);
  }

  toggleToolCallOutputCollapsed(toolCallId: string, preview = false): void {
    const toggle = (tc: ToolCallViewModel) =>
      tc.id === toolCallId
        ? { ...tc, outputCollapsed: !tc.outputCollapsed }
        : tc;

    if (preview) {
      this.historyViewerToolCalls = this.historyViewerToolCalls.map(toggle);
      return;
    }
    this.toolCalls = this.toolCalls.map(toggle);
  }

  /** Persists the working session after every committed history message. */
  private persistActiveSession(): void {
    if (!this.sessionStore.available || !this.chatSession) {
      return;
    }
    this.sessionStore.saveActive(
      this.getConversationalHistory(),
      this.getHistoryLimit(),
      this.getPersistedUsage(),
    );
  }

  private archiveActiveSession(): void {
    if (!this.chatSession) {
      return;
    }
    this.sessionStore.archiveActive(
      this.getConversationalHistory(),
      this.getHistoryLimit(),
      this.getPersistedUsage(),
    );
  }

  /** Usage to persist, or undefined when nothing was tracked (or disabled). */
  private getPersistedUsage(): typeof this.sessionUsage | undefined {
    if (!this.showTokenUsage || this.sessionUsage.totalTokens === 0) {
      return undefined;
    }
    return this.sessionUsage;
  }

  /** Conversation history without the injected system prompt. */
  private getConversationalHistory(): LLMHistoryItem[] {
    return (this.chatSession?.getHistory() ?? []).filter(
      (message) => message.role !== "system",
    );
  }

  private getHistoryLimit(): number {
    const limit = this.config.store.aiAgent?.historyLimit;
    return typeof limit === "number" && limit >= 1 ? Math.floor(limit) : 5;
  }

  get historyAvailable(): boolean {
    return this.sessionStore.available;
  }

  /** True only when the working area actually holds the live session. */
  get hasLiveSession(): boolean {
    return this.messages.some(
      (message) => message.role === "user" || message.role === "assistant",
    );
  }

  get isViewingActiveSession(): boolean {
    return this.historyViewerSession?.id === SessionStore.ACTIVE_ID;
  }

  isCurrentSession(sessionId: string): boolean {
    return sessionId === SessionStore.ACTIVE_ID && this.hasLiveSession;
  }

  toggleHistory(): void {
    this.historyOpen = !this.historyOpen;
    if (this.historyOpen) {
      this.refreshHistoryList();
    }
  }

  /** Closes the history dropdown when clicking outside of it or pressing Escape. */
  private handleDocumentClick = (event: MouseEvent): void => {
    if (!this.historyOpen) {
      return;
    }
    const target = event.target as Node | null;
    const menu = this.historyMenu?.nativeElement;
    if (menu && target && menu.contains(target)) {
      return;
    }
    this.historyOpen = false;
  };

  private handleDocumentKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this.historyOpen) {
      this.historyOpen = false;
    }
  };

  private refreshHistoryList(): void {
    this.historySessions = this.sessionStore.listArchive();
  }

  formatSessionDate(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return iso;
    }
    return date.toLocaleString();
  }

  openHistorySession(id: string): void {
    const session = this.sessionStore.readArchive(id);
    if (!session) {
      this.historyError = "This session is no longer available.";
      this.refreshHistoryList();
      return;
    }

    this.historyError = null;
    this.historyViewerSession = session;
    const view = this.buildHistoryView(session.messages);
    this.historyViewerMessages = view.messages;
    this.historyViewerToolCalls = view.toolCalls;
    this.historyViewerOpen = true;
    this.historyOpen = false;
    setTimeout(() => {
      const container = this.historyMessagesContainer?.nativeElement;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    }, 0);
  }

  closeHistoryViewer(): void {
    this.historyViewerOpen = false;
    this.historyViewerSession = null;
    this.historyViewerMessages = [];
  }

  deleteHistorySession(): void {
    const session = this.historyViewerSession;
    if (!session) {
      return;
    }
    this.sessionStore.deleteArchive(session.id);
    this.closeHistoryViewer();
    this.refreshHistoryList();
  }

  /** Appends an archived session to the working area and continues there. */
  restoreHistorySession(): void {
    const session = this.historyViewerSession;
    if (!session || !this.chatSession) {
      return;
    }

    this.cancelPendingApprovals();
    this.cancelPendingUserInputs();
    this.clearStreamingDrafts();

    const source = session.messages.filter(
      (message) => message.role !== "system",
    );
    const merged = [...this.getConversationalHistory(), ...source];
    this.chatSession.setHistory(merged);
    this.hydrateMessages(merged);
    this.sessionUsage = session.usage
      ? { ...session.usage }
      : emptySessionUsage();
    // The restored content is written to disk only once the user sends a new
    // message (debounced auto-save), so restoring into an empty chat does not
    // immediately spawn another saved session.
    this.closeHistoryViewer();
    this.focusPrompt();
    setTimeout(() => {
      const container = this.messagesContainer?.nativeElement;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    }, 0);
  }

  /** Rebuilds the rendered chat view models from a persisted history. */
  private hydrateMessages(history: LLMHistoryItem[]): void {
    const view = this.buildHistoryView(history);
    this.messages = view.messages;
    this.toolCalls = view.toolCalls;
  }

  /**
   * Rebuilds render-ready chat messages and tool-call cards from a persisted
   * history, so the history viewer mirrors the live chat layout.
   */
  private buildHistoryView(history: LLMHistoryItem[]): {
    messages: ChatMessageViewModel[];
    toolCalls: ToolCallViewModel[];
  } {
    const toolCalls: ToolCallViewModel[] = [];
    const toolCallsById = new Map<
      string,
      { id: string; name: string; args: any; output: string | null }
    >();

    // First pass: collect assistant tool_calls and their metadata.
    for (const message of history) {
      if (message.role === "assistant" && message.tool_calls?.length) {
        for (const call of message.tool_calls) {
          const id = call.id || this.generateId("tool");
          let args: any = {};
          try {
            args = call.function?.arguments
              ? JSON.parse(call.function.arguments)
              : {};
          } catch {
            args = {};
          }
          toolCallsById.set(id, {
            id,
            name: call.function?.name || "unknown",
            args,
            output: null,
          });
        }
      }
    }

    // Second pass: attach tool outputs to their originating tool call.
    for (const message of history) {
      if (message.role === "tool" && message.tool_call_id) {
        const entry = toolCallsById.get(message.tool_call_id);
        if (entry) {
          entry.output = this.historyContentToText(message.content);
        }
      }
    }

    for (const entry of toolCallsById.values()) {
      toolCalls.push(
        this.toToolCallViewModel(entry.id, entry.name, entry.args, {
          status: "completed",
          output: entry.output,
          errorMessage: null,
        }),
      );
    }

    const messages: ChatMessageViewModel[] = [];
    for (const message of history) {
      if (message.role === "system" || message.role === "tool") {
        continue;
      }
      const content = this.historyContentToText(message.content);
      const toolCallIds =
        message.role === "assistant" && message.tool_calls?.length
          ? message.tool_calls.map((call) => call.id).filter(Boolean)
          : undefined;
      if (!content && !toolCallIds?.length) {
        continue;
      }
      messages.push({
        id: this.generateId(message.role),
        role: message.role as ChatRole,
        content,
        streaming: false,
        collapsed: message.role === "reasoning",
        toolCallIds,
      });
    }

    return { messages, toolCalls };
  }

  private migrateForceReadHotkey(): void {
    const store = this.config.store as any;
    const current = store.hotkeys?.["force-read-terminal"] as string[] | undefined;
    if (!current?.length) {
      return;
    }

    const legacy = ["Ctrl-Alt-P", "Cmd-Shift-P"];
    const migrated = current.map((key) =>
      legacy.includes(key)
        ? key.replace(/-P$/, "-Space")
        : key,
    );

    if (migrated.some((key, index) => key !== current[index])) {
      store.hotkeys["force-read-terminal"] = migrated;
      this.config.save();
    }
  }

  getHotkeyLabel(hotkeyId: string): string {
    const keys = this.config.store.hotkeys?.[hotkeyId];
    return keys?.length ? keys[0].replace(/-/g, '+') : '';
  }

  formatToolArgs(args: any): string {
    try {
      return JSON.stringify(args ?? {}, null, 2);
    } catch {
      return String(args);
    }
  }

  getToolCalls(
    toolCallIds?: string[],
    source: ToolCallViewModel[] = this.toolCalls,
  ): ToolCallViewModel[] {
    if (!toolCallIds?.length) {
      return [];
    }

    return toolCallIds
      .map((id) => source.find((toolCall) => toolCall.id === id))
      .filter((toolCall): toolCall is ToolCallViewModel => Boolean(toolCall));
  }

  private initializeSession(): void {
    const endpoint = this.getEndpoint();
    if (!endpoint || !this.terminal || !this.frontend) {
      this.chatSession = null;
      this.sessionTools = [];
      return;
    }

    this.sessionTools = [
      new GetTerminalLinesTool(this.frontend, this.terminalContext, this.commandMonitor),
      new RunShellCommandTool(this.terminal, this.commandMonitor),
      new CancelCommandTool(this.terminal, this.commandMonitor),
      new AskUserTool((toolCallId, args, signal) =>
        this.requestUserAnswer(toolCallId, args, signal),
      ),
    ];

    this.statusSubscription?.unsubscribe();
    const monitor = this.commandMonitor.get(this.frontend);
    if (monitor) {
      this.statusSubscription = monitor.status$.subscribe((snapshot) => {
        this.commandState = snapshot.state;
        this.commandElapsedMs = snapshot.elapsedMs;
        this.commandHasIntegration = snapshot.hasShellIntegration;
      });
    } else {
      this.statusSubscription = null;
    }

    this.chatSession = new LLMChatSession(
      endpoint,
      buildSystemPrompt(this.getAdditionalSystemPrompt()),
      this.sessionTools,
      this.getApiToken(),
      this.getModel(),
      this.getAdditionalRequestParameters(),
      this.initialHistory,
      this.includeUsageInStream,
    );
    this.initialHistory = undefined;
  }

  private getEndpoint(): string {
    return this.config.store.aiAgent?.llmEndpoint?.trim?.() ?? "";
  }

  private shouldAutoApproveLowRiskCommand(args: any): boolean {
    if (!this.config.store.aiAgent?.autoApproveLowRiskCommands) {
      return false;
    }

    return this.getNormalizedRiskLevel(args) === "low";
  }

  private getAdditionalRequestParameters(): Record<string, any> {
    const params = this.config.store.aiAgent?.additionalRequestParameters;
    return this.isPlainObject(params) ? params : {};
  }

  private getApiToken(): string {
    return this.config.store.aiAgent?.apiToken?.trim?.() ?? "";
  }

  private getModel(): string {
    return this.config.store.aiAgent?.model?.trim?.() || "default";
  }

  private getAdditionalSystemPrompt(): string {
    return this.config.store.aiAgent?.additionalSystemPrompt?.trim?.() ?? "";
  }

  private appendStreamingToken(
    role: "assistant" | "reasoning",
    token: string,
  ): void {
    const messageIdField =
      role === "assistant"
        ? "streamingAssistantMessageId"
        : "streamingReasoningMessageId";

    let messageId = this[messageIdField];
    if (!messageId) {
      messageId = this.generateId(role);
      this[messageIdField] = messageId;
      this.messages = [
        ...this.messages,
        {
          id: messageId,
          role,
          content: token,
          streaming: true,
          collapsed: role === "reasoning",
        },
      ];
    } else {
      this.messages = this.messages.map((message) =>
        message.id === messageId
          ? { ...message, content: `${message.content}${token}` }
          : message,
      );
    }

    this.scrollMessagesToBottom();
  }

  private commitHistoryMessage(message: LLMHistoryItem): void {
    if (message.role === "system" || message.role === "user") {
      return;
    }

    if (message.role === "assistant") {
      this.finalizeStreamingMessage(
        "assistant",
        this.historyContentToText(message.content),
        {
          toolCallIds: message.tool_calls?.map((toolCall) => toolCall.id) ?? [],
        },
      );
      return;
    }

    if (message.role === "reasoning") {
      this.finalizeStreamingMessage(
        "reasoning",
        this.historyContentToText(message.content),
      );
      return;
    }

    if (message.role === "tool") {
      const toolCallId = message.tool_call_id ?? null;
      if (toolCallId) {
        const existingToolCall = this.toolCalls.find(
          (item) => item.id === toolCallId,
        );
        if (existingToolCall) {
          this.upsertToolCall({
            ...existingToolCall,
            output: this.historyContentToText(message.content),
          });
        }
      }
    }
  }

  private finalizeStreamingMessage(
    role: "assistant" | "reasoning",
    content: string,
    extra: Partial<ChatMessageViewModel> = {},
  ): void {
    const messageId =
      role === "assistant"
        ? this.streamingAssistantMessageId
        : this.streamingReasoningMessageId;

    if (messageId) {
      this.messages = this.messages.map((message) =>
        message.id === messageId
          ? { ...message, content, streaming: false, ...extra }
          : message,
      );
    } else {
      this.appendMessage({
        id: this.generateId(role),
        role,
        content,
        streaming: false,
        collapsed: role === "reasoning",
        ...extra,
      });
    }

    if (role === "assistant") {
      this.streamingAssistantMessageId = null;
    } else {
      this.streamingReasoningMessageId = null;
    }
  }

  private appendMessage(message: ChatMessageViewModel): void {
    this.messages = [...this.messages, message];
    this.scrollMessagesToBottom();
  }

  private upsertToolCall(toolCall: ToolCallViewModel): void {
    const existingIndex = this.toolCalls.findIndex(
      (item) => item.id === toolCall.id,
    );
    if (existingIndex === -1) {
      this.toolCalls = [...this.toolCalls, toolCall];
    } else {
      const next = [...this.toolCalls];
      next[existingIndex] = {
        ...next[existingIndex],
        ...toolCall,
      };
      this.toolCalls = next;
    }

    this.scrollMessagesToBottom();
  }

  private toToolCallViewModel(
    id: string,
    name: string,
    args: any,
    state: Pick<ToolCallViewModel, "status" | "output" | "errorMessage">,
  ): ToolCallViewModel {
    return {
      id,
      name,
      args,
      status: state.status,
      output: state.output,
      errorMessage: state.errorMessage,
      outputCollapsed: true,
      command: this.getToolArg(args, "command"),
      riskLevel: this.getToolArg(args, "risk_level"),
      explanation: this.getToolArg(args, "explanation"),
      question: this.getToolArg(args, "question"),
      choices: this.getStringArrayToolArg(args, "choices"),
    };
  }

  private mustGetToolCall(toolCallId: string): ToolCallViewModel {
    const toolCall = this.toolCalls.find((item) => item.id === toolCallId);
    if (!toolCall) {
      throw new Error(`Tool call not found: ${toolCallId}`);
    }
    return toolCall;
  }

  private getToolExecutionState(output: string): ToolExecutionState | null {
    if (
      output === "Command approved. Sending to terminal..." ||
      output === "Terminal input received. Waiting for the command to finish..."
    ) {
      return {
        status: "executing",
        output,
      };
    }

    if (
      output ===
      "Waiting for secure input in the terminal. Focus the terminal tab and complete the prompt there."
    ) {
      return {
        status: "awaiting_terminal_input",
        output,
      };
    }

    if (output === "Waiting for user input in the agent panel.") {
      return {
        status: "awaiting_user_input",
        output,
      };
    }

    return null;
  }

  private getToolArg(args: any, key: string): string | null {
    const value = args?.[key];
    return typeof value === "string" && value.trim().length > 0 ? value : null;
  }

  private getNormalizedRiskLevel(args: any): string | null {
    return this.getToolArg(args, "risk_level")?.trim().toLowerCase() ?? null;
  }

  private getStringArrayToolArg(args: any, key: string): string[] {
    const value = args?.[key];
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length > 0);
  }

  private isPlainObject(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  get hideTerminalOutput(): boolean {
    return !!this.config.store.aiAgent?.hideTerminalOutput;
  }

  get showTokenUsage(): boolean {
    return this.config.store.aiAgent?.showTokenUsage !== false;
  }

  private get includeUsageInStream(): boolean {
    return this.config.store.aiAgent?.includeUsageInStream !== false;
  }

  get usageSummary(): string {
    return summarizeUsage(this.sessionUsage);
  }

  formatTokens(count: number): string {
    return formatTokens(count);
  }

  formatCost(amount: number): string {
    return formatCost(amount, this.sessionUsage.currency);
  }

  /** Formats a persisted session's usage for the history list/viewer. */
  formatSessionUsage(usage?: SessionUsage): string {
    if (!usage || usage.totalTokens === 0) {
      return "";
    }
    return summarizeUsage(usage);
  }

  private historyContentToText(content: LLMHistoryItem["content"]): string {
    if (typeof content === "string") {
      return content;
    }

    if (Array.isArray(content)) {
      return content
        .map((item) => {
          if (typeof item === "string") {
            return item;
          }

          if (item?.type === "text") {
            return item.text ?? "";
          }

          if (item?.type === "image_url") {
            return "[image]";
          }

          return JSON.stringify(item);
        })
        .join("\n");
    }

    if (content == null) {
      return "";
    }

    return String(content);
  }

  private clearStreamingDrafts(): void {
    if (this.streamingAssistantMessageId) {
      this.messages = this.messages.filter(
        (message) => message.id !== this.streamingAssistantMessageId,
      );
      this.streamingAssistantMessageId = null;
    }

    if (this.streamingReasoningMessageId) {
      this.messages = this.messages.filter(
        (message) => message.id !== this.streamingReasoningMessageId,
      );
      this.streamingReasoningMessageId = null;
    }
  }

  private finalizeStreamingDrafts(): void {
    if (this.streamingAssistantMessageId) {
      this.messages = this.messages.map((message) =>
        message.id === this.streamingAssistantMessageId
          ? { ...message, streaming: false }
          : message,
      );
      this.streamingAssistantMessageId = null;
    }

    if (this.streamingReasoningMessageId) {
      this.messages = this.messages.map((message) =>
        message.id === this.streamingReasoningMessageId
          ? { ...message, streaming: false }
          : message,
      );
      this.streamingReasoningMessageId = null;
    }
  }

  private markActiveToolCallsStopped(): void {
    this.toolCalls = this.toolCalls.map((toolCall) =>
      toolCall.status === "awaiting_approval" ||
      toolCall.status === "awaiting_user_input" ||
      toolCall.status === "awaiting_terminal_input" ||
      toolCall.status === "still_running" ||
      toolCall.status === "executing"
        ? {
            ...toolCall,
            status: "blocked",
            output: toolCall.output
              ? `${toolCall.output}\nStopped by the user.`
              : "Stopped by the user.",
            errorMessage: null,
          }
        : toolCall,
    );
  }

  get hasExecutingShellCommand(): boolean {
    return this.toolCalls.some(
      (toolCall) =>
        toolCall.name === "run_shell_command" &&
        toolCall.status === "executing",
    );
  }

  /** Template label for the current command state badge. */
  get commandStateLabel(): string {
    switch (this.commandState) {
      case "running":
        return `Running (${this.commandElapsedLabel})`;
      case "still_running":
        return "Quiet (still running?)";
      case "awaiting_input":
        return "Waiting for input";
      case "alt_screen":
        return "TUI / pager";
      case "daemon_ready":
        return "Server ready";
      case "context_changed":
        return "Session changed";
      default:
        return "";
    }
  }

  private isAbortError(error: unknown): boolean {
    return (
      (error instanceof DOMException && error.name === "AbortError") ||
      (error instanceof Error && error.name === "AbortError")
    );
  }

  private cancelPendingApprovals(): void {
    for (const approval of this.pendingToolApprovals.values()) {
      if (!approval.settled) {
        approval.settled = true;
        approval.resolve(false);
      }
    }
    this.pendingToolApprovals.clear();
  }

  private requestUserAnswer(
    toolCallId: string,
    args: { question: string; choices?: string[] },
    signal?: AbortSignal,
  ): Promise<string> {
    const toolCall = this.toolCalls.find((item) => item.id === toolCallId);
    if (
      !toolCall ||
      toolCall.name !== "ask_user" ||
      toolCall.question !== args.question
    ) {
      throw new Error("Unable to present ask_user prompt in the panel.");
    }

    return new Promise<string>((resolve, reject) => {
      const request: PendingUserInputRequest = {
        resolve: (answer) => {
          cleanup();
          resolve(answer);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        settled: false,
        draftAnswer: "",
      };

      const cleanup = () => {
        request.settled = true;
        if (request.abortHandler) {
          signal?.removeEventListener("abort", request.abortHandler);
        }
        this.pendingUserInputs.delete(toolCallId);
      };

      if (signal) {
        request.abortHandler = () => {
          request.reject(new DOMException("Operation was aborted.", "AbortError"));
        };
        signal.addEventListener("abort", request.abortHandler, { once: true });
      }

      this.pendingUserInputs.set(toolCallId, request);
      this.scrollMessagesToBottom();
      setTimeout(() => this.askUserInput?.nativeElement?.focus(), 0);
    });
  }

  private cancelPendingUserInputs(): void {
    for (const request of this.pendingUserInputs.values()) {
      if (!request.settled) {
        request.reject(new DOMException("Operation was aborted.", "AbortError"));
      }
    }
    this.pendingUserInputs.clear();
  }

  private generateId(prefix: string): string {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  private resetTextareaHeight(): void {
    const textarea = this.promptInput?.nativeElement;
    if (textarea) {
      textarea.style.height = "38px";
    }
  }

  public focusPrompt(): void {
    setTimeout(() => this.promptInput?.nativeElement?.focus(), 0);
  }

  public onMessagesScroll(): void {
    const container = this.messagesContainer?.nativeElement;
    if (!container) return;
    const threshold = 80;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    this.userIsNearBottom = distanceFromBottom < threshold;
  }

  private scrollMessagesToBottom(): void {
    if (!this.userIsNearBottom) return;
    setTimeout(() => {
      const container = this.messagesContainer?.nativeElement;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    }, 0);
  }
}
