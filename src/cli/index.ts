#!/usr/bin/env node
import chalk from 'chalk';
import { Command } from 'commander';
import { LeetxError } from '../core/errors.js';
import { registerConfigCommand } from './commands/config.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerInitCommand } from './commands/init.js';
import { registerListCommand } from './commands/list.js';
import { registerPickCommand } from './commands/pick.js';

export function createProgram(): Command {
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
  registerPickCommand(program);
  registerListCommand(program);

  return program;
}

export async function runCli(argv: readonly string[] = process.argv): Promise<void> {
  const program = createProgram();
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

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isEntrypoint || process.argv[1]?.endsWith('leetx')) {
  await runCli();
}
