import { lstat, readFile, rmdir, unlink } from 'node:fs/promises';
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
import {
  createDefaultLanguageRegistry,
  type LanguageRegistry,
  type LanguageStatusEntry,
} from '../languages/registry.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import {
  atomicWriteText,
  ensureDir,
  pathExists,
  pathExistsStrict,
  removeIgnoringEnoent,
} from '../storage/atomic-fs.js';
import {
  getConfigPath,
  getLanguagesPath,
  getLeetxDir,
  getProblemsRootDir,
  getStatePath,
} from '../utils/paths.js';
import { resolveExecutable, runProcess } from '../utils/process.js';
import {
  ConfigValidationError,
  ConflictError,
  runRollback,
  UnsupportedLanguageError,
  type RollbackStep,
} from './errors.js';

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
  readonly languages: readonly LanguageStatusEntry[];
  readonly hasErrors: boolean;
  readonly hasWarnings: boolean;
}

export class WorkspaceManager {
  private readonly workspaceRoot: string;
  private readonly storage: StorageBackend;
  private readonly languageRegistry: LanguageRegistry;
  private readonly ensureDirFn: (dirPath: string) => Promise<void>;
  private readonly removeFileFn: (filePath: string) => Promise<void>;
  private readonly removeEmptyDirFn: (dirPath: string) => Promise<void>;
  private readonly writeTextFileFn: (filePath: string, content: string) => Promise<void>;
  private readonly lstatFn: (targetPath: string) => Promise<unknown>;

