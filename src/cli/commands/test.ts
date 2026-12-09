import chalk from 'chalk';
import type { Command } from 'commander';
import type { ComparisonMode } from '../../config/schema.js';
import { ConfigValidationError } from '../../core/errors.js';
import type { TestSuiteKind } from '../../core/test-case-manager.js';
import {
  MAX_TEST_TIMEOUT_MS,
  MIN_TEST_TIMEOUT_MS,
  validateTestTimeoutMs,
} from '../../testing/test-runner.js';
import { createCliContext } from '../context.js';
import { confirmExplicitly } from '../prompts/confirm.js';

export interface TestAddOptions {
  args: string;
  expected: string;
  name?: string;
  suite?: string;
  mode?: string;
}

export interface TestListOptions {
  suite?: string;
  json?: boolean;
}

export interface TestRemoveOptions {
  case: string;
  suite?: string;
  yes?: boolean;
}

export interface TestRunCommandOptions {
  approach?: string;
  lang?: string;
  allApproaches?: boolean;
  allLangs?: boolean;
  suite?: string;
  timeout?: string;
  keepTemp?: boolean;
  json?: boolean;
}

function parseTimeoutOption(raw?: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ConfigValidationError(
      `Invalid --timeout "${raw}". Expected an integer between ${MIN_TEST_TIMEOUT_MS} and ${MAX_TEST_TIMEOUT_MS} ms.`,
    );
  }
  return validateTestTimeoutMs(Number(trimmed));
}

function parseSuiteKind(raw?: string): TestSuiteKind | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === 'examples' || raw === 'custom') {
    return raw;
  }
  throw new ConfigValidationError(`Invalid suite "${raw}". Expected "examples" or "custom".`);
}

