import * as fs from "fs";
import * as path from "path";
import { LLMHistoryItem } from "./llm_chat_session";
import { SessionUsage } from "./pricing";

/** Metadata describing a persisted chat session. */
export interface StoredSessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  usage?: SessionUsage;
}

/** A fully persisted chat session including its message history. */
export interface StoredSession extends StoredSessionSummary {
  messages: LLMHistoryItem[];
}

const ACTIVE_FILE = "active.json";
const ARCHIVE_PREFIX = "session-";
const TITLE_MAX_LENGTH = 80;

/**
 * Persists chat sessions as JSON files on disk.
 *
 * Layout (relative to the Tabby config directory):
 *   <config dir>/ai-agent/sessions/active.json
 *   <config dir>/ai-agent/sessions/session-<id>.json
 *
 * The store operates synchronously on purpose: writes are small, infrequent
 * (debounced by the caller) and synchronous fs avoids interleaved writes.
 */
export class SessionStore {
  private dir: string | null;

  constructor(configPath: string | null) {
    this.dir = configPath
      ? path.join(path.dirname(configPath), "ai-agent", "sessions")
      : null;

    if (this.dir) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
      } catch {
        this.dir = null;
      }
    }
  }

  /** Whether the store can persist anything on this host. */
  get available(): boolean {
    return this.dir !== null;
  }

  /** Absolute path of the sessions directory, or null when unavailable. */
  get directory(): string | null {
    return this.dir;
  }

  /** Persists the current working session (fixed id, overwritten each time). */
  saveActive(
    messages: LLMHistoryItem[],
    limit: number,
    usage?: SessionUsage,
  ): void {
    if (!this.dir) {
      return;
    }

    const now = new Date().toISOString();
    const existing = this.readActive();
    const session: StoredSession = {
      id: "active",
      title: buildTitle(messages),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      messageCount: countMessages(messages),
      ...(usage ? { usage } : {}),
      messages,
    };

    this.writeFile(ACTIVE_FILE, session);
    this.enforceLimit(limit);
  }

  /** Returns the persisted active session, or null when none exists. */
  readActive(): StoredSession | null {
    return this.readFile(ACTIVE_FILE);
  }

  /**
   * Copies the active session into the archive under a fresh id, then clears
   * it from the working area. Called when the user clears the chat.
   */
  archiveActive(
    messages: LLMHistoryItem[],
    limit: number,
    usage?: SessionUsage,
  ): void {
    if (!this.dir) {
      return;
    }

    if (!hasUserMessage(messages)) {
      this.clearActive();
      return;
    }

    const now = new Date().toISOString();
    const session: StoredSession = {
      id: `${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 8)}`,
      title: buildTitle(messages),
      createdAt: now,
      updatedAt: now,
      messageCount: countMessages(messages),
      ...(usage ? { usage } : {}),
      messages,
    };

    this.writeFile(`${ARCHIVE_PREFIX}${session.id}.json`, session);
    this.clearActive();
    this.enforceLimit(limit);
  }

  /** Removes the active session file (working area is now empty). */
  clearActive(): void {
    if (!this.dir) {
      return;
    }
    this.removeFile(ACTIVE_FILE);
  }

  /** Id used for the live working session inside the history list. */
  static readonly ACTIVE_ID = "active";

  /** Lists saved sessions, newest first. Includes the live session on top. */
  listArchive(): StoredSessionSummary[] {
    if (!this.dir) {
      return [];
    }

    const summaries: StoredSessionSummary[] = [];

    const active = this.readActive();
    if (active && countMessages(active.messages) > 0) {
      summaries.push({
        id: SessionStore.ACTIVE_ID,
        title: active.title,
        createdAt: active.createdAt,
        updatedAt: active.updatedAt,
        messageCount: active.messageCount,
        usage: active.usage,
      });
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (!entry.startsWith(ARCHIVE_PREFIX) || !entry.endsWith(".json")) {
        continue;
      }
      const session = this.readFile(entry);
      if (session) {
        summaries.push({
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          messageCount: session.messageCount,
          usage: session.usage,
        });
      }
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Reads a full session by id (live or archived), or null when missing. */
  readArchive(id: string): StoredSession | null {
    if (!this.dir) {
      return null;
    }
    if (id === SessionStore.ACTIVE_ID) {
      return this.readActive();
    }
    return this.readFile(`${ARCHIVE_PREFIX}${id}.json`);
  }

  /** Deletes a session by id (live or archived). */
  deleteArchive(id: string): void {
    if (!this.dir) {
      return;
    }
    if (id === SessionStore.ACTIVE_ID) {
      this.clearActive();
      return;
    }
    this.removeFile(`${ARCHIVE_PREFIX}${id}.json`);
  }

  /** Deletes the oldest archived sessions beyond the provided limit. */
  enforceLimit(limit: number): void {
    if (!this.dir || !Number.isFinite(limit) || limit <= 0) {
      return;
    }

    const archived = this.listArchive().filter(
      (session) => session.id !== SessionStore.ACTIVE_ID,
    );
    if (archived.length <= limit) {
      return;
    }

    for (const session of archived.slice(limit)) {
      this.deleteArchive(session.id);
    }
  }

  private writeFile(fileName: string, session: StoredSession): void {
    if (!this.dir) {
      return;
    }

    const target = path.join(this.dir, fileName);
    const temp = `${target}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(session, null, 2), "utf8");
      fs.renameSync(temp, target);
    } catch {
      this.removeFile(`${fileName}.tmp`);
    }
  }

  private readFile(fileName: string): StoredSession | null {
    if (!this.dir) {
      return null;
    }
    try {
      const raw = fs.readFileSync(path.join(this.dir, fileName), "utf8");
      const parsed = JSON.parse(raw) as StoredSession;
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private removeFile(fileName: string): void {
    if (!this.dir) {
      return;
    }
    try {
      fs.unlinkSync(path.join(this.dir, fileName));
    } catch {
      // Missing files are expected during cleanup.
    }
  }
}

/** Builds a human readable title from the first user message. */
export function buildTitle(messages: LLMHistoryItem[]): string {
  const firstUser = messages.find(
    (message) => message.role === "user" && contentToText(message.content),
  );
  if (!firstUser) {
    return "Empty session";
  }

  const text = contentToText(firstUser.content)
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= TITLE_MAX_LENGTH) {
    return text;
  }
  return `${text.slice(0, TITLE_MAX_LENGTH - 1).trimEnd()}…`;
}

/** Counts conversational messages, ignoring the system prompt. */
export function countMessages(messages: LLMHistoryItem[]): number {
  return messages.filter((message) => message.role !== "system").length;
}

/** Whether the history contains at least one user message. */
export function hasUserMessage(messages: LLMHistoryItem[]): boolean {
  return messages.some((message) => message.role === "user");
}

function contentToText(content: LLMHistoryItem["content"]): string {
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
        return "";
      })
      .join(" ");
  }
  return "";
}
