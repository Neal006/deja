/**
 * Deterministic checker matrix for the xAI Grok adapter.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import type { ContentBlock, Message, TextBlock, ToolResultBlock, ToolUseBlock } from "../src/anthropic/types.js";
import { grokAdapter } from "../src/audit/agents/grok.js";
import { ADAPTERS, getAdapter, supportedAgents } from "../src/audit/agents/index.js";
import { GROK_BILLING } from "../src/audit/billing.js";
import { discoverTranscripts } from "../src/audit/discover.js";
import { simulate } from "../src/audit/simulate.js";
import type { Transcript } from "../src/audit/transcript.js";
import { toolLabel } from "../src/core/labels.js";

const run = promisify(execFile);
const ROOT = join(__dirname, "..");
const TRANSCRIPT = "sessions/s1.jsonl";

type Status = "ok" | "FAIL" | "n.a.";
type Verdict = string | null | undefined;
interface Cell {
  status: Status;
  why?: string;
}
interface Section {
  cols: string[];
  rows: Map<string, Map<string, Cell>>;
}
const sections = new Map<string, Section>();

function touch(sec: string, row: string, col?: string): void {
  const s: Section = sections.get(sec) ?? { cols: [], rows: new Map() };
  sections.set(sec, s);
  if (!s.rows.has(row)) s.rows.set(row, new Map());
  if (col !== undefined && !s.cols.includes(col)) s.cols.push(col);
}

function check(sec: string, row: string, col: string, fn: () => Verdict | Promise<Verdict>, timeout?: number): void {
  touch(sec, row, col);
  it(
    `${sec} | ${row} × ${col}`,
    async () => {
      let v: Verdict;
      try {
        v = await fn();
      } catch (e) {
        v = `threw: ${(e as Error).message}`;
      }
      const cell: Cell = v === undefined ? { status: "n.a." } : v === null ? { status: "ok" } : { status: "FAIL", why: v };
      sections.get(sec)!.rows.get(row)!.set(col, cell);
      if (v) throw new Error(v);
    },
    timeout,
  );
}

afterAll(() => {
  let ok = 0;
  let bad = 0;
  for (const s of sections.values()) {
    for (const cells of s.rows.values()) {
      for (const c of s.cols) {
        const cell = cells.get(c);
        if (cell?.status === "ok") ok++;
        else if (cell?.status === "FAIL") bad++;
      }
    }
  }
  console.log(`\nGrok matrix: ${ok} ok · ${bad} FAIL\n`);
});

const T0 = Date.UTC(2026, 10, 9, 10, 0, 0);
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();
type CallSpec = [id: string, name: string, args: Record<string, unknown>];
const read = (id: string, p: string): CallSpec => [id, "read_file", { path: p }];
const cmd = (id: string, c: string): CallSpec => [id, "run_command", { command: c }];
const body = (tag: string, n = 60): string =>
  Array.from({ length: n }, (_, k) => `export const ${tag}_${k} = compute(${k}, "payload ${tag}");`).join("\n");

class Log {
  readonly lines: string[] = [];
  raw(line: string): this {
    this.lines.push(line);
    return this;
  }
  user(text: string, sec = 0): this {
    this.lines.push(JSON.stringify({ role: "user", created_at: at(sec), content: text }));
    return this;
  }
  plan(o: { content?: string; calls?: CallSpec[] }, sec: number): this {
    const tool_calls = o.calls?.map(([id, name, args]) => ({
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    }));
    this.lines.push(
      JSON.stringify({
        role: "assistant",
        created_at: at(sec),
        ...(o.content !== undefined ? { content: o.content } : {}),
        ...(tool_calls ? { tool_calls } : {}),
      }),
    );
    return this;
  }
  tool(id: string, content: string, sec: number): this {
    this.lines.push(JSON.stringify({ role: "tool", created_at: at(sec), tool_call_id: id, content }));
    return this;
  }
  get text(): string {
    return this.lines.join("\n");
  }
}

/** Rewrite a v0 (OpenAI-style) log as grok-build v1 `ConversationItem` lines; lines that are not v0 records pass through. */
function toV1(text: string): string {
  const join = (c: unknown): string =>
    typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).join("") : "";
  return text
    .split("\n")
    .map((line) => {
      let o: Record<string, unknown> | null;
      try {
        o = JSON.parse(line) as Record<string, unknown> | null;
      } catch {
        return line;
      }
      if (o === null || typeof o !== "object") return line;
      if (o.role === "user") return JSON.stringify({ type: "user", content: typeof o.content === "string" ? [{ type: "text", text: o.content }] : o.content });
      if (o.role === "tool") return JSON.stringify({ type: "tool_result", tool_call_id: o.tool_call_id, content: join(o.content) });
      if (o.role !== "assistant") return line;
      const calls = Array.isArray(o.tool_calls)
        ? o.tool_calls.map((c: { id?: unknown; function?: { name?: unknown; arguments?: unknown } } | null) => (c ? { id: c.id, name: c.function?.name, arguments: c.function?.arguments } : c))
        : undefined;
      return JSON.stringify({ type: "assistant", content: join(o.content), ...(calls?.length ? { tool_calls: calls } : {}), model_id: "grok-code-fast-1" });
    })
    .join("\n");
}

