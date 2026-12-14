import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ContentBlock, ToolResultBlock, ToolUseBlock } from "../src/anthropic/types.js";
import { getAdapter } from "../src/audit/agents/index.js";
import { opencodeAdapter, parseOpenCodeSession, type MessageRow, type PartRow } from "../src/audit/agents/opencode.js";
import { simulate } from "../src/audit/simulate.js";
import { readAny } from "../src/audit/worker.js";

interface Fixture {
  session: { id: string; directory: string; time_updated: number };
  messages: Array<{ id: string; type: string; seq: number; time_created: number; data: unknown }>;
  parts: Array<{ message_id: string; ordinal: number; data: unknown }>;
}
const fx = JSON.parse(readFileSync(join(__dirname, "fixtures", "opencode", "session.json"), "utf8")) as Fixture;
const rows = (): MessageRow[] => fx.messages.map((m) => ({ ...m, data: JSON.stringify(m.data) }));
const partRows = (): PartRow[] => fx.parts.map((p) => ({ ...p, data: JSON.stringify(p.data) }));
const T = fx.messages[0]!.time_created;

const flat = (t: ReturnType<typeof parseOpenCodeSession>): ContentBlock[] => t.segments.flatMap((s) => s.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content)));
const results = (t: ReturnType<typeof parseOpenCodeSession>) => flat(t).filter((b): b is ToolResultBlock => b.type === "tool_result");

describe("parseOpenCodeSession", () => {
  const t = parseOpenCodeSession(rows(), partRows(), "db#ses_fixture01");

  it("splits at the completed compaction and keeps the summary", () => {
    expect(t.segments.map((s) => s.messages.length)).toEqual([7, 4]);
    expect(t.segments[0]!.compacted).toBe(true);
    expect(t.segments[1]!.compacted).toBeUndefined();
    expect(t.segments[1]!.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: expect.stringContaining("Summary:") }] });
    expect(t.segments[1]!.messages[1]!.content).toEqual([{ type: "text", text: "Background job sh_1 finished." }]);
  });

  it("pairs every tool call with its output, in order, reading split parts and errors", () => {
    const uses = flat(t).filter((b): b is ToolUseBlock => b.type === "tool_use");
    expect(uses.map((u) => [u.id, u.name])).toEqual([
      ["call_r1", "read"],
      ["call_s1", "shell"],
      ["call_r3", "read"],
      ["call_w1", "write"],
      ["call_r2", "read"],
    ]);
    expect(uses[1]!.input).toEqual({ command: "npm run build", timeout: 120000 });
    const out = new Map(results(t).map((r) => [r.tool_use_id, r.content]));
    expect(out.get("call_s1")).toBe("error TS2304: Cannot find name 'compute'.");
    expect(out.get("call_w1")).toBe("file is read-only");
    expect(out.get("call_r3")).toBe(out.get("call_r1"));
    expect(results(t)).toHaveLength(5);
  });

  it("puts session_part rows before inline content and skips reasoning", () => {
    expect(t.segments[0]!.messages[3]!.content).toEqual([
      { type: "text", text: "Re-reading after the error." },
      expect.objectContaining({ type: "tool_use", id: "call_r3" }),
    ]);
    expect(JSON.stringify(t)).not.toContain("Look at the config first.");
  });

  it("records model, times and date range", () => {
    expect(t.model).toBe("glm-5.3-flash-free");
    expect(t.start).toBe(T);
    expect(t.end).toBe(T + 8000);
    for (const s of t.segments) expect(s.times).toHaveLength(s.messages.length);
  });

  it("replays through simulate and finds the repeated read", () => {
    const sim = simulate(t, { strategies: ["baseline", "dedup", "deja"] });
    expect(sim.toolResults).toBe(5);
    expect(sim.bills!.dedup!.cost).toBeLessThan(sim.bills!.baseline!.cost);
  });

  it("ignores malformed rows, unfinished compactions and unknown message types", () => {
    const bad = parseOpenCodeSession(
      [
        { id: "a", type: "user", time_created: T, data: "{not json" },
        { id: "b", type: "assistant", time_created: T, data: "null" },
        { id: "c", type: "compaction", time_created: T, data: JSON.stringify({ status: "running", summary: "x" }) },
        { id: "d", type: "assistant", time_created: T, data: JSON.stringify({ content: [null, 7, { type: "tool" }, { type: "tool", id: "t1", name: "read", state: null }] }) },
        { id: "e", type: "something-new", time_created: T, data: "{}" },
      ],
      [{ message_id: "d", data: "{oops" }],
    );
    expect(bad.segments).toHaveLength(1);
    expect(results(bad)).toEqual([{ type: "tool_result", tool_use_id: "t1", content: "" }]);
  });
});

