/**
 * Deterministic checker matrix for the Antigravity adapter.
 *
 * Rows are scenarios (synthetic logs, on-disk layouts, the CLI); columns are
 * invariants. Every cell is ok / FAIL / n.a., computed from fixed inputs only:
 * fixed timestamps, no randomness, no network, no wall clock.
 *
 * npm run build && npx vitest run test/antigravity.matrix.test.ts
 *
 * Each failing cell throws a one-line reason. The matrix is printed at the end
 * (and written to $MATRIX_OUT as Markdown when that variable is set).
 *
 * Cells marked † rest on third-party documentation of Antigravity's on-disk
 * format (no vendor spec found, only third-party write-ups). Confirm them
 * against a real capture.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import type { ContentBlock, Message, TextBlock, ToolResultBlock, ToolUseBlock } from "../src/anthropic/types.js";
import { antigravityAdapter } from "../src/audit/agents/antigravity.js";
import { ADAPTERS, getAdapter, supportedAgents } from "../src/audit/agents/index.js";
import { discoverTranscripts } from "../src/audit/discover.js";
import { simulate } from "../src/audit/simulate.js";
import type { Transcript } from "../src/audit/transcript.js";
import { toolLabel } from "../src/core/labels.js";

const run = promisify(execFile);
const ROOT = join(__dirname, "..");
const TRANSCRIPT = "brain/c1/.system_generated/logs/transcript.jsonl";

// ---------------------------------------------------------------- the engine

type Status = "ok" | "FAIL" | "n.a.";
type Verdict = string | null | undefined; // string = why it failed, null = ok, undefined = n.a.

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
  const md: string[] = [];
  const fails: string[] = [];
  let ok = 0;
  let bad = 0;
  for (const [title, s] of sections) {
    md.push(`#### ${title}`, "", `| scenario | ${s.cols.join(" | ")} |`, `|:--|${s.cols.map(() => ":-:").join("|")}|`);
    for (const [row, cells] of s.rows) {
      const marks = s.cols.map((c) => {
        const cell = cells.get(c);
        if (!cell || cell.status === "n.a.") return "·";
        if (cell.status === "ok") return (ok++, "✅");
        bad++;
        fails.push(`- **${row} × ${c}**: ${cell.why}`);
        return "❌";
      });
      md.push(`| ${row} | ${marks.join(" | ")} |`);
    }
    md.push("");
  }
  md.push(`**${ok} ok · ${bad} FAIL** (· = not applicable)`, "", "Failing cells:", ...fails);
  const out = md.join("\n");
  console.log(`\n${out}\n`);
  if (process.env.MATRIX_OUT) writeFileSync(process.env.MATRIX_OUT, `${out}\n`);
});

// ---------------------------------------------------- scenario construction

const T0 = Date.UTC(2026, 10, 9, 10, 0, 0);
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();
/** Antigravity JSON-encodes every argument value, e.g. Path: "\"src/a.ts\"" (see the PR fixture). */
const q = (v: string): string => JSON.stringify(v);
type CallSpec = [name: string, args: Record<string, string>];
const read = (p: string): CallSpec => ["read_file", { Path: q(p) }];
const cmd = (c: string): CallSpec => ["run_command", { CommandLine: q(c), WaitMsBeforeAsync: "5000" }];
const body = (tag: string, n = 60): string =>
  Array.from({ length: n }, (_, k) => `export const ${tag}_${k} = compute(${k}, "payload ${tag}");`).join("\n");

class Log {
  private i = 0;
  readonly lines: string[] = [];
  push(o: Record<string, unknown>, sec: number): this {
    this.lines.push(JSON.stringify({ step_index: this.i++, status: "DONE", created_at: at(sec), ...o }));
    return this;
  }
  raw(line: string): this {
    this.lines.push(line);
    return this;
  }
  user(text: string, sec = 0): this {
    return this.push({ source: "USER_EXPLICIT", type: "USER_INPUT", content: text }, sec);
  }
  plan(o: { content?: string; calls?: CallSpec[] }, sec: number): this {
    const calls = o.calls?.map(([name, args]) => ({ name, args }));
    return this.push(
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        ...(o.content !== undefined ? { content: o.content } : {}),
        ...(calls ? { tool_calls: calls } : {}),
      },
      sec,
    );
  }
  out(content: string, sec: number, type = "GENERIC"): this {
    return this.push({ source: "MODEL", type, content }, sec);
  }
  get text(): string {
    return this.lines.join("\n");
  }
}