interface Call {
  id: string;
  name: string;
  ident: string;
  out: string;
}

function oracle(text: string): { calls: Call[]; keep: string[] } {
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  const keep: string[] = [];
  for (const line of text.split("\n")) {
    let o: Record<string, unknown> | null;
    try {
      o = JSON.parse(line) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (o === null || typeof o !== "object" || Array.isArray(o)) continue;
    if (o.role === "user") {
      const c = (typeof o.content === "string" ? o.content : Array.isArray(o.content) ? o.content.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).join("") : "").trim();
      if (c) keep.push(c);
    } else if (o.role === "assistant") {
      const c = (typeof o.content === "string" ? o.content : Array.isArray(o.content) ? o.content.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).join("") : "").trim();
      if (c) keep.push(c);
      for (const tc of Array.isArray(o.tool_calls) ? (o.tool_calls as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } | null }>) : []) {
        if (!tc || !tc.function || typeof tc.function.name !== "string") continue;
        let ident = "";
        try {
          const args = typeof tc.function.arguments === "string" ? JSON.parse(tc.function.arguments) : tc.function.arguments;
          ident = String(args?.command ?? args?.cmd ?? args?.CommandLine ?? args?.path ?? args?.file_path ?? args?.Path ?? "");
        } catch {
          /* ignore */
        }
        const call: Call = { id: typeof tc.id === "string" ? tc.id : "", name: tc.function.name, ident, out: "" };
        calls.push(call);
        if (call.id) byId.set(call.id, call);
      }
    } else if (o.role === "tool" && typeof o.tool_call_id === "string") {
      const call = byId.get(o.tool_call_id);
      if (call) {
        call.out = typeof o.content === "string" ? o.content : Array.isArray(o.content) ? o.content.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).join("") : "";
        if (call.out.trim()) keep.push(call.out.trim());
      }
    }
  }
  return { calls, keep };
}

const msgs = (t: Transcript): Message[] => t.segments.flatMap((s) => s.messages);
const blocks = (m: Message): ContentBlock[] =>
  typeof m.content === "string" ? [{ type: "text", text: m.content } as TextBlock] : m.content;
const allBlocks = (t: Transcript): ContentBlock[] => msgs(t).flatMap(blocks);
const uses = (t: Transcript): ToolUseBlock[] => allBlocks(t).filter((b): b is ToolUseBlock => b.type === "tool_use");
const results = (t: Transcript): ToolResultBlock[] => allBlocks(t).filter((b): b is ToolResultBlock => b.type === "tool_result");
const asText = (c: ToolResultBlock["content"]): string =>
  typeof c === "string" ? c : (c ?? []).map((x) => (typeof (x as { text?: unknown }).text === "string" ? (x as TextBlock).text : "")).join("");

function pairing(t: Transcript, want: Call[]): Verdict {
  const us = uses(t);
  const rs = results(t);
  if (us.length !== want.length) return `expected ${want.length} tool_use(s), got ${us.length}`;
  for (let i = 0; i < want.length; i++) {
    const w = want[i]!;
    const u = us[i]!;
    const got = rs.filter((r) => r.tool_use_id === u.id).map((r) => asText(r.content)).join("");
    if (got !== w.out) return `call ${i + 1} (${w.name}) got wrong output`;
  }
  return null;
}