describe("opencode adapter wiring", () => {
  it("is registered and finds the XDG data dir", () => {
    expect(getAdapter("OpenCode")).toBe(opencodeAdapter);
    expect(opencodeAdapter.defaultDir({ XDG_DATA_HOME: "/x" })).toBe(join("/x", "opencode"));
    expect(opencodeAdapter.defaultDir({})).toMatch(/\.local[\\/]share[\\/]opencode$/);
  });

  it("parse() never throws: the history is read with discover/load", () => {
    expect(opencodeAdapter.parse("anything", "p")).toEqual({ path: "p", segments: [] });
  });

  it("finds nothing when there is no database", () => {
    expect(opencodeAdapter.discover!(join(tmpdir(), "deja-no-such-dir"), {})).toEqual([]);
  });

  it("explains when node:sqlite is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "deja-oc-nosql-"));
    writeFileSync(join(dir, "opencode.db"), "");
    const spy = vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined as never);
    try {
      expect(() => opencodeAdapter.discover!(dir, {})).toThrow(/Node 22\.13/);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const sqlite = (() => {
  try {
    return process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
  } catch {
    return undefined;
  }
})();

describe.skipIf(!sqlite?.DatabaseSync)("opencode database", () => {
  const dir = mkdtempSync(join(tmpdir(), "deja-oc-db-"));
  const file = join(dir, "opencode.db");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  /** A database shaped like OpenCode's (WAL journal, as OpenCode keeps it), holding the fixture session under each id. */
  const build = (path: string, sessions: Array<[id: string, directory: string, updated: number]>) => {
    const db = new sqlite!.DatabaseSync(path);
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, data TEXT NOT NULL);`);
    const session = (id: string, directory: string, updated: number) => {
      db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run(id, directory, updated);
      // Insert out of order: load must sort by seq and ordinal.
      for (const m of [...fx.messages].reverse()) db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(`${id}_${m.id}`, id, m.type, m.seq, m.time_created, JSON.stringify(m.data));
      for (const p of [...fx.parts].reverse()) db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?)").run(`${id}_${p.message_id}`, id, p.ordinal, JSON.stringify(p.data));
    };
    for (const [id, directory, updated] of sessions) session(id, directory, updated);
    return db;
  };
  // In beforeAll, not the describe body: a skipped describe still runs its body on Node without node:sqlite.
  beforeAll(() => {
    const db = build(file, [
      ["ses_new", "/home/dev/app", T + 9000],
      ["ses_old", "/home/dev/other", T - 86_400_000],
    ]);
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run("ses_empty", "/home/dev/app", T + 10_000);
    db.close();
  });

  it("lists sessions with messages, newest first, honouring since/match/limit", () => {
    const ids = (o = {}) => opencodeAdapter.discover!(dir, o).map((f) => f.path.slice(f.path.lastIndexOf("#") + 1));
    expect(ids()).toEqual(["ses_new", "ses_old"]);
    expect(ids({ since: T })).toEqual(["ses_new"]);
    expect(ids({ match: "other" })).toEqual(["ses_old"]);
    expect(ids({ limit: 1 })).toEqual(["ses_new"]);
    expect(opencodeAdapter.discover!(file, {})).toHaveLength(2);
  });

  it("loads a session through readAny, the path audit workers take", () => {
    const [found] = opencodeAdapter.discover!(dir, { limit: 1 });
    const t = readAny(found!.path, "opencode");
    expect(t.sessionId).toBe("ses_new");
    expect(t.cwd).toBe("/home/dev/app");
    expect(t.segments.map((s) => s.messages.length)).toEqual([7, 4]);
    expect(t.segments[0]!.messages[3]!.content).toEqual(parseOpenCodeSession(rows(), partRows()).segments[0]!.messages[3]!.content);
  });

  it("refuses a pre-2.x database with a clear message", () => {
    const old = join(dir, "old.db");
    const db = new sqlite!.DatabaseSync(old);
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
    db.close();
    expect(() => opencodeAdapter.discover!(old, {})).toThrow(/OpenCode 1\.x/);
  });

  const cli = join(__dirname, "..", "dist", "cli.js");
  it.skipIf(!existsSync(cli))(
    "deja audit --agent opencode replays every session in parallel from a WAL OpenCode left behind",
    async () => {
      // Snapshot the files while a writer holds them, the state an exited OpenCode leaves: the next readers must
      // rebuild the WAL index under an exclusive lock, which parallel workers race for.
      const live = join(dir, "live.db");
      const bulk = join(dir, "bulk", "opencode.db");
      mkdirSync(dirname(bulk));
      const holder = build(live, Array.from({ length: 8 }, (_, i): [string, string, number] => [`ses_${i}`, "/home/dev/app", T + i]));
      for (const ext of ["", "-wal", "-shm"]) if (existsSync(live + ext)) copyFileSync(live + ext, bulk + ext);
      holder.close();
      const { stdout } = await promisify(execFile)(process.execPath, [cli, "audit", "--agent", "opencode", "--dir", bulk, "--since", "all", "--json", "--jobs", "4"], {
        env: { ...process.env, DEJA_HOME: mkdtempSync(join(tmpdir(), "deja-oc-home-")) },
      });
      const r = JSON.parse(stdout) as { agentName: string; sessions: number; toolResults: number; heaviest: Array<{ target: string }> };
      expect(r.agentName).toBe("OpenCode");
      expect(r.sessions).toBe(8);
      expect(r.toolResults).toBe(40);
      expect(r.heaviest.some((h) => h.target.includes("src/config.ts"))).toBe(true);
    },
    60_000,
  );
});
