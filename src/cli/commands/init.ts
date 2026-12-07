import { input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import type { Command } from 'commander';
import path from 'node:path';
import { createCliContext } from '../context.js';
import { confirmExplicitly, isInteractiveTerminal } from '../prompts/confirm.js';

export interface InitCommandOptions {
  name?: string;
  lang?: string;
  problemsDir?: string;
  force?: boolean;
  yes?: boolean;
}

export function registerInitCommand(program: Command): void {
  program
    .command('init')
    .description('Initialize a LeetX practice workspace in the current directory')
    .option('-n, --name <name>', 'Workspace display name')
    .option('-l, --lang <language>', 'Default programming language')
    .option('--problems-dir <dir>', 'Directory for problem folders (relative to workspace)')
    .option('-f, --force', 'Re-initialize existing .leetx metadata files (requires confirmation)')
    .option('-y, --yes', 'Skip interactive prompts and accept defaults / explicit flags')
    .action(async (options: InitCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const alreadyInitialized = await ctx.workspaceManager.isInitialized();

      if (alreadyInitialized) {
        if (!options.force) {
          console.error(
            chalk.yellow(
              `Workspace already initialized at ${ctx.workspaceRoot}. Use --force to re-initialize metadata without deleting problems.`,
            ),
          );
          process.exitCode = 1;
          return;
        }

        const confirmed = await confirmExplicitly(
          'Workspace .leetx metadata already exists. Overwrite config/language/state files? (Your problems directory will be preserved.)',
          { yes: options.yes },
        );
        if (!confirmed) {
          console.log(chalk.yellow('Initialization cancelled. Existing files were left untouched.'));
          process.exitCode = 1;
          return;
        }
      }

      let workspaceName = options.name;
      let defaultLanguage = options.lang;

      if (!options.yes && isInteractiveTerminal()) {
        if (!workspaceName) {
          workspaceName = await input({
            message: 'Workspace name:',
            default: path.basename(ctx.workspaceRoot) || 'LeetX',
          });
        }
        if (!defaultLanguage) {
          defaultLanguage = await select({
            message: 'Default language:',
            default: 'java',
            choices: [
              { name: 'Java', value: 'java' },
              { name: 'Python 3', value: 'python3' },
              { name: 'C++', value: 'cpp' },
              { name: 'C', value: 'c' },
              { name: 'JavaScript', value: 'javascript' },
              { name: 'TypeScript', value: 'typescript' },
              { name: 'C#', value: 'csharp' },
              { name: 'Go', value: 'go' },
            ],
          });
        }
      }

      const result = await ctx.workspaceManager.initWorkspace({
        workspaceName,
        defaultLanguage,
        problemsDir: options.problemsDir,
        overwrite: Boolean(options.force),
      });

      console.log(chalk.green(`Initialized LeetX workspace at ${result.workspaceRoot}`));
      console.log(`  Config:   ${result.configPath}`);
      console.log(`  Problems: ${result.problemsDir}`);
      console.log(`  Default language: ${result.config.defaultLanguage}`);
    });
}
