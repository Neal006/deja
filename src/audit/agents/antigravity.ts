/**
 * Google Antigravity agent adapter.
 *
 * Antigravity stores conversation logs as JSONL at:
 *   ~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
 *
 * Step types:
 *   - USER_INPUT: user request
 *   - PLANNER_RESPONSE: model response containing optional `tool_calls: [...]`
 *   - GENERIC: tool execution result corresponding to a pending tool call
 *
 * When a PLANNER_RESPONSE contains multiple tool calls, subsequent GENERIC
 * lines contain the output for each tool call in sequential order. A FIFO queue
 * maintains exact 1:1 association between each tool_use and its tool_result.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, Message, ToolResultBlock, ToolUseBlock } from "../../anthropic/types.js";
import type { Segment, Transcript } from "../transcript.js";
import type { AgentAdapter } from "./index.js";

interface StepEnvelope {
  step_index?: number;
  source?: "USER_EXPLICIT" | "MODEL" | "SYSTEM";
  type?: "USER_INPUT" | "PLANNER_RESPONSE" | "GENERIC" | string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: Array<{
    name: string;
    args?: Record<string, unknown>;
  }>;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
}

interface PendingCall {
  id: string;
  name: string;
}

/** Record types that carry a tool's output (the call itself lives in a PLANNER_RESPONSE). */
const RESULT_TYPES = new Set([
  "GENERIC",
  "RUN_COMMAND",
  "VIEW_FILE",
  "LIST_DIRECTORY",
  "GREP_SEARCH",
  "SEARCH_WEB",
  "CODE_ACTION",
]);

/** Antigravity names arguments in PascalCase; deja's labels and identity keys read `path` / `command`. */
const ARG_ALIAS: Record<string, string> = { Path: "path", CommandLine: "command" };

/** Antigravity JSON-encodes every argument value (`"\"src/a.ts\""`); decode them and rename the known keys. */
function decodeArgs(args: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof args !== "object" || args === null) return out;
  for (const [k, v] of Object.entries(args)) {
    let val: unknown = v;
    if (typeof v === "string" && v.startsWith('"') && v.endsWith('"')) {
      try {
        val = JSON.parse(v);
      } catch {
        /* keep the raw string */
      }
    }
    out[ARG_ALIAS[k] ?? k] = val;
  }
  return out;
}

export function parseAntigravityTranscript(text: string, path = "<memory>"): Transcript {
  const t: Transcript = { path, segments: [] };
  const messages: Message[] = [];
  const times: Array<number | undefined> = [];

  // Queue of tool calls waiting for their corresponding result record.
  let pendingCalls: PendingCall[] = [];
  let planSeq = 0; // id source when a record carries no step_index

  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let step: StepEnvelope | null;
    try {
      step = JSON.parse(raw) as StepEnvelope | null;
    } catch {
      continue;
    }
    if (step === null || typeof step !== "object") continue;

    // Unparseable stamps become undefined (as in the Claude and Codex parsers): NaN would bill a cold cache as warm.
    const parsed = step.created_at ? Date.parse(step.created_at) : Number.NaN;
    const ts = Number.isFinite(parsed) ? parsed : undefined;
    if (ts !== undefined) {
      t.start = t.start === undefined ? ts : Math.min(t.start, ts);
      t.end = t.end === undefined ? ts : Math.max(t.end, ts);
    }

    if (step.type === "USER_INPUT") {
      // Discard any unmatched pending calls from a previous interrupted turn
      pendingCalls = [];
      const content = step.content?.trim() ?? "";
      if (content) {
        messages.push({
          role: "user",
          content: [{ type: "text", text: content }],
        });
        times.push(ts);
      }
    } else if (step.type === "PLANNER_RESPONSE") {
      pendingCalls = [];
      const blocks: ContentBlock[] = [];
      if (step.content) blocks.push({ type: "text", text: step.content });
      const seq = step.step_index ?? `n${planSeq++}`;
      (Array.isArray(step.tool_calls) ? step.tool_calls : []).forEach((call, idx) => {
        if (!call || typeof call.name !== "string") return;
        const id = `call_${seq}_${idx}`;
        pendingCalls.push({ id, name: call.name });
        blocks.push({ type: "tool_use", id, name: call.name, input: decodeArgs(call.args) } as ToolUseBlock);
      });

      if (blocks.length > 0) {
        messages.push({ role: "assistant", content: blocks });
        times.push(ts);
      }
    } else if (typeof step.type === "string" && RESULT_TYPES.has(step.type)) {
      // Pair by position, whatever the output: an empty one is still the answer to its call.
      const next = pendingCalls.shift();
      if (next) {
        const block: ToolResultBlock = {
          type: "tool_result",
          tool_use_id: next.id,
          content: step.content ?? "",
        };
        messages.push({ role: "user", content: [block] });
        times.push(ts);
      }
    }
  }

  if (messages.length > 0) {
    const seg: Segment = { messages, times };
    t.segments.push(seg);
  }

  return t;
}

export const antigravityAdapter: AgentAdapter = {
  id: "antigravity",
  name: "Google Antigravity",
  // shortcut: reads the clipped transcript.jsonl, never its transcript_full.jsonl sibling, so long outputs under-count; dedupe per conversation once a real capture confirms the format.
  extensions: ["transcript.jsonl"],

  defaultDir(env = process.env): string {
    const gemini = env.GEMINI_HOME || join(homedir(), ".gemini");
    const cli = join(gemini, "antigravity-cli", "brain");
    return existsSync(cli) ? cli : join(gemini, "antigravity", "brain");
  },

  parse(text: string, path = "<memory>"): Transcript {
    return parseAntigravityTranscript(text, path);
  },
};
