import chalk from 'chalk';
import type { Command } from 'commander';
import type { Difficulty, ProblemStatus } from '../../config/schema.js';
import { createCliContext } from '../context.js';

export interface ListCommandOptions {
  difficulty?: Difficulty;
  status?: ProblemStatus;
  tag?: string;
  json?: boolean;
}

export function registerListCommand(program: Command): void {
  program
    .command('list')
    .description('List problems in the current LeetX workspace')
    .option('-d, --difficulty <level>', 'Filter by difficulty (easy, medium, hard)')
    .option('-s, --status <status>', 'Filter by status (unstarted, in_progress, solved, revisit)')
    .option('-t, --tag <tag>', 'Filter by topic tag')
    .option('--json', 'Output raw JSON')
    .action(async (options: ListCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const result = await ctx.problemManager.listProblems({
        difficulty: options.difficulty,
        status: options.status,
        tag: options.tag,
      });

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              activeProblemId: result.activeProblemId,
              problems: result.problems.map((p) => ({
                problemDir: p.problemDir,
                ...p.metadata,
              })),
            },
            null,
            2,
          ),
        );
        return;
      }

      if (result.problems.length === 0) {
        console.log(chalk.yellow('No problems found in this workspace. Run "leetx pick <id>" to create one.'));
        return;
      }

      console.log(chalk.bold(`Problems (${result.problems.length})`));
      for (const { metadata } of result.problems) {
        const activeMarker = result.activeProblemId === metadata.id ? chalk.green('*') : ' ';
        const idCol = String(metadata.id).padStart(4, '0');
        const diffColor =
          metadata.difficulty === 'easy'
            ? chalk.green
            : metadata.difficulty === 'medium'
              ? chalk.yellow
              : chalk.red;
        const tagsText = metadata.tags.length > 0 ? chalk.dim(` [${metadata.tags.join(', ')}]`) : '';

        console.log(
          `${activeMarker} ${idCol}  ${metadata.title.padEnd(28)} ${diffColor(metadata.difficulty.padEnd(7))} ${metadata.status.padEnd(12)}${tagsText}`,
        );
      }
    });
}
