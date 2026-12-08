# LeetX

Standalone, extensible, multi-language LeetCode practice management CLI.

> **Current Status:** Step 4 (Hardened Process Runner & Temp-Dir Execution Engine) implemented — process-group timeouts, bounded output, line streaming, temp-dir isolation (`src/`/`build/`/`work/`), `leetx test add|list|remove`, `leetx signature set`, unified `LanguageRegistry`, and upgraded `leetx doctor`.

## Implemented Commands

```bash
leetx init [--name <name>] [--lang <lang>] [--problems-dir <dir>] [--force] [--yes]
leetx config [list | get <key> | set <key> <value>]
leetx doctor [--json]
leetx pick <id> [--title <title>] [--slug <slug>] [--difficulty <easy|medium|hard>] [--tags <a,b>]
leetx list [--difficulty <level>] [--status <status>] [--tag <tag>] [--json]
leetx show <id> [--json]
leetx status [--json]
leetx approach <id> add --name <name> [--lang <language>] [--time <O(...)>] [--space <O(...)>]
leetx approach <id> list [--json]
leetx approach <id> remove --name <name> [--yes]
leetx note [id] [--append <text>] [--show] [--edit]
leetx edit [id] [--approach <name>] [--lang <language>] [--create] [--print-path]
leetx promote <id> [--approach <name>] [--lang <language>] [--force] [--yes]
leetx signature set [id] --method <name> --params "<name:type,...>" --returns <type> [--yes]
leetx test add [id] --args <json-array> --expected <json> [--name <name>] [--suite examples|custom] [--mode exact|unordered_array|float_tolerance]
leetx test list [id] [--suite examples|custom|all] [--json]
leetx test remove [id] --case <id> [--suite examples|custom] [--yes]
```

## Known Limitations

- **Not sandboxed:** Local execution runs code directly under your OS user account with timeouts, temporary directories (`0700` on POSIX), and output byte caps, not an OS container or syscall sandbox. On POSIX, process-group termination uses `detached: true` (`pgid === pid`); a child process calling `setsid()` can create a new session and escape process-group kills.
- **No multi-file OS transactions:** Operations updating multiple JSON/source files include JavaScript-level rollback on thrown errors, but an uncatchable `SIGKILL` or power loss mid-operation can still leave metadata out of sync.
- **No file locking:** Concurrent LeetX processes writing `.leetx/state.json` or `tests/examples.json` are not coordinated with advisory file locks.
- **`leetx doctor` writes `lastDoctorRunAt`:** Running `doctor` on an initialized workspace updates `lastDoctorRunAt` and `updatedAt` in `.leetx/state.json`.
- **No local language runner or remote LeetCode submission yet:** Language execution adapters (`test run`) and LeetCode API integration are not implemented yet.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```
