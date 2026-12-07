import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_DIRECTORY_CONFIG,
  DEFAULT_ENABLED_LANGUAGES,
  DEFAULT_PROBLEM_ID_PAD_WIDTH,
  DEFAULT_TEST_TIMEOUT_MS,
} from '../config/defaults.js';
import {
  SafeDirectorySegmentSchema,
  WorkspaceConfigSchema,
  type LanguagesConfig,
  type WorkspaceConfig,
  type WorkspaceState,
} from '../config/schema.js';
import { resolveLanguageDescriptor } from '../languages/catalog.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import { ensureDir, pathExists } from '../storage/atomic-fs.js';
import {
  getConfigPath,
  getLanguagesPath,
  getLeetxDir,
  getProblemsRootDir,
  getStatePath,
} from '../utils/paths.js';
import { resolveExecutable, runProcess } from '../utils/process.js';
import { ConfigValidationError, ConflictError, UnsupportedLanguageError } from './errors.js';

export interface InitWorkspaceOptions {
  readonly workspaceName?: string | undefined;
  readonly defaultLanguage?: string | undefined;
  readonly problemsDir?: string | undefined;
  readonly overwrite?: boolean | undefined;
}

export interface InitWorkspaceResult {
  readonly workspaceRoot: string;
  readonly leetxDir: string;
  readonly configPath: string;
  readonly languagesPath: string;
  readonly statePath: string;
  readonly problemsDir: string;
  readonly config: WorkspaceConfig;
  readonly reinitialized: boolean;
}

export type DoctorSeverity = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
  readonly category: 'runtime' | 'workspace' | 'git' | 'toolchain';
  readonly name: string;
  readonly status: DoctorSeverity;
  readonly message: string;
  readonly details?: string | undefined;
}

export interface DoctorReport {
  readonly workspaceRoot: string;
  readonly checkedAt: string;
  readonly checks: readonly DoctorCheck[];
  readonly hasErrors: boolean;
  readonly hasWarnings: boolean;
}

export class WorkspaceManager {
  private readonly workspaceRoot: string;
  private readonly storage: StorageBackend;

