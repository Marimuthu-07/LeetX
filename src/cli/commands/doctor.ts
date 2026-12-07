import chalk from 'chalk';
import type { Command } from 'commander';
import type { DoctorSeverity } from '../../core/workspace-manager.js';
import { createCliContext } from '../context.js';

function formatStatusBadge(status: DoctorSeverity): string {
  switch (status) {
    case 'ok':
      return chalk.green('[OK]  ');
    case 'warn':
      return chalk.yellow('[WARN]');
    case 'error':
      return chalk.red('[ERR] ');
  }
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('Verify Node.js, Git, workspace integrity, and language toolchains')
    .option('--json', 'Output diagnostics as JSON')
    .action(async (options: { json?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const report = await ctx.workspaceManager.runDoctor();

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        if (report.hasErrors) {
          process.exitCode = 1;
        }
        return;
      }

      console.log(chalk.bold(`LeetX Doctor (${report.workspaceRoot})`));
      for (const check of report.checks) {
        const badge = formatStatusBadge(check.status);
        const details = check.details ? chalk.dim(` (${check.details})`) : '';
        console.log(`  ${badge} ${check.name.padEnd(20)} ${check.message}${details}`);
      }

      if (report.hasErrors) {
        process.exitCode = 1;
      }
    });
}
