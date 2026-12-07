import { spawn } from 'node:child_process';
import type { WorkspaceConfig } from '../config/schema.js';
import { LeetxError } from '../core/errors.js';
import { resolveExecutable } from './process.js';

export interface ParsedEditorCommand {
  readonly executable: string;
  readonly args: readonly string[];
}

export function resolveConfiguredEditor(config: WorkspaceConfig): string | undefined {
  return config.editor || process.env.VISUAL || process.env.EDITOR || undefined;
}

/**
 * Splits an editor command string (e.g. `code --wait` or `"my editor" --wait`)
 * without invoking a shell.
 */
export function parseEditorCommand(rawCommand: string): ParsedEditorCommand {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i];
    if (ch === undefined) {
      continue;
    }

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  const executable = tokens[0];
  if (!executable) {
    throw new LeetxError('EDITOR_INVALID', 'Configured editor command is empty.');
  }

  return {
    executable,
    args: tokens.slice(1),
  };
}

export async function launchEditor(rawCommand: string, targetFilePath: string): Promise<number> {
  const parsed = parseEditorCommand(rawCommand);
  const resolvedBin = await resolveExecutable(parsed.executable);
  if (!resolvedBin) {
    throw new LeetxError(
      'EDITOR_NOT_FOUND',
      `Configured editor "${parsed.executable}" was not found on PATH.`,
    );
  }

  return new Promise((resolve, reject) => {
    const child = spawn(resolvedBin, [...parsed.args, targetFilePath], {
      shell: false,
      stdio: 'inherit',
    });

    child.on('error', (err) => {
      reject(new LeetxError('EDITOR_FAILED', `Failed to launch editor: ${err.message}`, 1, err));
    });

    child.on('close', (code) => {
      resolve(code ?? 0);
    });
  });
}