export function registerTestCommand(program: Command): void {
  const testCmd = program
    .command('test')
    .description('Manage test cases for a problem');

  testCmd
    .command('add [id]')
    .description('Add a test case to a problem suite (examples or custom)')
    .requiredOption('--args <json>', 'JSON array of arguments matching the problem signature')
    .requiredOption('--expected <json>', 'Expected return value as JSON')
    .option('-n, --name <name>', 'Optional descriptive test case name')
    .option('-s, --suite <suite>', 'Target suite (examples or custom)', 'examples')
    .option(
      '-m, --mode <mode>',
      'Comparison mode (exact, unordered_array, float_tolerance)',
      'exact',
    )
    .action(async (id: string | undefined, options: TestAddOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const suite = parseSuiteKind(options.suite) ?? 'examples';

      const result = await ctx.testCaseManager.addTestCase({
        problemIdentifier: id,
        argsJson: options.args,
        expectedJson: options.expected,
        name: options.name,
        suite,
        mode: options.mode as ComparisonMode | undefined,
      });

      if (result.warning) {
        console.log(chalk.yellow(`Warning: ${result.warning}`));
      }

      const nameLabel = result.testCase.name ? ` (${result.testCase.name})` : '';
      console.log(
        chalk.green(
          `Added test case "${result.testCase.id}"${nameLabel} to ${result.suiteKind} suite for #${result.problem.id} ${result.problem.title}`,
        ),
      );
      console.log(`  args:     ${JSON.stringify(result.testCase.args)}`);
      console.log(`  expected: ${JSON.stringify(result.testCase.expected)}`);
      console.log(`  mode:     ${result.testCase.comparisonMode}`);
    });

  testCmd
    .command('list [id]')
    .description('List test cases for a problem')
    .option('-s, --suite <suite>', 'Filter suite (examples, custom, or all)', 'all')
    .option('--json', 'Output raw JSON')
    .action(async (id: string | undefined, options: TestListOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);

      const suiteOpt = options.suite ?? 'all';
      if (suiteOpt !== 'all' && suiteOpt !== 'examples' && suiteOpt !== 'custom') {
        throw new ConfigValidationError(
          `Invalid suite "${suiteOpt}". Expected "examples", "custom", or "all".`,
        );
      }

      const result = await ctx.testCaseManager.listTestCases(id, suiteOpt);

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              problemId: result.problem.id,
              signature: result.problem.signature ?? null,
              examples: result.examples,
              custom: result.custom,
            },
            null,
            2,
          ),
        );
        return;
      }

      const total = result.examples.length + result.custom.length;
      if (total === 0) {
        console.log(
          chalk.yellow(
            `No test cases found for #${result.problem.id} ${result.problem.title}. Run "leetx test add ${result.problem.id} --args ... --expected ..." to add one.`,
          ),
        );
        return;
      }

      console.log(chalk.bold(`Test Cases for #${result.problem.id} ${result.problem.title} (${total})`));
      for (const [suiteLabel, cases] of [
        ['examples', result.examples],
        ['custom', result.custom],
      ] as const) {
        if (cases.length === 0) {
          continue;
        }
        console.log(`  ${suiteLabel} (${cases.length}):`);
        for (const testCase of cases) {
          const title = testCase.name ? ` (${testCase.name})` : '';
          console.log(
            `    - ${testCase.id}${title} [${testCase.comparisonMode}]: args=${JSON.stringify(testCase.args)} -> expected=${JSON.stringify(testCase.expected)}`,
          );
        }
      }
    });

  testCmd
    .command('remove [id]')
    .description('Remove a test case by ID (requires confirmation)')
    .requiredOption('-c, --case <caseId>', 'Test case ID to remove (e.g. ex-1, cu-1)')
    .option('-s, --suite <suite>', 'Optional suite hint (examples or custom)')
    .option('-y, --yes', 'Confirm removal non-interactively')
    .action(async (id: string | undefined, options: TestRemoveOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const suite = parseSuiteKind(options.suite);

      const located = await ctx.testCaseManager.findTestCaseLocation(id, options.case, suite);
      const confirmed = await confirmExplicitly(
        `Permanently remove test case "${located.testCase.id}" from ${located.suiteKind} suite for problem #${located.problem.id}?`,
        { yes: options.yes },
      );
      if (!confirmed) {
        console.log(chalk.yellow('Removal cancelled. Test case was kept untouched.'));
        process.exitCode = 1;
        return;
      }

      const removed = await ctx.testCaseManager.removeTestCase({
        problemIdentifier: located.problem.id,
        caseId: located.testCase.id,
        suite: located.suiteKind,
      });

      console.log(
        chalk.green(
          `Removed test case "${removed.removedCase.id}" from ${removed.suiteKind} suite for #${removed.problem.id}.`,
        ),
      );
    });

  testCmd
    .command('run [id]')
    .description('Compile and execute test cases for an approach and language locally')
    .option('-a, --approach <name>', 'Approach name (defaults to active approach)')
    .option('-l, --lang <language>', 'Language ID (defaults to active/default language)')
    .option('--all-approaches', 'Run tests across all approaches for this problem')
    .option('--all-langs', 'Run tests across all verified languages for the target approach(es)')
    .option('-s, --suite <suite>', 'Test suite to run (examples, custom, or all)', 'all')
    .option('-t, --timeout <ms>', 'Override per-case test timeout in milliseconds (100..120000)')
    .option('--keep-temp', 'Preserve temporary execution directory when tests or compile fail')
    .option('--json', 'Output raw JSON results')
    .action(async (id: string | undefined, options: TestRunCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);

      if (options.approach && options.allApproaches) {
        throw new ConfigValidationError('Cannot specify both --approach and --all-approaches.');
      }
      if (options.lang && options.allLangs) {
        throw new ConfigValidationError('Cannot specify both --lang and --all-langs.');
      }

      const suiteOpt = options.suite ?? 'all';
      if (suiteOpt !== 'all' && suiteOpt !== 'examples' && suiteOpt !== 'custom') {
        throw new ConfigValidationError(
          `Invalid suite "${suiteOpt}". Expected "examples", "custom", or "all".`,
        );
      }

      const timeoutMs = parseTimeoutOption(options.timeout);

      if (options.allApproaches || options.allLangs) {
        const matrix = await ctx.testRunner.runMatrix({
          problemIdentifier: id,
          approachName: options.approach,
          language: options.lang,
          allApproaches: Boolean(options.allApproaches),
          allLangs: Boolean(options.allLangs),
          suiteKind: suiteOpt,
          timeoutMs,
          keepTempOnFailure: Boolean(options.keepTemp),
          onWarning: (msg) => {
            console.error(chalk.yellow(msg));
          },
        });

        if (options.json) {
          console.log(JSON.stringify(matrix, null, 2));
          if (matrix.hasFailures) {
            process.exitCode = 1;
          }
          return;
        }

        console.log(
          chalk.bold(`Test Matrix: #${matrix.problemId} (suite: ${matrix.suiteKind})`),
        );
        const header = [
          'Approach'.padEnd(20),
          'Language'.padEnd(12),
          'Result'.padEnd(10),
          'Duration'.padEnd(10),
          'Status',
        ].join('  ');
        console.log(`  ${chalk.dim(header)}`);

        for (const entry of matrix.entries) {
          const resultCol =
            entry.status === 'skipped'
              ? '-'.padEnd(10)
              : `${entry.passedCount}/${entry.totalCount}`.padEnd(10);
          const durationCol =
            entry.status === 'skipped' ? '-'.padEnd(10) : `${entry.durationMs}ms`.padEnd(10);
          const statusLabel =
            entry.status === 'passing'
              ? chalk.green('passing')
              : entry.status === 'skipped'
                ? chalk.yellow(entry.reason ?? 'skipped: no runner')
                : chalk.red(entry.reason ? `${entry.status}: ${entry.reason}` : entry.status);

          console.log(
            `  ${entry.approachName.padEnd(20)}  ${entry.languageId.padEnd(12)}  ${resultCol}  ${durationCol}  ${statusLabel}`,
          );
        }

        if (matrix.hasFailures) {
          process.exitCode = 1;
        }
        return;
      }

      const result = await ctx.testRunner.runTests({
        problemIdentifier: id,
        approachName: options.approach,
        language: options.lang,
        suiteKind: suiteOpt,
        timeoutMs,
        keepTempOnFailure: Boolean(options.keepTemp),
        onWarning: (msg) => {
          console.error(chalk.yellow(msg));
        },
      });

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        if (result.passedCount < result.totalCount) {
          process.exitCode = 1;
        }
        return;
      }

      console.log(
        chalk.bold(
          `Test Run: #${result.problemId} [${result.approachName} / ${result.languageId}] (${result.suiteKind})`,
        ),
      );
      const hasCompileFailure = result.results.some((item) => item.errorKind === 'compile');
      if (hasCompileFailure) {
        console.log(chalk.red('  Compilation failed'));
      } else if (result.compileDurationMs !== undefined) {
        console.log(chalk.dim(`  Compiled in ${result.compileDurationMs}ms`));
      }

      for (let i = 0; i < result.results.length; i += 1) {
        const item = result.results[i]!;
        if (item.errorKind === 'compile') {
          const errorText =
            item.errorMessage?.trimEnd() || item.stderr.trimEnd() || 'Compilation failed';
          const lines = errorText.split('\n');
          console.log(chalk.red(`  compile: ${lines[0]}`));
          for (const extraLine of lines.slice(1)) {
            console.log(chalk.red(`    ${extraLine}`));
          }
          const notRunCount = result.results.length - i;
          console.log(
            chalk.yellow(`  ${notRunCount} test ${notRunCount === 1 ? 'case' : 'cases'} not run.`),
          );
          break;
        }
        const badge = item.passed ? chalk.green('[PASS]') : chalk.red('[FAIL]');
        const label = item.name ? `${item.caseId} (${item.name})` : item.caseId;
        console.log(`  ${badge} ${label} (${item.durationMs}ms)`);
        if (item.stdout.trim().length > 0) {
          console.log(chalk.dim(`    stdout: ${item.stdout.trimEnd()}`));
        }
        if (!item.passed) {
          if (item.errorKind === 'assertion') {
            console.log(chalk.red(`    expected: ${JSON.stringify(item.expected)}`));
            console.log(chalk.red(`    actual:   ${JSON.stringify(item.actual)}`));
          } else if (item.errorMessage) {
            const lines = item.errorMessage.split('\n');
            console.log(chalk.red(`    ${item.errorKind ?? 'error'}: ${lines[0]}`));
            for (const extraLine of lines.slice(1)) {
              console.log(chalk.red(`    ${extraLine}`));
            }
          }
        }
      }

      const summaryColor =
        result.passedCount === result.totalCount ? chalk.green : chalk.red;
      console.log(
        summaryColor(
          `Summary: ${result.passedCount}/${result.totalCount} passed in ${result.totalDurationMs}ms`,
        ),
      );
      if (result.preservedTempDir) {
        console.log(chalk.yellow(`Preserved temp directory: ${result.preservedTempDir}`));
      }

      if (result.passedCount < result.totalCount) {
        process.exitCode = 1;
      }
    });
}
