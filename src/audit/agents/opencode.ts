/**
 * OpenCode agent adapter.
 *
 * Parses OpenCode session transcripts stored as JSONL under:
 *   - `$OPENCODE_HOME/storage/session`
 *   - `$XDG_DATA_HOME/opencode/storage/session`
 *   - `~/.local/share/opencode/storage/session`
 *
 * Supports OpenAI-compatible message records (`role: "user" | "assistant" | "tool"`
 * with `tool_calls` / `tool_call_id`).
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, Message, ToolResultBlock, ToolUseBlock } from "../../anthropic/types.js";
import type { Segment, Transcript } from "../transcript.js";
import type { AgentAdapter } from "./index.js";

interface OpenCodeToolCall {
  id?: unknown;
  type?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  } | null;
}

interface OpenCodeRecord {
  role?: unknown;
  content?: unknown;
  created_at?: unknown;
  timestamp?: unknown;
  tool_calls?: unknown;
  tool_call_id?: unknown;
}

const ARG_ALIAS: Record<string, string> = {
  file_path: "path",
  filePath: "path",
  Path: "path",
  cmd: "command",
  CommandLine: "command",
};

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

function parseTimestamp(rec: OpenCodeRecord): number | undefined {
  const raw = rec.created_at ?? rec.timestamp;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function parseOpenCodeTranscript(text: string, path = "<memory>"): Transcript {
  const t: Transcript = { path, segments: [] };
  const messages: Message[] = [];
  const times: Array<number | undefined> = [];
  let callSeq = 0;

  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let rec: OpenCodeRecord | null;
    try {
      rec = JSON.parse(raw) as OpenCodeRecord | null;
    } catch {
      continue;
    }
    if (rec === null || typeof rec !== "object" || Array.isArray(rec)) continue;

    const ts = parseTimestamp(rec);
    if (ts !== undefined) {
      t.start = t.start === undefined ? ts : Math.min(t.start, ts);
      t.end = t.end === undefined ? ts : Math.max(t.end, ts);
    }

    if (rec.role === "user") {
      const content = typeof rec.content === "string" ? rec.content.trim() : "";
      if (content) {
        messages.push({ role: "user", content: [{ type: "text", text: content }] });
        times.push(ts);
      }
    } else if (rec.role === "assistant") {
      const blocks: ContentBlock[] = [];
      if (typeof rec.content === "string" && rec.content) {
        blocks.push({ type: "text", text: rec.content });
      }
      const calls = Array.isArray(rec.tool_calls) ? (rec.tool_calls as OpenCodeToolCall[]) : [];
      for (const call of calls) {
        if (!call || typeof call !== "object" || !call.function || typeof call.function.name !== "string") continue;
        const id = typeof call.id === "string" && call.id ? call.id : `oc_call_${callSeq++}`;
        blocks.push({
          type: "tool_use",
          id,
          name: call.function.name,
          input: parseToolArgs(call.function.arguments),
        } as ToolUseBlock);
      }
      if (blocks.length > 0) {
        messages.push({ role: "assistant", content: blocks });
        times.push(ts);
      }
    } else if (rec.role === "tool") {
      if (typeof rec.tool_call_id !== "string" || !rec.tool_call_id) continue;
      const content = typeof rec.content === "string" ? rec.content : "";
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

export const opencodeAdapter: AgentAdapter = {
  id: "opencode",
  name: "OpenCode",
  extensions: [".jsonl"],

  defaultDir(env = process.env): string {
    if (env.OPENCODE_HOME) return join(env.OPENCODE_HOME, "storage", "session");
    const xdg = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
    return join(xdg, "opencode", "storage", "session");
  },

  parse(text: string, path = "<memory>"): Transcript {
    return parseOpenCodeTranscript(text, path);
  },
};