function keeps(t: Transcript, want: string[]): Verdict {
  const have = new Set<string>();
  for (const b of allBlocks(t)) {
    if (b.type === "text" && typeof (b as TextBlock).text === "string") have.add((b as TextBlock).text.trim());
    if (b.type === "tool_result") have.add(asText((b as ToolResultBlock).content).trim());
  }
  const missing = want.filter((w) => !have.has(w));
  return missing.length ? `${missing.length} log string(s) dropped` : null;
}

function ids(t: Transcript): Verdict {
  const seen = new Set<string>();
  for (const u of uses(t)) {
    if (seen.has(u.id)) return `duplicate tool_use id: ${u.id}`;
    seen.add(u.id);
  }
  return null;
}

function times(t: Transcript): Verdict {
  for (const s of t.segments) {
    if (s.times.length !== s.messages.length) return "times not aligned";
    if (s.times.some((x) => x !== undefined && !Number.isFinite(x))) return "non-finite time";
  }
  return t.start !== undefined && !Number.isFinite(t.start) ? "non-finite start" : null;
}

function labels(t: Transcript, want: Call[]): Verdict {
  const us = uses(t);
  const bad = us.filter((u, i) => want[i] && !toolLabel(u.name, u.input).includes(want[i]!.ident));
  return bad.length ? `${bad.length} calls missing ident in label` : null;
}

function targets(t: Transcript, want: number): Verdict {
  const sim = simulate(t, { strategies: ["baseline", "deja"], billing: GROK_BILLING });
  return sim.targets.size === want ? null : `${sim.targets.size} targets instead of ${want}`;
}

function noPhantomReruns(t: Transcript): Verdict {
  const sim = simulate(t, { strategies: ["baseline", "deja"], billing: GROK_BILLING });
  return (sim.bills?.deja?.reruns ?? 0) === 0 ? null : "phantom reruns reported";
}

function simulates(t: Transcript): Verdict {
  const sim = simulate(t, { strategies: ["baseline", "eager", "dedup", "deja"], billing: GROK_BILLING });
  const us = uses(t);
  const answered = results(t).filter((r) => us.some((u) => u.id === r.tool_use_id)).length;
  return sim.toolResults === answered ? null : `simulate() sees ${sim.toolResults}, expected ${answered}`;
}

type Col = "no-throw" | "pairing" | "keep" | "ids" | "times" | "simulate" | "labels" | "targets" | "no phantom reruns";
interface Scenario {
  id: string;
  text: string;
  only?: Col[];
  targets?: number;
  noReruns?: boolean;
  /** v0 original the oracle reads, for v1 variants. */
  v0?: string;
}
const S: Scenario[] = [];
const add = (id: string, build: (l: Log) => void, extra: Partial<Scenario> = {}): void => {
  const l = new Log();
  build(l);
  S.push({ id, text: l.text, ...extra });
};

const fixture = readFileSync(join(__dirname, "fixtures", "grok", "synthetic-session.jsonl"), "utf8");
S.push({ id: "PR fixture (synthetic-session.jsonl)", text: fixture, targets: 2 });

add("content-part arrays", (l) =>
  l
    .raw(JSON.stringify({ role: "user", created_at: at(0), content: [{ type: "text", text: "Check a.ts" }] }))
    .raw(
      JSON.stringify({
        role: "assistant",
        created_at: at(5),
        content: [{ type: "text", text: "Reading a.ts." }],
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"src/a.ts"}' } }],
      }),
    )
    .raw(JSON.stringify({ role: "tool", created_at: at(10), tool_call_id: "c1", content: [{ type: "text", text: body("a") }] }))
    .raw(JSON.stringify({ role: "assistant", created_at: at(15), content: [{ type: "text", text: "Done." }] })),
);

