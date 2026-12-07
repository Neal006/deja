/**
 * xAI Grok agent adapter.
 *
 * Parses OpenAI-compatible JSONL session logs produced by Grok CLI / Grok-backed
 * coding agents, typically stored under `~/.grok/sessions/*.jsonl` (or `$GROK_HOME/sessions`).
 *
 * Each line is a JSON object representing a turn or message:
 *   - `role: "user"` with `content`
 *   - `role: "assistant"` with optional `content` and `tool_calls: [{ id, function: { name, arguments } }]`
 *   - `role: "tool"` with `tool_call_id` and `content`
 *
 * Uses `GROK_BILLING` (1.0x cache write, 0.25x cache read).
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, Message, ToolResultBlock, ToolUseBlock } from "../../anthropic/types.js";
import { GROK_BILLING } from "../billing.js";
import type { Segment, Transcript } from "../transcript.js";
import type { AgentAdapter } from "./index.js";

interface GrokToolCall {
  id?: unknown;
  type?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  } | null;
}

interface GrokRecord {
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

    const ts = parseTimestamp(rec);
    if (ts !== undefined) {
      t.start = t.start === undefined ? ts : Math.min(t.start, ts);
      t.end = t.end === undefined ? ts : Math.max(t.end, ts);
    }

    if (rec.role === "user") {
      const content = extractText(rec.content).trim();
      if (content) {
        messages.push({ role: "user", content: [{ type: "text", text: content }] });
        times.push(ts);
      }
    } else if (rec.role === "assistant") {
      const blocks: ContentBlock[] = [];
      const text = extractText(rec.content);
      if (text) {
        blocks.push({ type: "text", text });
      }
      const calls = Array.isArray(rec.tool_calls) ? (rec.tool_calls as GrokToolCall[]) : [];
      for (const call of calls) {
        if (!call || typeof call !== "object" || !call.function || typeof call.function.name !== "string") continue;
        const id = typeof call.id === "string" && call.id ? call.id : `grok_call_${callSeq++}`;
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
  name: "xAI Grok",
  extensions: [".jsonl"],
  billing: GROK_BILLING,

  defaultDir(env = process.env): string {
    const base = env.GROK_HOME || join(homedir(), ".grok");
    return join(base, "sessions");
  },

  parse(text: string, path = "<memory>"): Transcript {
    return parseGrokTranscript(text, path);
  },
};