  constructor(workspaceRoot: string, storage: StorageBackend) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.storage = storage;
  }

  async isInitialized(): Promise<boolean> {
    return this.storage.isInitialized();
  }

  async initWorkspace(options: InitWorkspaceOptions = {}): Promise<InitWorkspaceResult> {
    const alreadyInitialized = await this.storage.isInitialized();
    if (alreadyInitialized && !options.overwrite) {
      throw new ConflictError(
        `LeetX workspace already exists at "${getLeetxDir(this.workspaceRoot)}". Pass --force (with confirmation) to re-initialize metadata files.`,
      );
    }

    const rawLanguage = options.defaultLanguage ?? 'java';
    const languageDescriptor = resolveLanguageDescriptor(rawLanguage);
    if (!languageDescriptor) {
      throw new UnsupportedLanguageError(rawLanguage);
    }

    const now = new Date().toISOString();
    const rawProblemsDir = options.problemsDir ?? DEFAULT_DIRECTORY_CONFIG.problemsDir;
    const dirCheck = SafeDirectorySegmentSchema.safeParse(rawProblemsDir);
    if (!dirCheck.success) {
      const msg = dirCheck.error.issues.map((i) => i.message).join('; ');
      throw new ConfigValidationError(`Invalid problemsDir "${rawProblemsDir}": ${msg}`, dirCheck.error);
    }

    const config: WorkspaceConfig = WorkspaceConfigSchema.parse({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      workspaceName: options.workspaceName ?? (path.basename(this.workspaceRoot) || 'LeetX'),
      defaultLanguage: languageDescriptor.id,
      defaultProvider: 'local',
      problemIdPadWidth: DEFAULT_PROBLEM_ID_PAD_WIDTH,
      testTimeoutMs: DEFAULT_TEST_TIMEOUT_MS,
      directories: {
        ...DEFAULT_DIRECTORY_CONFIG,
        problemsDir: dirCheck.data,
      },
      createdAt: now,
      updatedAt: now,
    });

    const languagesConfig: LanguagesConfig = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      enabled: [...DEFAULT_ENABLED_LANGUAGES],
      languages: {},
      updatedAt: now,
    };

    const state: WorkspaceState = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      activeProblemId: null,
      activeApproach: null,
      activeLanguage: config.defaultLanguage,
      lastDoctorRunAt: null,
      updatedAt: now,
    };

    const leetxDir = getLeetxDir(this.workspaceRoot);
    const problemsDir = getProblemsRootDir(this.workspaceRoot, config);

    await ensureDir(leetxDir);
    await ensureDir(problemsDir);

    await this.storage.writeConfig(config);
    if (!alreadyInitialized || !(await pathExists(getLanguagesPath(this.workspaceRoot))) || options.overwrite) {
      await this.storage.writeLanguageConfig(languagesConfig);
    }
    if (!alreadyInitialized || !(await pathExists(getStatePath(this.workspaceRoot))) || options.overwrite) {
      await this.storage.writeState(state);
    }

    return {
      workspaceRoot: this.workspaceRoot,
      leetxDir,
      configPath: getConfigPath(this.workspaceRoot),
      languagesPath: getLanguagesPath(this.workspaceRoot),
      statePath: getStatePath(this.workspaceRoot),
      problemsDir,
      config,
      reinitialized: alreadyInitialized,
    };
  }

  async getConfig(): Promise<WorkspaceConfig> {
    return this.storage.readConfig();
  }

  async setConfigValue(key: string, rawValue: string): Promise<WorkspaceConfig> {
    const current = await this.storage.readConfig();
    const now = new Date().toISOString();

    const candidate: Record<string, unknown> = structuredClone(current);

    switch (key) {
      case 'workspaceName':
      case 'defaultProvider':
      case 'editor':
        candidate[key] = rawValue;
        break;
      case 'defaultLanguage': {
        const descriptor = resolveLanguageDescriptor(rawValue);
        if (!descriptor) {
          throw new UnsupportedLanguageError(rawValue);
        }
        candidate.defaultLanguage = descriptor.id;
        break;
      }
      case 'problemIdPadWidth':
      case 'testTimeoutMs': {
        const parsed = Number(rawValue);
        if (!Number.isInteger(parsed)) {
          throw new ConfigValidationError(`"${key}" must be an integer, received "${rawValue}".`);
        }
        candidate[key] = parsed;
        break;
      }
      case 'directories.problemsDir':
      case 'directories.approachesDir':
      case 'directories.submissionsDir':
      case 'directories.testsDir': {
        const subKey = key.split('.')[1];
        if (!subKey) {
          throw new ConfigValidationError(`Invalid directory key "${key}".`);
        }
        const dirCheck = SafeDirectorySegmentSchema.safeParse(rawValue);
        if (!dirCheck.success) {
          const msg = dirCheck.error.issues.map((i) => i.message).join('; ');
          throw new ConfigValidationError(`Invalid value for "${key}": ${msg}`, dirCheck.error);
        }
        if (
          subKey === 'problemsDir' &&
          dirCheck.data !== current.directories.problemsDir
        ) {
          const existingProblems = await this.storage.listProblems(
            getProblemsRootDir(this.workspaceRoot, current),
          );
          if (existingProblems.length > 0) {
            throw new ConflictError(
              `Cannot change "directories.problemsDir" while ${existingProblems.length} problem(s) exist in "${current.directories.problemsDir}". Move or back up existing problems first.`,
            );
          }
        }
        candidate.directories = {
          ...(current.directories as Record<string, unknown>),
          [subKey]: dirCheck.data,
        };
        break;
      }
      default:
        throw new ConfigValidationError(
          `Unknown or read-only configuration key "${key}". Supported keys: workspaceName, defaultLanguage, defaultProvider, editor, problemIdPadWidth, testTimeoutMs, directories.problemsDir, directories.approachesDir, directories.submissionsDir, directories.testsDir.`,
        );
    }

    candidate.updatedAt = now;

    const validated = WorkspaceConfigSchema.safeParse(candidate);
    if (!validated.success) {
      const issues = validated.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new ConfigValidationError(`Invalid value for "${key}": ${issues}`, validated.error);
    }

    await this.storage.writeConfig(validated.data);
    if (key === 'directories.problemsDir') {
      await ensureDir(getProblemsRootDir(this.workspaceRoot, validated.data));
    }
    return validated.data;
  }

  async runDoctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const checkedAt = new Date().toISOString();

    // 1. Node.js version check
    const nodeVersion = process.version;
    const nodeMajor = Number(nodeVersion.replace(/^v/, '').split('.')[0] ?? 0);
    checks.push({
      category: 'runtime',
      name: 'Node.js',
      status: nodeMajor >= 22 ? 'ok' : 'error',
      message: nodeMajor >= 22 ? `${nodeVersion} (>= 22 required)` : `${nodeVersion} (< 22 unsupported)`,
    });

    // 2. Git check
    const gitPath = await resolveExecutable('git');
    if (!gitPath) {
      checks.push({
        category: 'git',
        name: 'Git CLI',
        status: 'warn',
        message: 'git not found on PATH',
      });
    } else {
      const gitVer = await runProcess(gitPath, ['--version'], { timeoutMs: 3000 });
      const insideRepo = await runProcess(gitPath, ['rev-parse', '--is-inside-work-tree'], {
        cwd: this.workspaceRoot,
        timeoutMs: 3000,
      });
      const isGitRepo = insideRepo.exitCode === 0 && insideRepo.stdout.trim() === 'true';
      checks.push({
        category: 'git',
        name: 'Git CLI',
        status: 'ok',
        message: `${gitVer.stdout.trim() || 'git available'} (${isGitRepo ? 'workspace is a git repo' : 'workspace is not a git repo'})`,
        details: gitPath,
      });
    }

    // 3. Workspace checks
    const initialized = await this.storage.isInitialized();
    if (!initialized) {
      checks.push({
        category: 'workspace',
        name: 'Workspace',
        status: 'warn',
        message: `Not initialized at ${this.workspaceRoot} (run "leetx init")`,
      });
    } else {
      try {
        const config = await this.storage.readConfig();
        await this.storage.readLanguageConfig();
        const state = await this.storage.readState();
        const problemsDir = getProblemsRootDir(this.workspaceRoot, config);
        const problemsDirExists = await pathExists(problemsDir);

        checks.push({
          category: 'workspace',
          name: 'Workspace',
          status: problemsDirExists ? 'ok' : 'warn',
          message: problemsDirExists
            ? `Initialized (schema v${config.schemaVersion}, problems dir: ${config.directories.problemsDir})`
            : `Config valid, but problems directory missing: ${problemsDir}`,
        });

        await this.storage.writeState({
          ...state,
          lastDoctorRunAt: checkedAt,
          updatedAt: checkedAt,
        });
      } catch (error) {
        checks.push({
          category: 'workspace',
          name: 'Workspace',
          status: 'error',
          message: error instanceof Error ? error.message : 'Workspace metadata validation failed',
        });
      }
    }

    // 4. Language toolchain probes
    checks.push(...(await this.probeToolchains()));

    return {
      workspaceRoot: this.workspaceRoot,
      checkedAt,
      checks,
      hasErrors: checks.some((c) => c.status === 'error'),
      hasWarnings: checks.some((c) => c.status === 'warn'),
    };
  }

  private async probeToolchains(): Promise<DoctorCheck[]> {
    const results: DoctorCheck[] = [];

    // Java (requires both java runtime and javac compiler)
    const javaPath = await resolveExecutable('java');
    const javacPath = await resolveExecutable('javac');
    if (javaPath && javacPath) {
      const ver = await runProcess(javacPath, ['-version'], { timeoutMs: 3000 });
      results.push({
        category: 'toolchain',
        name: 'Java',
        status: 'ok',
        message: (ver.stdout || ver.stderr).trim() || 'java + javac available',
        details: `${javacPath}, ${javaPath}`,
      });
    } else if (javaPath) {
      const ver = await runProcess(javaPath, ['-version'], { timeoutMs: 3000 });
      const firstLine = (ver.stderr || ver.stdout).split(/\r?\n/)[0]?.trim() ?? 'JRE present';
      results.push({
        category: 'toolchain',
        name: 'Java',
        status: 'warn',
        message: `Runtime found (${firstLine}), but javac compiler not found on PATH`,
        details: javaPath,
      });
    } else {
      results.push({
        category: 'toolchain',
        name: 'Java',
        status: 'warn',
        message: 'java and javac not found on PATH',
      });
    }

    // Python 3
    results.push(await this.probeSimpleBinary('Python 3', ['python3', 'python'], ['--version']));
    // C++
    results.push(await this.probeSimpleBinary('C++', ['g++', 'clang++'], ['--version']));
    // C
    results.push(await this.probeSimpleBinary('C', ['gcc', 'clang'], ['--version']));
    // JavaScript (Node)
    results.push(await this.probeSimpleBinary('JavaScript (Node)', ['node'], ['--version']));
    // TypeScript
    results.push(await this.probeSimpleBinary('TypeScript', ['tsc'], ['--version']));
    // Go
    results.push(await this.probeSimpleBinary('Go', ['go'], ['version']));

    // C# (.NET SDK check)
    const dotnetPath = await resolveExecutable('dotnet');
    if (!dotnetPath) {
      results.push({
        category: 'toolchain',
        name: 'C# (.NET)',
        status: 'warn',
        message: 'dotnet not found on PATH',
      });
    } else {
      const sdks = await runProcess(dotnetPath, ['--list-sdks'], { timeoutMs: 3000 });
      const sdkLines = sdks.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      results.push({
        category: 'toolchain',
        name: 'C# (.NET)',
        status: sdkLines.length > 0 ? 'ok' : 'warn',
        message:
          sdkLines.length > 0
            ? `SDKs: ${sdkLines.join(', ')}`
            : 'dotnet host found, but no .NET SDKs installed',
        details: dotnetPath,
      });
    }

    return results;
  }

  private async probeSimpleBinary(
    label: string,
    candidates: readonly string[],
    versionArgs: readonly string[],
  ): Promise<DoctorCheck> {
    for (const candidate of candidates) {
      const binPath = await resolveExecutable(candidate);
      if (binPath) {
        const res = await runProcess(binPath, versionArgs, { timeoutMs: 3000 });
        const firstLine = (res.stdout || res.stderr).split(/\r?\n/)[0]?.trim() || 'available';
        return {
          category: 'toolchain',
          name: label,
          status: 'ok',
          message: firstLine,
          details: binPath,
        };
      }
    }

    return {
      category: 'toolchain',
      name: label,
      status: 'warn',
      message: `${candidates.join(' / ')} not found on PATH`,
    };
  }
}
