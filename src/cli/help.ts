export const VERSION = "0.1.0";

export const HELP = `deja ${VERSION} — déjà vu for your coding agent

Agents keep re-reading the same files and re-running the same commands, and
every repeat is billed again. deja sits between your agent and the API and
replaces anything the model has already seen with a short reference, without
ever touching earlier messages, so prompt caching keeps working.

Usage
  deja audit [--since 30d|all]     replay your Claude Code history: what did
                                   repeats cost you? (nothing is sent anywhere)
  deja preview [session] [--request N] [--segment N]
                                   show exactly what deja would have sent
  deja [flags] claude [args...]    run Claude Code through deja (deja's flags
                                   go before \`claude\`, Claude Code's after)
  deja run -- <cmd> [args...]      run any Anthropic-API agent through deja
  deja run --openai -- <cmd>       run an OpenAI-compatible agent through deja
  deja start [--port 8787]         run the proxy in the foreground
  deja stats [--since 7d] [--json] show what deja has saved
            [--by-model]           … broken down per model
            [--reset]              start a fresh ledger (the old one is kept)
  deja doctor                      check your setup
  deja statusline                  one-line live savings for Claude Code's
                                   status line
  deja setup statusline [--force]  add that status line to Claude Code
  deja completion bash|zsh|fish    print a shell completion script
  deja help | --version

Options
  --upstream <url>   where to forward requests (default: $ANTHROPIC_BASE_URL
                     or https://api.anthropic.com)
  --off              forward requests untouched (A/B comparisons)
  --no-decay         dedup only: never stub stale tool output
  --min-age <n>      requests before output counts as stale (default 5)
  --min-saving <n>   smallest eviction worth making, in tokens (default 150)
  --uncached         the upstream has no prompt cache: evict stale output eagerly
                     (audit: replay as if nothing were cached)
  --skip-tools a,b   never dedup or stub these tools' output
  --quick            audit: skip the strategy replay
  --share            audit: print a content-free summary card and badge
  --by-project       audit: add a per-project table
  --tune             audit: sweep --min-age on your history and recommend one
  --agent <name>     audit: whose history to replay: claude (default), codex,
                     antigravity, cline, grok or opencode
  --no-calibrate     audit: do not scale dollars by measured estimator accuracy
  --quiet            do not log one line per request (start)
  --log <file>       append a JSON line per request, counts only (start)

Environment
  DEJA_HOME          where the ledger lives (default ~/.deja)
  DEJA_UPSTREAM      same as --upstream
  DEJA_INPUT_PRICE   USD per million input tokens for savings estimates
  DEJA_MIN_AGE       same as --min-age
  DEJA_MIN_SAVING    same as --min-saving
  DEJA_UNCACHED=1    same as --uncached
  DEJA_SKIP_TOOLS    same as --skip-tools
  NO_COLOR           disable colors
`;