// ------------------------------------------------------------------- oracle

const RESULT_TYPES = new Set([
  "GENERIC",
  "RUN_COMMAND",
  "VIEW_FILE",
  "LIST_DIRECTORY",
  "GREP_SEARCH",
  "SEARCH_WEB",
  "CODE_ACTION",
]);
interface Call {
  name: string;
  ident: string;
  out: string;
}
const decode = (v: unknown): string => {
  if (typeof v !== "string") return "";
  try {
    const d: unknown = JSON.parse(v);
    return typeof d === "string" ? d : v;
  } catch {
    return v;
  }
};
const identOf = (args: Record<string, unknown> | undefined): string => {
  for (const k of ["CommandLine", "command", "Path", "path"]) if (args?.[k] !== undefined) return decode(args[k]);
  return "";
};

function oracle(text: string): { calls: Call[]; keep: string[] } {
  const calls: Call[] = [];
  const keep: string[] = [];
  let queue: Call[] = [];
  for (const line of text.split("\n")) {
    let o: Record<string, unknown> | null;
    try {
      o = JSON.parse(line) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (o === null || typeof o !== "object" || Array.isArray(o)) continue;
    const content = typeof o.content === "string" ? o.content.trim() : "";
    if (o.type === "USER_INPUT") {
      queue = [];
      if (content) keep.push(content);
    } else if (o.type === "PLANNER_RESPONSE") {
      queue = [];
      if (content) keep.push(content);
      for (const c of Array.isArray(o.tool_calls) ? (o.tool_calls as unknown[]) : []) {
        const cc = c as { name?: unknown; args?: Record<string, unknown> } | null;
        if (!cc || typeof cc.name !== "string") continue;
        const call: Call = { name: cc.name, ident: identOf(cc.args), out: "" };
        calls.push(call);
        queue.push(call);
      }
    } else if (typeof o.type === "string" && RESULT_TYPES.has(o.type)) {
      const call = queue.shift();
      if (call) {
        call.out = typeof o.content === "string" ? o.content : "";
        if (call.out.trim()) keep.push(call.out.trim());
      }
    }
  }
  return { calls, keep };
}

// ---------------------------------------------------------------- the checks

const msgs = (t: Transcript): Message[] => t.segments.flatMap((s) => s.messages);
const blocks = (m: Message): ContentBlock[] =>
  typeof m.content === "string" ? [{ type: "text", text: m.content } as TextBlock] : m.content;
const allBlocks = (t: Transcript): ContentBlock[] => msgs(t).flatMap(blocks);
const uses = (t: Transcript): ToolUseBlock[] => allBlocks(t).filter((b): b is ToolUseBlock => b.type === "tool_use");
const results = (t: Transcript): ToolResultBlock[] => allBlocks(t).filter((b): b is ToolResultBlock => b.type === "tool_result");
const asText = (c: ToolResultBlock["content"]): string =>
  typeof c === "string" ? c : (c ?? []).map((x) => (typeof (x as { text?: unknown }).text === "string" ? (x as TextBlock).text : "")).join("");
const show = (s: string): string => (s.length > 28 ? `${JSON.stringify(`${s.slice(0, 28)}…`)} [${s.length} chars]` : JSON.stringify(s));

function pairing(t: Transcript, want: Call[]): Verdict {
  const us = uses(t);
  const rs = results(t);
  const dangling = rs.filter((r) => !us.some((u) => u.id === r.tool_use_id)).length;
  if (dangling) return `${dangling} tool_result(s) point at no tool_use`;
  if (us.length !== want.length) return `expected ${want.length} tool_use block(s), got ${us.length}`;
  for (let i = 0; i < want.length; i++) {
    const w = want[i]!;
    const u = us[i]!;
    const got = rs
      .filter((r) => r.tool_use_id === u.id)
      .map((r) => asText(r.content))
      .join("");
    if (got !== w.out) return `call ${i + 1} (${w.name} ${show(w.ident)}) is given output ${show(got)}; the log says ${show(w.out)}`;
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
  return missing.length ? `${missing.length} log string(s) silently dropped, e.g. ${show(missing[0]!)}` : null;
}

function ids(t: Transcript): Verdict {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const u of uses(t)) (seen.has(u.id) ? dup : seen).add(u.id);
  return dup.size ? `duplicate tool_use id(s): ${[...dup].join(", ")}` : null;
}

function times(t: Transcript): Verdict {
  for (const s of t.segments) {
    if (s.times.length !== s.messages.length) return `times (${s.times.length}) not aligned with messages (${s.messages.length})`;
    if (s.times.some((x) => x !== undefined && !Number.isFinite(x)))
      return `non-finite entry in times: ${JSON.stringify(s.times.filter((x) => x !== undefined && !Number.isFinite(x)))}`;
  }
  return t.start !== undefined && !Number.isFinite(t.start) ? "start is not finite" : null;
}

function labels(t: Transcript, want: Call[]): Verdict {
  const us = uses(t);
  const bad = us.flatMap((u, i) => {
    const w = want[i];
    const label = toolLabel(u.name, u.input);
    return w && !label.includes(w.ident) ? [`${JSON.stringify(label)} for ${show(w.ident)}`] : [];
  });
  return bad.length ? `${bad.length}/${us.length} calls get a label that does not say which file/command: ${bad[0]}` : null;
}

function targets(t: Transcript, want: number): Verdict {
  const sim = simulate(t, { strategies: ["baseline", "deja"] });
  return sim.targets.size === want
    ? null
    : `${sim.targets.size} distinct target(s) instead of ${want}: ${[...sim.targets.keys()]
        .slice(0, 2)
        .map((k) => JSON.stringify(k))
        .join(", ")}`;
}

function noPhantomReruns(t: Transcript): Verdict {
  const sim = simulate(t, { strategies: ["baseline", "deja"] });
  const n = sim.bills?.deja?.reruns ?? 0;
  return n === 0 ? null : `deja reports ${n} re-run(s) of stubbed output although no file is read twice`;
}

function simulates(t: Transcript): Verdict {
  const sim = simulate(t, { strategies: ["baseline", "eager", "dedup", "deja"] });
  const us = uses(t);
  const answered = results(t).filter((r) => us.some((u) => u.id === r.tool_use_id)).length;
  return sim.toolResults === answered ? null : `simulate() sees ${sim.toolResults} tool result(s), transcript has ${answered}`;
}

// ------------------------------------------------------------ parse scenarios

type Col = "no-throw" | "pairing" | "keep" | "ids" | "times" | "simulate" | "labels" | "targets" | "no phantom reruns";
interface Scenario {
  id: string;
  text: string;
  only?: Col[];
  targets?: number;
  noReruns?: boolean;
}
const S: Scenario[] = [];
const add = (id: string, build: (l: Log) => void, extra: Partial<Scenario> = {}): void => {
  const l = new Log();
  build(l);
  S.push({ id, text: l.text, ...extra });
};

const fixture = readFileSync(join(__dirname, "fixtures", "antigravity", "real-session.jsonl"), "utf8");
S.push({ id: "PR fixture (real-session.jsonl)", text: fixture, targets: 2 });

add("1 call", (l) => l.user("read a").plan({ calls: [read("src/a.ts")] }, 5).out(body("a"), 10).plan({ content: "done" }, 15));
add("3 parallel calls", (l) =>
  l.user("go").plan({ calls: [read("src/a.ts"), read("src/b.ts"), cmd("npm test")] }, 5).out(body("a"), 10).out(body("b"), 11).out("ok", 12).plan({ content: "done" }, 15),
);
add("empty output, 1st of 2", (l) =>
  l.user("go").plan({ calls: [cmd("mkdir -p build"), cmd("git status")] }, 5).out("", 10).out("On branch main", 11).plan({ content: "done" }, 15),
);
add("empty output, 2nd of 3", (l) =>
  l.user("go").plan({ calls: [read("src/a.ts"), cmd("mkdir -p build"), read("src/b.ts")] }, 5).out(body("a"), 10).out("", 11).out(body("b"), 12).plan({ content: "done" }, 15),
);
add("empty output, last", (l) => l.user("go").plan({ calls: [read("src/a.ts"), cmd("mkdir -p build")] }, 5).out(body("a"), 10).out("", 11).plan({ content: "done" }, 15));
add("text + tool call in one turn", (l) =>
  l.user("go").plan({ content: "Let me check the config.", calls: [read("src/config.ts")] }, 5).out(body("c"), 10).plan({ content: "done" }, 15),
);
add("final answer + tool_calls: []", (l) => l.user("go").plan({ calls: [read("src/a.ts")] }, 5).out(body("a"), 10).plan({ content: "All done.", calls: [] }, 15));
add("interrupted turn", (l) => l.user("go").plan({ calls: [read("src/a.ts"), read("src/b.ts")] }, 5).out(body("a"), 10).user("stop", 20).plan({ content: "ok" }, 25));
add("bookkeeping records interleaved", (l) =>
  l
    .user("go")
    .plan({ calls: [read("src/a.ts")] }, 5)
    .push({ source: "SYSTEM", type: "CHECKPOINT", content: "checkpoint 1" }, 6)
    .push({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "ephemeral note" }, 7)
    .push({ source: "MODEL", type: "CONVERSATION_HISTORY", content: "earlier summary" }, 8)
    .out(body("a"), 10)
    .plan({ content: "done" }, 15),
);
add("typed result records †", (l) =>
  l.user("go").plan({ calls: [cmd("git status"), read("src/a.ts")] }, 5).out("On branch main", 10, "RUN_COMMAND").out(body("a"), 11, "VIEW_FILE").plan({ content: "done" }, 15),
);
add("result with no pending call", (l) => l.user("go").out("stray output", 3).plan({ content: "done" }, 15));
S.push({ id: "CRLF line endings", text: new Log().user("go").plan({ calls: [read("src/a.ts")] }, 5).out(body("a"), 10).plan({ content: "done" }, 15).text.replace(/\n/g, "\r\n") });
S.push({ id: "empty file", text: "" });
add("garbage + truncated JSON lines", (l) => l.user("go").raw("not json at all").raw('{"step_index":9,"type":"PLANNER_RESP').raw("").plan({ content: "done" }, 15), {
  only: ["no-throw", "keep", "simulate"],
});
add("a line that is JSON null", (l) => l.user("go").raw("null").plan({ content: "done" }, 15), { only: ["no-throw", "keep", "simulate"] });
add(
  "tool_calls entry is null",
  (l) => l.user("go").push({ source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [null, { name: "read_file", args: { Path: q("src/a.ts") } }] }, 5).out(body("a"), 10).plan({ content: "done" }, 15),
  { only: ["no-throw", "keep", "simulate"] },
);
add("unparseable created_at", (l) => l.user("go").push({ source: "MODEL", type: "PLANNER_RESPONSE", created_at: "yesterday", content: "thinking" }, 5).plan({ content: "done" }, 15));
add("no step_index on records", (l) =>
  l
    .user("go")
    .push({ step_index: undefined, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: q("src/a.ts") } }] }, 5)
    .out(body("a"), 10)
    .push({ step_index: undefined, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: q("src/b.ts") } }] }, 15)
    .out(body("b"), 20)
    .plan({ content: "done" }, 25),
);
add(
  "16 different files, read once each",
  (l) => {
    l.user("read every module");
    for (let i = 0; i < 16; i++) l.plan({ calls: [read(`src/m${i}.ts`)] }, (i + 1) * 360).out(body(`m${i}`), (i + 1) * 360 + 5);
    l.plan({ content: "done" }, 17 * 360);
  },
  { targets: 16, noReruns: true },
);
add(
  "a.ts, a.ts again, b.ts",
  (l) =>
    l
      .user("go")
      .plan({ calls: [read("src/a.ts")] }, 5)
      .out(body("a"), 10)
      .plan({ calls: [read("src/a.ts")] }, 15)
      .out(body("a"), 20)
      .plan({ calls: [read("src/b.ts")] }, 25)
      .out(body("b"), 30)
      .plan({ content: "done" }, 35),
  { targets: 2 },
);
add(
  "3 different commands",
  (l) => l.user("go").plan({ calls: [cmd("git status"), cmd("npm test"), cmd("ls -la")] }, 5).out("On branch main", 10).out("3 passed", 11).out("total 4", 12).plan({ content: "done" }, 15),
  { targets: 3 },
);

