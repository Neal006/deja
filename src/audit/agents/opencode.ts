/**
 * OpenCode adapter (github.com/anomalyco/opencode, checked against OpenCode 2.5.0).
 *
 * OpenCode 2.x keeps all history in one SQLite database,
 * `$XDG_DATA_HOME/opencode/opencode.db` (default `~/.local/share/opencode`):
 *   - `session_v2`: one row per session (`id`, `directory`, `time_updated`).
 *   - `session_message`: one row per message, ordered by `seq`. `type` is user,
 *     synthetic, assistant, compaction, idle, model-switched or system, and
 *     `data` is JSON. User and synthetic messages carry `text`; an assistant
 *     message carries `model.id` and `content`, a list of text, reasoning and
 *     tool parts.
 *   - `session_part`: assistant parts split out of `content`, ordered by
 *     `ordinal`. They come before any inline `content`, as OpenCode reads them
 *     (`packages/core/src/session/history.ts`, `withParts`).
 * A tool part is `{ type: "tool", id, name, state: { input, content: [{ type: "text", text }], error } }`.
 * A completed compaction replaces everything before it with its `summary`, so it
 * starts a new segment.
 *
 * Sessions are listed as `<db>#<session id>`. Reading needs node:sqlite (Node 22.13+).
 *
 * shortcut: the kept messages a compaction rebuilds as text (`metadata.keepID`) are not replayed, and databases from before OpenCode 2.x (no `session_v2`) are refused; add both if users ask.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ContentBlock, Message, ToolResultBlock } from "../../anthropic/types.js";
import type { DiscoverOptions, Found } from "../discover.js";
import type { Segment, Transcript } from "../transcript.js";
import type { AgentAdapter } from "./index.js";

/** A `session_message` row, as read from SQLite. */
export interface MessageRow {
  id: string;
  type: string;
  time_created: number;
  data: string;
}

