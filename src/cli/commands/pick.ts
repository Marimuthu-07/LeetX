import { input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import type { Command } from 'commander';
import type { Difficulty } from '../../config/schema.js';
import type { PickProblemResult, ProblemManager } from '../../core/problem-manager.js';
import { createCliContext } from '../context.js';
import { isInteractiveTerminal } from '../prompts/confirm.js';

export interface PickCommandOptions {
  title?: string;
  slug?: string;
  difficulty?: Difficulty;
  tags?: string;
  json?: boolean;
}

export interface LocalPickRuntime {
  readonly problemManager?: ProblemManager | undefined;
  readonly isInteractive?: (() => boolean) | undefined;
}

export async function runLocalPickFlow(
  id: number,
  options: PickCommandOptions,
  workspaceRoot?: string,
  runtime: LocalPickRuntime = {},
): Promise<PickProblemResult> {
  const problemManager = runtime.problemManager ?? createCliContext(workspaceRoot).problemManager;
  const interactive = (runtime.isInteractive ?? isInteractiveTerminal)();

  let title = options.title;
  let difficulty = options.difficulty;

  // Only prompt if problem does not exist yet and we are in an interactive terminal without --title.
  const existingList = await problemManager.listProblems();
  const exists = existingList.problems.some((p) => p.metadata.id === id);

  if (!exists && !title && interactive) {
    title = await input({
      message: `Title for problem #${id}:`,
      default: `Problem ${id}`,
    });
    if (!difficulty) {
      difficulty = await select<Difficulty>({
        message: 'Difficulty:',
        default: 'medium',
        choices: [
          { name: 'Easy', value: 'easy' },
          { name: 'Medium', value: 'medium' },
          { name: 'Hard', value: 'hard' },
        ],
      });
    }
  }

  const tags = options.tags
    ? options.tags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;

  return problemManager.pickProblem({
    id,
    title,
    slug: options.slug,
    difficulty,
    tags,
  });
}

export function printLocalPickResult(result: PickProblemResult): void {
  if (result.created) {
    console.log(chalk.green(`Created problem #${result.metadata.id}: ${result.metadata.title}`));
    console.log(`  Directory: ${result.problemDir}`);
    console.log(`  Files:     ${result.filesCreated.length} created`);
  } else {
    console.log(
      chalk.cyan(
        `Selected existing problem #${result.metadata.id}: ${result.metadata.title} (${result.problemDir})`,
      ),
    );
  }
}

export function registerPickCommand(program: Command): void {
  program
    .command('pick <id>')
    .description('Select an existing problem or scaffold a new local problem directory')
    .option('-t, --title <title>', 'Problem title (used when creating a new problem)')
    .option('-s, --slug <slug>', 'Problem slug (defaults to slugified title)')
    .option('-d, --difficulty <level>', 'Difficulty: easy, medium, or hard')
    .option('--tags <tags>', 'Comma-separated topic tags')
    .action(async (rawId: string, options: PickCommandOptions, cmd: Command) => {
      const id = Number(rawId);
      if (!Number.isInteger(id) || id <= 0) {
        console.error(chalk.red(`Invalid problem ID "${rawId}". Provide a positive integer.`));
        process.exitCode = 1;
        return;
      }

      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const result = await runLocalPickFlow(id, options, globalOpts.workspace);
      printLocalPickResult(result);
    });
}