add("1 call", (l) => l.user("read a").plan({ calls: [read("c1", "src/a.ts")] }, 5).tool("c1", body("a"), 10).plan({ content: "done" }, 15));
add("3 parallel calls", (l) =>
  l.user("go").plan({ calls: [read("c1", "src/a.ts"), read("c2", "src/b.ts"), cmd("c3", "npm test")] }, 5).tool("c1", body("a"), 10).tool("c2", body("b"), 11).tool("c3", "ok", 12).plan({ content: "done" }, 15),
);
add("empty output, 1st of 2", (l) =>
  l.user("go").plan({ calls: [cmd("c1", "mkdir -p build"), cmd("c2", "git status")] }, 5).tool("c1", "", 10).tool("c2", "On branch main", 11).plan({ content: "done" }, 15),
);
add("text + tool call in one turn", (l) =>
  l.user("go").plan({ content: "Let me check.", calls: [read("c1", "src/config.ts")] }, 5).tool("c1", body("c"), 10).plan({ content: "done" }, 15),
);
add("final answer + tool_calls: []", (l) => l.user("go").plan({ calls: [read("c1", "src/a.ts")] }, 5).tool("c1", body("a"), 10).plan({ content: "All done.", calls: [] }, 15));
S.push({ id: "CRLF line endings", text: new Log().user("go").plan({ calls: [read("c1", "src/a.ts")] }, 5).tool("c1", body("a"), 10).plan({ content: "done" }, 15).text.replace(/\n/g, "\r\n") });
S.push({ id: "empty file", text: "" });
add("garbage + truncated JSON lines", (l) => l.user("go").raw("not json").raw('{"role":"assistant"').raw("").plan({ content: "done" }, 15), {
  only: ["no-throw", "keep", "simulate"],
});
add("a line that is JSON null", (l) => l.user("go").raw("null").plan({ content: "done" }, 15), { only: ["no-throw", "keep", "simulate"] });
add(
  "tool_calls entry is null",
  (l) => l.user("go").raw(JSON.stringify({ role: "assistant", created_at: at(5), tool_calls: [null, { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"src/a.ts"}' } }] })).tool("c1", body("a"), 10).plan({ content: "done" }, 15),
  { only: ["no-throw", "keep", "simulate"] },
);
add("unparseable created_at", (l) => l.user("go").raw(JSON.stringify({ role: "assistant", created_at: "yesterday", content: "thinking" })).plan({ content: "done" }, 15));
add(
  "16 different files, read once each",
  (l) => {
    l.user("read all");
    for (let i = 0; i < 16; i++) l.plan({ calls: [read(`c${i}`, `src/m${i}.ts`)] }, (i + 1) * 360).tool(`c${i}`, body(`m${i}`), (i + 1) * 360 + 5);
    l.plan({ content: "done" }, 17 * 360);
  },
  { targets: 16, noReruns: true },
);

// Every scenario again in the current v1 format; the oracle reads the v0 original.
for (const sc of [...S]) S.push({ ...sc, id: `v1: ${sc.id}`, text: toV1(sc.text), v0: sc.text });
S.push({
  id: "v1: system, reasoning, backend search are skipped",
  v0: new Log().user("go").plan({ calls: [read("c1", "src/a.ts")] }, 5).tool("c1", body("a"), 10).plan({ content: "done" }, 15).text,
  text: [
    JSON.stringify({ type: "system", content: "You are Grok." }),
    toV1(new Log().user("go").text),
    JSON.stringify({ type: "reasoning", summary: [], encrypted_content: "x" }),
    toV1(new Log().plan({ calls: [read("c1", "src/a.ts")] }, 5).tool("c1", body("a"), 10).text),
    JSON.stringify({ type: "backend_tool_call", kind: { tool_type: "web_search", id: "ws1", status: "completed" } }),
    toV1(new Log().plan({ content: "done" }, 15).text),
  ].join("\n"),
  targets: 1,
});

for (const sc of S) {
  const sec = "Parse: scenario × invariant";
  touch(sec, sc.id);
  const parsed = (() => {
    try {
      return { t: grokAdapter.parse(sc.text, TRANSCRIPT) };
    } catch (e) {
      return { err: (e as Error).message.split("\n")[0]! };
    }
  })();
  const on = (c: Col): boolean => !sc.only || sc.only.includes(c);
  const withT = (fn: (t: Transcript) => Verdict): Verdict => (parsed.t ? fn(parsed.t) : undefined);
  const { calls, keep } = oracle(sc.v0 ?? sc.text);
  check(sec, sc.id, "no-throw", () => (parsed.err ? `parse() threw: ${parsed.err}` : null));
  if (on("pairing")) check(sec, sc.id, "pairing", () => withT((t) => pairing(t, calls)));
  if (on("keep")) check(sec, sc.id, "keep", () => withT((t) => keeps(t, keep)));
  if (on("ids")) check(sec, sc.id, "ids", () => withT(ids));
  if (on("times")) check(sec, sc.id, "times", () => withT(times));
  if (on("simulate")) check(sec, sc.id, "simulate", () => withT(simulates));
  if (sc.targets !== undefined) {
    check(sec, sc.id, "labels", () => withT((t) => labels(t, calls)));
    check(sec, sc.id, "targets", () => withT((t) => targets(t, sc.targets!)));
  }
  if (sc.noReruns) check(sec, sc.id, "no phantom reruns", () => withT(noPhantomReruns));
}

describe("wiring", () => {
  const sec = "Wiring: registry + default dir";
  check(sec, "registry", "registered", () => (getAdapter("grok") === grokAdapter ? null : "not registered"));
  check(sec, "registry", "case-insensitive", () => (getAdapter("GROK") === grokAdapter ? null : "not case-insensitive"));
  check(sec, "registry", "listed in errors", () => (supportedAgents().split(", ").includes("grok") ? null : "missing from supportedAgents()"));
  check(sec, "registry", "ids unique + flag-safe", () => {
    const all = [...ADAPTERS.values()].map((a) => a.id);
    return new Set(all).size === all.length && all.every((i) => /^[a-z0-9-]+$/.test(i)) ? null : "bad ids";
  });
  check(sec, "default dir", "home default", () => {
    const d = grokAdapter.defaultDir({});
    return d !== undefined && d.endsWith(join(".grok", "sessions")) ? null : `defaultDir() = ${d}`;
  });
  check(sec, "discovery", "only chat_history.jsonl", () => {
    const root = mkdtempSync(join(tmpdir(), "deja-grok-disc-"));
    try {
      const sdir = join(root, "-home-dev-app", "s1");
      mkdirSync(sdir, { recursive: true });
      for (const f of ["chat_history.jsonl", "chat_history.jsonl.corrupt", "updates.jsonl", "feedback.jsonl", "btw_history.jsonl", "summary.json"]) writeFileSync(join(sdir, f), "{}");
      const found = discoverTranscripts(root, { extensions: grokAdapter.extensions }).map((f) => relative(root, f.path));
      return found.length === 1 && found[0] === join("-home-dev-app", "s1", "chat_history.jsonl") ? null : `found ${found.join(", ")}`;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  check(sec, "default dir", "env override", () => {
    const d = grokAdapter.defaultDir({ GROK_HOME: join(sep, "x") });
    return d === join(sep, "x", "sessions") ? null : `defaultDir({GROK_HOME}) = ${d}`;
  });
});

describe.skipIf(!existsSync(join(ROOT, "dist", "cli.js")))("cli", () => {
  const sec = "CLI end to end: deja audit --agent grok";
  const dir = mkdtempSync(join(tmpdir(), "deja-grok-e2e-"));
  mkdirSync(dir, { recursive: true });
  // Real layout: sessions/<encoded-cwd>/<session-id>/chat_history.jsonl, next to non-conversation JSONL files.
  const sdir = join(dir, "-home-dev-app", "019a0000-0000-7000-8000-000000000001");
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, "chat_history.jsonl"), toV1(fixture));
  for (const decoy of ["updates.jsonl", "feedback.jsonl", "rewind_points.jsonl"]) writeFileSync(join(sdir, decoy), fixture);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let report: { agentName: string; sessions: number; toolResults: number; heaviest: Array<{ target: string }> } | undefined;
  const load = async () =>
    (report ??= JSON.parse(
      (
        await run(process.execPath, [join(ROOT, "dist", "cli.js"), "audit", "--agent", "grok", "--dir", dir, "--since", "all", "--json"], {
          env: { ...process.env, DEJA_HOME: mkdtempSync(join(tmpdir(), "deja-grok-home-")) },
        })
      ).stdout,
    ) as NonNullable<typeof report>);
  check(
    sec,
    "PR fixture",
    "exits 0, 1 session, 3 results",
    async () => {
      const r = await load();
      return r.agentName === grokAdapter.name && r.sessions === 1 && r.toolResults === 3 ? null : `got ${JSON.stringify(r)}`;
    },
    60_000,
  );
  check(
    sec,
    "PR fixture",
    "report names files + commands",
    async () => {
      const names = (await load()).heaviest.map((h) => h.target);
      return names.some((n) => n.includes("src/index.ts")) && names.some((n) => n.includes("git status")) ? null : `got ${names.join(", ")}`;
    },
    60_000,
  );
});

it("matrix is wired", () => expect(S.length).toBeGreaterThan(0));
