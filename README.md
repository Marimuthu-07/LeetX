# LeetX

Standalone, extensible, multi-language LeetCode practice management CLI.

> **Current Status:** Phase 1 (Foundation) implemented — workspace initialization, schema-validated configuration, atomic JSON storage, toolchain diagnostics, and local problem scaffolding.

## Phase 1 Commands

```bash
leetx init [--name <name>] [--lang <lang>] [--problems-dir <dir>] [--force] [--yes]
leetx config [list | get <key> | set <key> <value>]
leetx doctor [--json]
leetx pick <id> [--title <title>] [--slug <slug>] [--difficulty <easy|medium|hard>] [--tags <a,b>]
leetx list [--difficulty <level>] [--status <status>] [--tag <tag>] [--json]
```

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```
