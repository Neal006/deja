/**
 * xAI Grok Build adapter (the `grok` CLI, github.com/xai-org/grok-build).
 *
 * Grok Build keeps one directory per session:
 * `$GROK_HOME/sessions/<encoded-cwd>/<session-id>/chat_history.jsonl` (GROK_HOME
 * defaults to `~/.grok`). The siblings (`updates.jsonl`, `feedback.jsonl`,
 * `rewind_points.jsonl`, `summary.json`) are not conversations and are skipped.
 *
 * Each line of `chat_history.jsonl` is one bare record in one of two formats
 * (grok-build 2bdd1d6a63: `xai-grok-sampling-types/src/{conversation,types}.rs`):
 *   - v1 `ConversationItem`, tagged by `type`: `user` (content parts),
 *     `assistant` (`content` string, `tool_calls: [{ id, name, arguments }]`),
 *     `tool_result` (`tool_call_id`, `content` string). `system`, `reasoning`
 *     and `backend_tool_call` (server-side search) carry no local tool output.
 *   - v0 `ChatRequestMessage` (older sessions), OpenAI style: `role`
 *     user/assistant/tool, `tool_calls: [{ id, function: { name, arguments } }]`.
 *
 * shortcut: records carry no timestamps, so sessions report no date range; read summary.json if dates are needed.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, Message, ToolResultBlock, ToolUseBlock } from "../../anthropic/types.js";
import { GROK_BILLING } from "../billing.js";
import type { Segment, Transcript } from "../transcript.js";
import type { AgentAdapter } from "./index.js";

interface GrokToolCall {
  id?: unknown;
  name?: unknown;
  arguments?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  } | null;
}

interface GrokRecord {
  type?: unknown;
  role?: unknown;
  content?: unknown;
  created_at?: unknown;
  timestamp?: unknown;
  tool_calls?: unknown;
  tool_call_id?: unknown;
}

const ARG_ALIAS: Record<string, string> = {
  cmd: "command",
};

/** v1 `ConversationItem.type` → the v0 role it stands in for. */
const V1_ROLE: Record<string, string> = { user: "user", assistant: "assistant", tool_result: "tool" };

function extractText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("");
  }
  return "";
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[ARG_ALIAS[k] ?? k] = v;
  }
  return out;
}

function parseTimestamp(rec: GrokRecord): number | undefined {
  const raw = rec.created_at ?? rec.timestamp;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function parseGrokTranscript(text: string, path = "<memory>"): Transcript {
  const t: Transcript = { path, segments: [] };
  const messages: Message[] = [];
  const times: Array<number | undefined> = [];
  let callSeq = 0;

  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let rec: GrokRecord | null;
    try {
      rec = JSON.parse(raw) as GrokRecord | null;
    } catch {
      continue;
    }
    if (rec === null || typeof rec !== "object" || Array.isArray(rec)) continue;

    const role = rec.role ?? V1_ROLE[String(rec.type)];
    const ts = parseTimestamp(rec);
    if (ts !== undefined) {
      t.start = t.start === undefined ? ts : Math.min(t.start, ts);
      t.end = t.end === undefined ? ts : Math.max(t.end, ts);
    }

    if (role === "user") {
      const content = extractText(rec.content).trim();
      if (content) {
        messages.push({ role: "user", content: [{ type: "text", text: content }] });
        times.push(ts);
      }
    } else if (role === "assistant") {
      const blocks: ContentBlock[] = [];
      const text = extractText(rec.content);
      if (text) {
        blocks.push({ type: "text", text });
      }
      const calls = Array.isArray(rec.tool_calls) ? (rec.tool_calls as GrokToolCall[]) : [];
      for (const call of calls) {
        if (!call || typeof call !== "object") continue;
        const fn = call.function ?? call; // v0 nests name/arguments under `function`, v1 does not
        if (typeof fn.name !== "string") continue;
        const id = typeof call.id === "string" && call.id ? call.id : `grok_call_${callSeq++}`;
        blocks.push({
          type: "tool_use",
          id,
          name: fn.name,
          input: parseToolArgs(fn.arguments),
        } as ToolUseBlock);
      }
      if (blocks.length > 0) {
        messages.push({ role: "assistant", content: blocks });
        times.push(ts);
      }
    } else if (role === "tool") {
      if (typeof rec.tool_call_id !== "string" || !rec.tool_call_id) continue;
      const content = extractText(rec.content);
      const block: ToolResultBlock = {
        type: "tool_result",
        tool_use_id: rec.tool_call_id,
        content,
      };
      messages.push({ role: "user", content: [block] });
      times.push(ts);
    }
  }

  if (messages.length > 0) {
    const seg: Segment = { messages, times };
    t.segments.push(seg);
  }

  return t;
}

export const grokAdapter: AgentAdapter = {
  id: "grok",
  name: "Grok Build",
  extensions: ["chat_history.jsonl"],
  billing: GROK_BILLING,

  defaultDir(env = process.env): string {
    const base = env.GROK_HOME || join(homedir(), ".grok");
    return join(base, "sessions");
  },

  parse(text: string, path = "<memory>"): Transcript {
    return parseGrokTranscript(text, path);
  },
};
