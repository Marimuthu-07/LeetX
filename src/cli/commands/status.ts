import chalk from 'chalk';
import type { Command } from 'commander';
import { createCliContext } from '../context.js';

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Show current workspace progress, active problem, and active approach')
    .option('--json', 'Output raw JSON')
    .action(async (options: { json?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const summary = await ctx.problemManager.getWorkspaceStatus();

      if (options.json) {
        console.log(JSON.stringify(summary, null, 2));
        return;
      }

      console.log(chalk.bold(`LeetX Status — ${summary.config.workspaceName}`));
      console.log(`  Workspace:        ${ctx.workspaceRoot}`);
      console.log(`  Default language: ${summary.config.defaultLanguage}`);
      console.log(`  Total problems:   ${summary.totalProblems}`);
      console.log(
        `  By status:        unstarted=${summary.byStatus.unstarted}, in_progress=${summary.byStatus.in_progress}, solved=${summary.byStatus.solved}, revisit=${summary.byStatus.revisit}`,
      );
      console.log(
        `  By difficulty:    easy=${summary.byDifficulty.easy}, medium=${summary.byDifficulty.medium}, hard=${summary.byDifficulty.hard}`,
      );
      console.log(
        `  Active context:   problem=${summary.state.activeProblemId ?? '(none)'}, approach=${summary.state.activeApproach ?? '(none)'}, lang=${summary.state.activeLanguage ?? '(none)'}`,
      );

      if (summary.activeProblem) {
        const active = summary.activeProblem;
        console.log(
          `  Active problem:   #${active.metadata.frontendId} ${active.metadata.title} (${active.approaches.length} approach(es), ${active.submissions.length} promoted submission(s))`,
        );
      }
    });
}