for (const sc of S) {
  const sec = "Parse: scenario × invariant";
  touch(sec, sc.id);
  const parsed = (() => {
    try {
      return { t: antigravityAdapter.parse(sc.text, TRANSCRIPT) };
    } catch (e) {
      return { err: (e as Error).message.split("\n")[0]! };
    }
  })();
  const on = (c: Col): boolean => !sc.only || sc.only.includes(c);
  const withT = (fn: (t: Transcript) => Verdict): Verdict => (parsed.t ? fn(parsed.t) : undefined);
  const { calls, keep } = oracle(sc.text);
  check(sec, sc.id, "no-throw", () => (parsed.err ? `parse() threw: ${parsed.err} (index.ts: "Must never throw")` : null));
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

// ------------------------------------------------------------------ discovery

describe("discovery", () => {
  const sec = "Discovery: on-disk layout × invariant";
  const t1 = "c1/.system_generated/logs/transcript.jsonl";
  const full = "c1/.system_generated/logs/transcript_full.jsonl";
  const layouts: Array<{ id: string; files: string[]; want: Record<string, number> }> = [
    { id: "transcript.jsonl + sibling *.md artifacts", files: [t1, "c1/task.md", "c1/task.md.metadata.json", "c1/task.md.resolved"], want: { c1: 1 } },
    { id: "transcript.jsonl + transcript_full.jsonl †", files: [t1, full], want: { c1: 1 } },
    { id: "two conversations", files: [t1, "c2/.system_generated/logs/transcript.jsonl"], want: { c1: 1, c2: 1 } },
  ];
  const dir = mkdtempSync(join(tmpdir(), "deja-ag-matrix-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  for (const [n, lay] of layouts.entries()) {
    const root = join(dir, `L${n}`);
    for (const f of lay.files) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), "{}\n");
    }
    const found = (): string[] =>
      discoverTranscripts(root, { extensions: antigravityAdapter.extensions })
        .map((f) => relative(root, f.path).split(sep).join("/"))
        .sort();
    const perConv = (): Map<string, string[]> => {
      const m = new Map<string, string[]>();
      for (const f of found()) m.set(f.split("/")[0]!, [...(m.get(f.split("/")[0]!) ?? []), f.split("/").pop()!]);
      return m;
    };
    check(sec, lay.id, "finds each conversation", () => {
      const m = perConv();
      const missing = Object.keys(lay.want).filter((c) => !m.has(c));
      return missing.length ? `no transcript found for ${missing.join(", ")}` : null;
    });
    check(sec, lay.id, "one file per conversation", () => {
      const m = perConv();
      const bad = Object.entries(lay.want).filter(([c, count]) => (m.get(c)?.length ?? 0) !== count);
      return bad.length ? `${bad[0]![0]}: ${m.get(bad[0]![0])!.join(" + ")} would be audited as ${m.get(bad[0]![0])!.length} sessions` : null;
    });
    check(sec, lay.id, "only transcripts", () => {
      const extra = found().filter((f) => !/\/transcript(_full)?\.jsonl$/.test(f));
      return extra.length ? `picked up ${extra.join(", ")}` : null;
    });
  }
});

