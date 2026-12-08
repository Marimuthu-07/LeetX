import { input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import type { Command } from 'commander';
import { ConflictError, LeetxError } from '../../core/errors.js';
import { validateApproachName } from '../../utils/paths.js';
import { createCliContext } from '../context.js';
import { confirmExplicitly, isInteractiveTerminal } from '../prompts/confirm.js';

export interface ApproachCommandOptions {
  name?: string;
  lang?: string;
  displayName?: string;
  summary?: string;
  pattern?: string;
  time?: string;
  space?: string;
  activate?: boolean;
  yes?: boolean;
  json?: boolean;
}

export function registerApproachCommand(program: Command): void {
  program
    .command('approach <id> <action>')
    .description('Manage problem approaches (actions: add, list, remove)')
    .option('-n, --name <name>', 'Approach identifier (e.g. brute-force, hashmap)')
    .option('-l, --lang <language>', 'Language to initialize for this approach')
    .option('--display-name <title>', 'Human-readable approach title')
    .option('--summary <text>', 'Short description of the algorithmic idea')
    .option('--pattern <pattern>', 'Algorithm/data-structure pattern tag')
    .option('--time <complexity>', 'Time complexity (e.g. O(n))')
    .option('--space <complexity>', 'Space complexity (e.g. O(n))')
    .option('--activate', 'Mark this approach as active for the problem')
    .option('-y, --yes', 'Confirm destructive actions non-interactively')
    .option('--json', 'Output raw JSON (for list)')
    .action(
      async (
        problemId: string,
        action: string,
        options: ApproachCommandOptions,
        cmd: Command,
      ) => {
        const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
        const ctx = createCliContext(globalOpts.workspace);
        const normalizedAction = action.trim().toLowerCase();

        if (normalizedAction === 'add') {
          let name = options.name;
          if (!name && isInteractiveTerminal()) {
            name = await input({ message: 'Approach name (e.g. brute-force, hashmap):' });
          }
          if (!name || !name.trim()) {
            throw new ConflictError('Approach name is required. Pass --name <approach-name>.');
          }

          const result = await ctx.approachManager.addApproach({
            problemIdentifier: problemId,
            name,
            displayName: options.displayName,
            summary: options.summary,
            pattern: options.pattern,
            timeComplexity: options.time,
            spaceComplexity: options.space,
            language: options.lang,
            activate: options.activate,
          });

          if (result.createdApproach) {
            console.log(
              chalk.green(
                `Added approach "${result.approach.name}" (${result.addedLanguage}) to problem #${result.problem.id}: ${result.problem.title}`,
              ),
            );
          } else {
            console.log(
              chalk.green(
                `Added language "${result.addedLanguage}" to existing approach "${result.approach.name}" for problem #${result.problem.id}`,
              ),
            );
          }
          console.log(`  Approach dir:  ${result.approachDir}`);
          console.log(`  Solution file: ${result.solutionFilePath}`);
          if (result.starterNote) {
            console.log(chalk.yellow(`  Note: ${result.starterNote}`));
          }
          return;
        }

        if (normalizedAction === 'list') {
          const result = await ctx.approachManager.listApproaches(problemId);

          if (options.json) {
            console.log(
              JSON.stringify(
                {
                  problemId: result.problem.id,
                  activeApproach: result.problem.activeApproach,
                  approaches: result.approaches.map((a) => ({
                    approachDir: a.approachDir,
                    ...a.metadata,
                  })),
                },
                null,
                2,
              ),
            );
            return;
          }

          if (result.approaches.length === 0) {
            console.log(
              chalk.yellow(
                `No approaches found for problem #${result.problem.id}. Run "leetx approach ${result.problem.id} add --name <name>".`,
              ),
            );
            return;
          }

          console.log(
            chalk.bold(`Approaches for #${result.problem.id} ${result.problem.title}`),
          );
          for (const { metadata } of result.approaches) {
            const activeMarker = result.problem.activeApproach === metadata.name ? chalk.green('*') : ' ';
            const complexity = metadata.complexity
              ? chalk.dim(` [Time: ${metadata.complexity.time}, Space: ${metadata.complexity.space}]`)
              : '';
            const candidate = metadata.isSubmissionCandidate ? chalk.cyan(' [candidate]') : '';
            console.log(`${activeMarker} ${metadata.name} (${metadata.displayName})${complexity}${candidate}`);

            const langs = Object.entries(metadata.languages);
            for (const [langId, langState] of langs) {
              console.log(`    - ${langId}: ${langState.entryFile} (${langState.status})`);
            }
          }
          return;
        }

        if (normalizedAction === 'remove') {
          let name = options.name;
          if (!name && isInteractiveTerminal()) {
            const listed = await ctx.approachManager.listApproaches(problemId);
            if (listed.approaches.length === 0) {
              throw new ConflictError(`Problem #${listed.problem.id} has no approaches to remove.`);
            }
            name = await select({
              message: 'Select approach to remove:',
              choices: listed.approaches.map((a) => ({
                name: `${a.metadata.name} (${a.metadata.displayName})`,
                value: a.metadata.name,
              })),
            });
          }
          if (!name || !name.trim()) {
            throw new ConflictError('Approach name is required. Pass --name <approach-name>.');
          }
          const validatedName = validateApproachName(name);

          const confirmed = await confirmExplicitly(
            `Permanently remove approach "${validatedName}" and all its language files for problem #${problemId}?`,
            { yes: options.yes },
          );
          if (!confirmed) {
            console.log(chalk.yellow('Removal cancelled. Existing approach files were kept untouched.'));
            process.exitCode = 1;
            return;
          }

          const removed = await ctx.approachManager.removeApproach(problemId, name);
          console.log(chalk.green(`Removed approach "${removed.removedName}" from problem #${problemId}.`));
          if (removed.nextActiveApproach) {
            console.log(`  Active approach is now: ${removed.nextActiveApproach}`);
          }
          if (removed.staleSubmissionLanguages.length > 0) {
            console.log(
              chalk.yellow(
                `  Warning: Promoted submission manifest entries for [${removed.staleSubmissionLanguages.join(', ')}] were marked stale because their source approach was removed (files in submissions/ were preserved).`,
              ),
            );
          }
          return;
        }

        throw new LeetxError(
          'INVALID_ACTION',
          `Unknown approach action "${action}". Expected one of: add, list, remove.`,
        );
      },
    );
}