/** A `session_part` row, as read from SQLite. */
export interface PartRow {
  message_id: string;
  data: string;
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A tool part's output: its text content, or the error message when it failed. */
function output(state: Json | undefined): string {
  if (Array.isArray(state?.content)) return state.content.map((c) => (typeof obj(c)?.text === "string" ? (obj(c)!.text as string) : "")).join("");
  if (typeof state?.error === "string") return state.error;
  const msg = obj(state?.error)?.message;
  return typeof msg === "string" ? msg : "";
}

/** Rebuild one session's conversation from its rows (messages in `seq` order, parts in `ordinal` order). */
export function parseOpenCodeSession(messages: readonly MessageRow[], parts: readonly PartRow[], path = "<memory>"): Transcript {
  const t: Transcript = { path, segments: [] };
  const split = new Map<string, unknown[]>();
  for (const p of parts) {
    const list = split.get(p.message_id) ?? [];
    list.push(parseJson(p.data));
    split.set(p.message_id, list);
  }
  const models = new Map<string, number>();
  let seg: Segment = { messages: [], times: [] };
  const close = (compacted: boolean) => {
    if (seg.messages.length > 0) t.segments.push(compacted ? { ...seg, compacted } : seg);
    seg = { messages: [], times: [] };
  };
  const push = (m: Message, time: number | undefined) => {
    seg.messages.push(m);
    seg.times.push(time);
    if (time === undefined) return;
    t.start = Math.min(t.start ?? time, time);
    t.end = Math.max(t.end ?? time, time);
  };
  const text = (s: unknown): ContentBlock[] => (typeof s === "string" && s.trim() ? [{ type: "text", text: s }] : []);

  for (const row of messages) {
    const d = obj(parseJson(row.data));
    if (!d) continue;
    const time = Number.isFinite(row.time_created) ? row.time_created : undefined;
    if (row.type === "user" || row.type === "synthetic") {
      const content = text(d.text);
      if (content.length) push({ role: "user", content }, time);
    } else if (row.type === "compaction") {
      if (d.status !== "completed") continue;
      close(true);
      const content = text(d.summary);
      if (content.length) push({ role: "user", content }, time);
    } else if (row.type === "assistant") {
      const model = obj(d.model)?.id;
      if (typeof model === "string") models.set(model, (models.get(model) ?? 0) + 1);
      const content: ContentBlock[] = [];
      const results: ToolResultBlock[] = [];
      for (const raw of [...(split.get(row.id) ?? []), ...(Array.isArray(d.content) ? d.content : [])]) {
        const p = obj(raw);
        if (p?.type === "text") content.push(...text(p.text));
        if (p?.type !== "tool" || typeof p.id !== "string" || typeof p.name !== "string") continue;
        const state = obj(p.state);
        content.push({ type: "tool_use", id: p.id, name: p.name, input: obj(state?.input) ?? {} });
        results.push({ type: "tool_result", tool_use_id: p.id, content: output(state) });
      }
      if (content.length) push({ role: "assistant", content }, time);
      if (results.length) push({ role: "user", content: results }, time);
    }
  }
  close(false);
  let best = 0;
  for (const [m, n] of models) {
    if (n > best) {
      best = n;
      t.model = m;
    }
  }
  return t;
}

/** The database `--dir` points at: the file itself, or `opencode.db` inside the folder. */
const dbPath = (root: string): string => (root.endsWith(".db") ? root : join(root, "opencode.db"));

/** Open the database read-only, or explain why we can't. Returns undefined when there is no database. */
function open(db: string): DatabaseSync | undefined {
  if (!existsSync(db)) return undefined;
  // Silence node:sqlite's one-time ExperimentalWarning, which would land in the middle of the report.
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  let sqlite: typeof import("node:sqlite") | undefined;
  try {
    sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
  } catch {
    sqlite = undefined;
  } finally {
    process.emitWarning = emit;
  }
  if (!sqlite?.DatabaseSync) throw new Error(`reading OpenCode history needs Node 22.13 or newer (node:sqlite); this is Node ${process.versions.node}`);
  const conn = new sqlite.DatabaseSync(db, { readOnly: true });
  // Parallel audit workers each open the file; when OpenCode left a WAL behind, the first reader rebuilds its index
  // under an exclusive lock and the others get SQLITE_BUSY. Wait for it instead of dropping their sessions.
  conn.exec("PRAGMA busy_timeout = 10000");
  return conn;
}

export const opencodeAdapter: AgentAdapter = {
  id: "opencode",
  name: "OpenCode",

  defaultDir(env = process.env): string {
    return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode");
  },

  // History is a database, read through discover() and load(); there is no per-file text to parse.
  parse(_text: string, path = "<memory>"): Transcript {
    return { path, segments: [] };
  },

  discover(root: string, opts: DiscoverOptions): Found[] {
    const file = dbPath(root);
    const db = open(file);
    if (!db) return [];
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").get()) {
        throw new Error(`${file} is from OpenCode 1.x; deja reads OpenCode 2.x history`);
      }
      const rows = db
        .prepare(
          `SELECT s.id, s.directory, s.time_updated AS mtime, COUNT(m.id) AS size
           FROM session_v2 s LEFT JOIN session_message m ON m.session_id = s.id
           WHERE s.time_updated >= ? GROUP BY s.id ORDER BY s.time_updated DESC`,
        )
        .all(opts.since ?? 0) as Array<{ id: string; directory: string; mtime: number; size: number }>;
      const out = rows
        .filter((r) => r.size > 0 && (!opts.match || r.directory.includes(opts.match)))
        .map((r) => ({ path: `${file}#${r.id}`, mtime: r.mtime, size: r.size }));
      return opts.limit !== undefined ? out.slice(0, opts.limit) : out;
    } finally {
      db.close();
    }
  },

  load(path: string): Transcript {
    const at = path.lastIndexOf("#");
    const id = path.slice(at + 1);
    const db = at > 0 ? open(path.slice(0, at)) : undefined;
    if (!db) return { path, segments: [] };
    try {
      const t = parseOpenCodeSession(
        db.prepare("SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq").all(id) as unknown as MessageRow[],
        db.prepare("SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal").all(id) as unknown as PartRow[],
        path,
      );
      const s = db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(id) as { directory?: string } | undefined;
      return { ...t, sessionId: id, cwd: s?.directory };
    } finally {
      db.close();
    }
  },
};