// --------------------------------------------------------------------- wiring

describe("wiring", () => {
  const sec = "Wiring: registry + default dir";
  check(sec, "registry", "registered", () => (getAdapter("antigravity") === antigravityAdapter ? null : "getAdapter('antigravity') is not the adapter"));
  check(sec, "registry", "case-insensitive", () => (getAdapter("AntiGravity") === antigravityAdapter ? null : "--agent is documented as case-insensitive"));
  check(sec, "registry", "listed in errors", () => (supportedAgents().split(", ").includes("antigravity") ? null : `supportedAgents() = ${supportedAgents()}`));
  check(sec, "registry", "ids unique + flag-safe", () => {
    const all = [...ADAPTERS.values()].map((a) => a.id);
    return new Set(all).size === all.length && all.every((i) => /^[a-z0-9-]+$/.test(i)) ? null : `ids: ${all.join(", ")}`;
  });
  check(sec, "default dir", "home default", () => {
    const d = antigravityAdapter.defaultDir({});
    return d !== undefined && d.endsWith(join(".gemini", "antigravity", "brain")) ? null : `defaultDir() = ${d}`;
  });
  check(sec, "default dir", "env override", () => {
    const d = antigravityAdapter.defaultDir({ GEMINI_HOME: join(sep, "x") });
    return d === join(sep, "x", "antigravity", "brain") ? null : `defaultDir({GEMINI_HOME}) = ${d}`;
  });
  check(sec, "default dir", "CLI root reachable †", () => {
    const home = mkdtempSync(join(tmpdir(), "deja-ag-home-"));
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    try {
      const logs = join(home, ".gemini", "antigravity-cli", "brain", "c1", ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "transcript.jsonl"), "{}\n");
      process.env.HOME = process.env.USERPROFILE = home;
      const d = antigravityAdapter.defaultDir({});
      const n = d ? discoverTranscripts(d, { extensions: antigravityAdapter.extensions }).length : 0;
      return n > 0 ? null : "with only ~/.gemini/antigravity-cli/brain on disk, the default dir finds 0 conversations";
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ CLI e2e

describe.skipIf(!existsSync(join(ROOT, "dist", "cli.js")))("cli", () => {
  const sec = "CLI end to end: deja audit --agent antigravity";
  const dir = mkdtempSync(join(tmpdir(), "deja-ag-e2e-"));
  const logs = join(dir, "c1", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), fixture);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let report: { agentName: string; sessions: number; toolResults: number; heaviest: Array<{ target: string }> } | undefined;
  const load = async () =>
    (report ??= JSON.parse(
      (
        await run(process.execPath, [join(ROOT, "dist", "cli.js"), "audit", "--agent", "antigravity", "--dir", dir, "--since", "all", "--json"], {
          env: { ...process.env, DEJA_HOME: mkdtempSync(join(tmpdir(), "deja-ag-home-")) },
        })
      ).stdout,
    ) as NonNullable<typeof report>);
  check(
    sec,
    "PR fixture",
    "exits 0, 1 session, 3 results",
    async () => {
      const r = await load();
      return r.agentName === antigravityAdapter.name && r.sessions === 1 && r.toolResults === 3
        ? null
        : `agentName=${r.agentName} sessions=${r.sessions} toolResults=${r.toolResults}`;
    },
    60_000,
  );
  check(
    sec,
    "PR fixture",
    "report names files + commands",
    async () => {
      const names = (await load()).heaviest.map((h) => h.target);
      return names.some((n) => n.includes("src/index.ts")) && names.some((n) => n.includes("git status"))
        ? null
        : `"context hogs" lists ${names.map((n) => JSON.stringify(n)).join(", ")}`;
    },
    60_000,
  );
});

it("matrix is wired", () => expect(S.length).toBeGreaterThan(0));
