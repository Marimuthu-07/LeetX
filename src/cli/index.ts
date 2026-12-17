#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { Command } from 'commander';
import { LeetxError } from '../core/errors.js';
import { registerApproachCommand } from './commands/approach.js';
import {
  registerAuthCommand,
  type AuthCommandDependencies,
} from './commands/auth.js';
import { registerCompareCommand } from './commands/compare.js';
import { registerConfigCommand } from './commands/config.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerEditCommand } from './commands/edit.js';
import { registerInitCommand } from './commands/init.js';
import { registerListCommand } from './commands/list.js';
import { registerNoteCommand } from './commands/note.js';
import { registerPickCommand } from './commands/pick.js';
import {
  registerProblemCommand,
  type ProblemCommandDependencies,
} from './commands/problem.js';
import { registerPromoteCommand } from './commands/promote.js';
import { registerSetupCommand } from './commands/setup.js';
import { registerShowCommand } from './commands/show.js';
import { registerSignatureCommand } from './commands/signature.js';
import { registerStatusCommand } from './commands/status.js';
import {
  registerSubmissionCommand,
  type SubmissionCommandDependencies,
} from './commands/submission.js';
import {
  registerSubmitCommand,
  type SubmitCommandDependencies,
} from './commands/submit.js';
import { registerTestCommand } from './commands/test.js';

export interface CliDependencies {
  readonly auth?: AuthCommandDependencies | undefined;
  readonly problem?: ProblemCommandDependencies | undefined;
  readonly submission?: SubmissionCommandDependencies | undefined;
  readonly submit?: SubmitCommandDependencies | undefined;
}

export function createProgram(deps: CliDependencies = {}): Command {
  const program = new Command();

  program
    .name('leetx')
    .description('Multi-language LeetCode practice management CLI')
    .version('0.1.0')
    .option(
      '-w, --workspace <path>',
      'Path to the LeetX workspace (defaults to current working directory)',
    );

  registerInitCommand(program);
  registerConfigCommand(program);
  registerDoctorCommand(program);
  registerAuthCommand(program, deps.auth);
  registerProblemCommand(program, deps.problem);
  registerPickCommand(program);
  registerSetupCommand(program);
  registerListCommand(program);
  registerShowCommand(program);
  registerStatusCommand(program);
  registerApproachCommand(program);
  registerNoteCommand(program);
  registerEditCommand(program);
  registerPromoteCommand(program);
  registerCompareCommand(program);
  registerTestCommand(program);
  registerSignatureCommand(program);
  registerSubmissionCommand(program, deps.submission);
  registerSubmitCommand(program, deps.submit);

  return program;
}

export async function runCli(
  argv: readonly string[] = process.argv,
  deps: CliDependencies = {},
): Promise<void> {
  const program = createProgram(deps);
  try {
    await program.parseAsync([...argv]);
  } catch (error) {
    if (error instanceof LeetxError) {
      console.error(chalk.red(`Error [${error.code}]: ${error.message}`));
      process.exitCode = error.exitCode;
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`Unexpected error: ${message}`));
    process.exitCode = 1;
  }
}

function isCliEntrypoint(): boolean {
  const invoked = process.argv[1];
  if (!invoked) {
    return false;
  }
  try {
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    const invokedPath = realpathSync(invoked);
    return modulePath === invokedPath;
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  await runCli();
}
