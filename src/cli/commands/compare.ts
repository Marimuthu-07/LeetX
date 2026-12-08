import chalk from 'chalk';
import type { Command } from 'commander';
import { createCliContext } from '../context.js';

export interface CompareCommandOptions {
  approaches?: string;
  json?: boolean;
}

export function registerCompareCommand(program: Command): void {
  program
    .command('compare [id]')
    .description('Compare approaches side-by-side (complexity, last test run, submission flags)')
    .option('-a, --approaches <names>', 'Comma-separated approach names to filter')
    .option('--json', 'Output raw JSON')
    .action(async (id: string | undefined, options: CompareCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);

      const filterNames = options.approaches
        ? options.approaches
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

      const report = await ctx.approachManager.compareApproaches(id, filterNames);

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      const { problem, approaches } = report;
      console.log(
        chalk.bold(`Compare Approaches: #${problem.frontendId} ${problem.title} (${problem.difficulty})`),
      );

      if (approaches.length === 0) {
        console.log(
          chalk.yellow(
            `No matching approaches found for #${problem.id}. Run "leetx approach ${problem.id} add --name <name>".`,
          ),
        );
        return;
      }

      const header = [
        'Approach'.padEnd(20),
        'Complexity'.padEnd(20),
        'Flags'.padEnd(18),
        'Languages & Last Run',
      ].join('  ');
      console.log(`  ${chalk.dim(header)}`);

      for (const row of approaches) {
        const marker = row.isActive ? chalk.green('*') : ' ';
        const nameCol = `${marker} ${row.name}`.padEnd(20);
        const complexityText = row.complexity
          ? `${row.complexity.time} / ${row.complexity.space}`
          : '-';
        const complexityCol = complexityText.padEnd(20);

        const flags: string[] = [];
        if (row.isSubmissionCandidate) flags.push('candidate');
        if (row.languages.some((l) => l.isSubmitted)) flags.push('submitted');
        if (row.languages.some((l) => l.isStaleSubmission)) flags.push('stale');
        const flagsCol = (flags.length > 0 ? flags.join(', ') : '-').padEnd(18);

        const langSummary =
          row.languages.length === 0
            ? '(no languages)'
            : row.languages
                .map((l) => {
                  const runText = l.lastRunSummary
                    ? `${l.lastRunSummary.passed}/${l.lastRunSummary.total} (${l.lastRunSummary.maxDurationMs}ms)`
                    : 'untested';
                  return `${l.languageId}: ${l.status} [${runText}]`;
                })
                .join('; ');

        console.log(`  ${nameCol}  ${complexityCol}  ${flagsCol}  ${langSummary}`);
      }
    });
}