  constructor(
    workspaceRoot: string,
    storage: StorageBackend,
    languageRegistry: LanguageRegistry = createDefaultLanguageRegistry(),
    options?: {
      readonly ensureDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly removeFile?: ((filePath: string) => Promise<void>) | undefined;
      readonly removeEmptyDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly writeTextFile?: ((filePath: string, content: string) => Promise<void>) | undefined;
      readonly lstat?: ((targetPath: string) => Promise<unknown>) | undefined;
    },
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.storage = storage;
    this.languageRegistry = languageRegistry;
    this.ensureDirFn = options?.ensureDir ?? ensureDir;
    this.removeFileFn = options?.removeFile ?? ((filePath) => unlink(filePath));
    this.removeEmptyDirFn = options?.removeEmptyDir ?? ((dirPath) => rmdir(dirPath));
    this.writeTextFileFn = options?.writeTextFile ?? atomicWriteText;
    this.lstatFn = options?.lstat ?? ((targetPath) => lstat(targetPath));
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
    const configPath = getConfigPath(this.workspaceRoot);
    const languagesPath = getLanguagesPath(this.workspaceRoot);
    const statePath = getStatePath(this.workspaceRoot);

    const leetxDirExisted = await pathExistsStrict(leetxDir, this.lstatFn);
    const problemsDirExisted = await pathExistsStrict(problemsDir, this.lstatFn);
    const configExisted = await pathExistsStrict(configPath, this.lstatFn);
    const languagesExisted = await pathExistsStrict(languagesPath, this.lstatFn);
    const stateExisted = await pathExistsStrict(statePath, this.lstatFn);

    const prevConfigRaw = configExisted ? await readFile(configPath, 'utf8') : null;
    const prevLanguagesRaw = languagesExisted ? await readFile(languagesPath, 'utf8') : null;
    const prevStateRaw = stateExisted ? await readFile(statePath, 'utf8') : null;

    const willWriteLanguages = !alreadyInitialized || !languagesExisted || Boolean(options.overwrite);
    const willWriteState = !alreadyInitialized || !stateExisted || Boolean(options.overwrite);

    let createdLeetxDir = false;
    let createdProblemsDir = false;
    let wroteConfig = false;
    let wroteLanguages = false;
    let wroteState = false;

    try {
      if (!leetxDirExisted) {
        createdLeetxDir = true;
      }
      await this.ensureDirFn(leetxDir);

      if (!problemsDirExisted) {
        createdProblemsDir = true;
      }
      await this.ensureDirFn(problemsDir);

      wroteConfig = true;
      await this.storage.writeConfig(config);

      if (willWriteLanguages) {
        wroteLanguages = true;
        await this.storage.writeLanguageConfig(languagesConfig);
      }

      if (willWriteState) {
        wroteState = true;
        await this.storage.writeState(state);
      }
    } catch (error) {
      const steps: RollbackStep[] = [];
      if (wroteState) {
        steps.push(
          prevStateRaw !== null
            ? {
                step: 'restore workspace state',
                resource: statePath,
                run: () => this.writeTextFileFn(statePath, prevStateRaw),
              }
            : {
                step: 'remove created workspace state',
                resource: statePath,
                run: () => removeIgnoringEnoent(this.removeFileFn, statePath),
              },
        );
      }
      if (wroteLanguages) {
        steps.push(
          prevLanguagesRaw !== null
            ? {
                step: 'restore languages config',
                resource: languagesPath,
                run: () => this.writeTextFileFn(languagesPath, prevLanguagesRaw),
              }
            : {
                step: 'remove created languages config',
                resource: languagesPath,
                run: () => removeIgnoringEnoent(this.removeFileFn, languagesPath),
              },
        );
      }
      if (wroteConfig) {
        steps.push(
          prevConfigRaw !== null
            ? {
                step: 'restore workspace config',
                resource: configPath,
                run: () => this.writeTextFileFn(configPath, prevConfigRaw),
              }
            : {
                step: 'remove created workspace config',
                resource: configPath,
                run: () => removeIgnoringEnoent(this.removeFileFn, configPath),
              },
        );
      }
      if (createdProblemsDir) {
        steps.push({
          step: 'remove created problems directory',
          resource: problemsDir,
          run: () => removeIgnoringEnoent(this.removeEmptyDirFn, problemsDir),
        });
      }
      if (createdLeetxDir) {
        steps.push({
          step: 'remove created .leetx directory',
          resource: leetxDir,
          run: () => removeIgnoringEnoent(this.removeEmptyDirFn, leetxDir),
        });
      }
      if (steps.length > 0) {
        await runRollback('Workspace initialization', error, steps);
      }
      throw error;
    }

    return {
      workspaceRoot: this.workspaceRoot,
      leetxDir,
      configPath,
      languagesPath,
      statePath,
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

    const targetProblemsDir =
      key === 'directories.problemsDir'
        ? getProblemsRootDir(this.workspaceRoot, validated.data)
        : undefined;
    const targetProblemsDirExisted =
      targetProblemsDir !== undefined
        ? await pathExistsStrict(targetProblemsDir, this.lstatFn)
        : true;

    // Production JsonStorageBackend.writeConfig uses atomicWriteJson (sibling .tmp file + rename),
    // so a failed writeConfig leaves config.json intact. Including writeConfig inside the transaction
    // and marking wroteConfig beforehand also protects against non-atomic StorageBackend implementations.
    let wroteConfig = false;
    let wroteState = false;
    let originalState: WorkspaceState | undefined;
    let createdProblemsDir = false;

    try {
      wroteConfig = true;
      await this.storage.writeConfig(validated.data);

      if (key === 'defaultLanguage') {
        originalState = await this.storage.readState();
        wroteState = true;
        await this.storage.writeState({
          ...originalState,
          activeLanguage: validated.data.defaultLanguage,
          updatedAt: now,
        });
      }

      if (targetProblemsDir !== undefined) {
        if (!targetProblemsDirExisted) {
          createdProblemsDir = true;
        }
        await this.ensureDirFn(targetProblemsDir);
      }
    } catch (error) {
      const steps: RollbackStep[] = [];
      if (createdProblemsDir && targetProblemsDir !== undefined) {
        steps.push({
          step: 'remove partially created problems directory',
          resource: targetProblemsDir,
          run: () => removeIgnoringEnoent(this.removeEmptyDirFn, targetProblemsDir),
        });
      }
      if (wroteState && originalState !== undefined) {
        const prevState = originalState;
        steps.push({
          step: 'restore workspace state',
          resource: getStatePath(this.workspaceRoot),
          run: () => this.storage.writeState(prevState),
        });
      }
      if (wroteConfig) {
        steps.push({
          step: 'restore workspace config',
          resource: getConfigPath(this.workspaceRoot),
          run: () => this.storage.writeConfig(current),
        });
      }
      if (steps.length > 0) {
        await runRollback('Configuration update', error, steps);
      }
      throw error;
    }
    return validated.data;
  }

  async runDoctor(options?: { readonly recordState?: boolean | undefined }): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const checkedAt = new Date().toISOString();
    const recordState = options?.recordState !== false;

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

        if (recordState) {
          await this.storage.writeState({
            ...state,
            lastDoctorRunAt: checkedAt,
            updatedAt: checkedAt,
          });
        }
      } catch (error) {
        checks.push({
          category: 'workspace',
          name: 'Workspace',
          status: 'error',
          message: error instanceof Error ? error.message : 'Workspace metadata validation failed',
        });
      }
    }

    // 4. Language toolchain probes via unified LanguageRegistry
    const languages = await this.languageRegistry.detectAll();
    for (const entry of languages) {
      checks.push(this.formatLanguageDoctorCheck(entry));
    }

    return {
      workspaceRoot: this.workspaceRoot,
      checkedAt,
      checks,
      languages,
      hasErrors: checks.some((c) => c.status === 'error'),
      hasWarnings: checks.some((c) => c.status === 'warn'),
    };
  }

  private formatLanguageDoctorCheck(entry: LanguageStatusEntry): DoctorCheck {
    const execState = entry.executionVerified
      ? entry.toolchain.detected
        ? 'execution verified'
        : 'runner implemented (toolchain missing)'
      : 'local execution: not implemented yet';

    if (entry.toolchain.detected) {
      const versions = entry.toolchain.tools
        .filter((t) => t.ok && t.version)
        .map((t) => t.version)
        .join(', ');
      const paths = entry.toolchain.tools
        .filter((t) => t.ok && t.path)
        .map((t) => t.path)
        .join(', ');

      return {
        category: 'toolchain',
        name: entry.descriptor.displayName,
        status: 'ok',
        message: versions
          ? `toolchain OK (${versions}), ${execState}`
          : `toolchain OK, ${execState}`,
        details: paths || undefined,
      };
    }

    const missingText = entry.toolchain.missing.join(', ') || entry.descriptor.id;
    const noteText = entry.toolchain.notes ? ` — ${entry.toolchain.notes}` : '';
    const seenPaths = entry.toolchain.tools
      .filter((t) => t.path)
      .map((t) => t.path)
      .join(', ');

    return {
      category: 'toolchain',
      name: entry.descriptor.displayName,
      status: 'warn',
      message: `toolchain not detected (missing: ${missingText}${noteText}), ${execState}`,
      details: seenPaths || undefined,
    };
  }
}
