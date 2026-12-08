import {
  resolveExecutable,
  runProcess,
  type ProcessRunOptions,
  type ProcessRunResult,
} from '../utils/process.js';
import { JavaLanguageAdapter } from './adapters/java.js';
import {
  resolveLanguageDescriptor,
  SUPPORTED_LANGUAGES,
  type LanguageDescriptor,
} from './catalog.js';
import type {
  LanguageAdapter,
  LanguageId,
  ToolchainStatus,
  ToolchainToolCheck,
} from './language.interface.js';

export interface ToolchainProbeDeps {
  readonly resolveExecutable: (command: string) => Promise<string | null>;
  readonly runProcess: (
    command: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ) => Promise<ProcessRunResult>;
  readonly timeoutMs?: number | undefined;
}

export interface LanguageToolchainSummary {
  readonly detected: boolean;
  readonly tools: readonly ToolchainToolCheck[];
  readonly missing: readonly string[];
  readonly notes?: string | undefined;
}

export interface LanguageStatusEntry {
  readonly descriptor: LanguageDescriptor;
  readonly catalogued: boolean;
  readonly toolchain: LanguageToolchainSummary;
  readonly executionVerified: boolean;
  readonly status: ToolchainStatus;
}

const DEFAULT_PROBE_TIMEOUT_MS = 3000;

const DEFAULT_PROBE_DEPS: ToolchainProbeDeps = {
  resolveExecutable,
  runProcess,
  timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
};

function firstOutputLine(res: ProcessRunResult): string | undefined {
  const combined = [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n');
  const first = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return first || undefined;
}

function parsePythonMajorVersion(versionText: string | undefined): number | null {
  if (!versionText) {
    return null;
  }
  const match = /Python\s+(\d+)\./i.exec(versionText);
  if (!match?.[1]) {
    return null;
  }
  const major = Number(match[1]);
  return Number.isInteger(major) ? major : null;
}

export class LanguageRegistry {
  private readonly descriptors = new Map<string, LanguageDescriptor>();
  private readonly adapters = new Map<string, LanguageAdapter>();
  private readonly probeDeps: ToolchainProbeDeps;

  constructor(probeDeps: ToolchainProbeDeps = DEFAULT_PROBE_DEPS) {
    this.probeDeps = probeDeps;
    for (const descriptor of SUPPORTED_LANGUAGES) {
      this.descriptors.set(descriptor.id, descriptor);
    }
  }

  listDescriptors(): readonly LanguageDescriptor[] {
    return [...this.descriptors.values()];
  }

  resolveDescriptor(rawLanguage: string): LanguageDescriptor | undefined {
    const fromCatalog = resolveLanguageDescriptor(rawLanguage);
    if (fromCatalog) {
      return this.descriptors.get(fromCatalog.id) ?? fromCatalog;
    }
    return this.descriptors.get(rawLanguage.trim().toLowerCase());
  }

  registerAdapter(adapter: LanguageAdapter): void {
    const normalizedId = adapter.id.toLowerCase();
    if (!this.descriptors.has(normalizedId)) {
      this.descriptors.set(normalizedId, {
        id: normalizedId,
        displayName: adapter.displayName,
        fileExtension: adapter.fileExtension,
        defaultEntryFile: adapter.defaultEntryFile,
        leetcodeSlug: adapter.leetcodeSlug ?? normalizedId,
        aliases: [normalizedId],
      });
    }
    this.adapters.set(normalizedId, adapter);
  }

  getAdapter(languageId: LanguageId): LanguageAdapter | undefined {
    const resolved = this.resolveDescriptor(languageId);
    const key = resolved?.id ?? languageId.trim().toLowerCase();
    return this.adapters.get(key);
  }

  isExecutionVerified(languageId: LanguageId): boolean {
    const adapter = this.getAdapter(languageId);
    return Boolean(
      adapter &&
        adapter.capabilities.localExecution &&
        typeof adapter.execute === 'function',
    );
  }

  async detectLanguage(languageId: LanguageId): Promise<LanguageStatusEntry | undefined> {
    const descriptor = this.resolveDescriptor(languageId);
    if (!descriptor) {
      return undefined;
    }
    return this.probeEntry(descriptor);
  }

  async detectAll(): Promise<readonly LanguageStatusEntry[]> {
    const entries = this.listDescriptors();
    return Promise.all(entries.map((descriptor) => this.probeEntry(descriptor)));
  }

  private async probeEntry(descriptor: LanguageDescriptor): Promise<LanguageStatusEntry> {
    const adapter = this.adapters.get(descriptor.id);
    const executionVerified = this.isExecutionVerified(descriptor.id);

    try {
      const status = adapter
        ? await adapter.detectRuntime()
        : await this.probeCatalogLanguage(descriptor);

      const tools: readonly ToolchainToolCheck[] = status.tools ?? [
        {
          name: descriptor.id,
          ok: status.available,
          path: status.compilerPath ?? status.runtimePath,
          version: status.version,
        },
      ];

      return {
        descriptor,
        catalogued: true,
        toolchain: {
          detected: status.available,
          tools,
          missing: [...status.missingTools],
          notes: status.notes,
        },
        executionVerified,
        status,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const fallbackStatus: ToolchainStatus = {
        languageId: descriptor.id,
        available: false,
        missingTools: [descriptor.id],
        tools: [{ name: descriptor.id, ok: false }],
        notes: `Probe failed: ${reason}`,
      };
      return {
        descriptor,
        catalogued: true,
        toolchain: {
          detected: false,
          tools: fallbackStatus.tools ?? [],
          missing: [...fallbackStatus.missingTools],
          notes: fallbackStatus.notes,
        },
        executionVerified,
        status: fallbackStatus,
      };
    }
  }

  private async probeCatalogLanguage(descriptor: LanguageDescriptor): Promise<ToolchainStatus> {
    switch (descriptor.id) {
      case 'java':
        return this.probeJava();
      case 'python3':
        return this.probePython3();
      case 'cpp':
        return this.probeFirstCandidate('cpp', ['g++', 'clang++'], ['--version']);
      case 'c':
        return this.probeFirstCandidate('c', ['gcc', 'clang'], ['--version']);
      case 'javascript':
        return this.probeFirstCandidate('javascript', ['node'], ['--version']);
      case 'typescript':
        return this.probeTypeScript();
      case 'csharp':
        return this.probeCSharp();
      case 'go':
        return this.probeFirstCandidate('go', ['go'], ['version']);
      default:
        return this.probeFirstCandidate(descriptor.id, [descriptor.id], ['--version']);
    }
  }

  private async probeTool(
    toolName: string,
    args: readonly string[],
  ): Promise<{
    readonly found: boolean;
    readonly ok: boolean;
    readonly path?: string | undefined;
    readonly version?: string | undefined;
    readonly timedOut: boolean;
  }> {
    const binPath = await this.probeDeps.resolveExecutable(toolName);
    if (!binPath) {
      return { found: false, ok: false, timedOut: false };
    }

    const res = await this.probeDeps.runProcess(binPath, args, {
      timeoutMs: this.probeDeps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    });
    const version = firstOutputLine(res);
    const ok = res.found && !res.timedOut && res.exitCode === 0;
    return {
      found: true,
      ok,
      path: binPath,
      version,
      timedOut: res.timedOut,
    };
  }

  private async probeJava(): Promise<ToolchainStatus> {
    const [javaProbe, javacProbe] = await Promise.all([
      this.probeTool('java', ['-version']),
      this.probeTool('javac', ['-version']),
    ]);

    const tools: ToolchainToolCheck[] = [
      {
        name: 'java',
        ok: javaProbe.ok,
        path: javaProbe.path,
        version: javaProbe.version,
      },
      {
        name: 'javac',
        ok: javacProbe.ok,
        path: javacProbe.path,
        version: javacProbe.version,
      },
    ];

    const missingTools: string[] = [];
    if (!javaProbe.ok) {
      missingTools.push('java');
    }
    if (!javacProbe.ok) {
      missingTools.push('javac');
    }

    const available = javaProbe.ok && javacProbe.ok;
    let notes: string | undefined;
    if (javaProbe.timedOut || javacProbe.timedOut) {
      notes = 'Java toolchain probe timed out';
    } else if (javaProbe.ok && !javacProbe.ok) {
      notes = `JRE found (${javaProbe.version ?? 'java'}), but javac compiler is missing`;
    } else if (!javaProbe.ok && javacProbe.ok) {
      notes = 'javac compiler found, but java runtime is missing';
    }

    return {
      languageId: 'java',
      available,
      runtimePath: javaProbe.path,
      compilerPath: javacProbe.path,
      version: javacProbe.version ?? javaProbe.version,
      missingTools,
      tools,
      notes,
    };
  }

  private async probePython3(): Promise<ToolchainStatus> {
    const tools: ToolchainToolCheck[] = [];
    let foundPython2: { path: string; version: string } | undefined;

    for (const candidate of ['python3', 'python'] as const) {
      const probe = await this.probeTool(candidate, ['--version']);
      if (!probe.found) {
        continue;
      }

      const major = parsePythonMajorVersion(probe.version);
      const isPython3 = probe.ok && major === 3;
      tools.push({
        name: candidate,
        ok: isPython3,
        path: probe.path,
        version: probe.version,
      });

      if (isPython3) {
        return {
          languageId: 'python3',
          available: true,
          runtimePath: probe.path,
          version: probe.version,
          missingTools: [],
          tools,
        };
      }

      if (major !== null && major < 3 && probe.path && probe.version) {
        foundPython2 = { path: probe.path, version: probe.version };
      }
    }

    if (tools.length === 0) {
      tools.push({ name: 'python3', ok: false });
    }

    const notes = foundPython2
      ? `Found ${foundPython2.version} at ${foundPython2.path}, but Python 3 is required`
      : undefined;

    return {
      languageId: 'python3',
      available: false,
      missingTools: ['python3'],
      tools,
      notes,
    };
  }

  private async probeTypeScript(): Promise<ToolchainStatus> {
    const probe = await this.probeTool('tsc', ['--version']);
    if (probe.ok) {
      return {
        languageId: 'typescript',
        available: true,
        compilerPath: probe.path,
        version: probe.version,
        missingTools: [],
        tools: [{ name: 'tsc', ok: true, path: probe.path, version: probe.version }],
      };
    }

    return {
      languageId: 'typescript',
      available: false,
      compilerPath: probe.path,
      version: probe.version,
      missingTools: ['tsc'],
      tools: [{ name: 'tsc', ok: false, path: probe.path, version: probe.version }],
      notes: probe.timedOut
        ? 'tsc probe timed out'
        : 'tsc not found on PATH (Node.js alone is not enough for TypeScript)',
    };
  }

  private async probeCSharp(): Promise<ToolchainStatus> {
    const dotnetPath = await this.probeDeps.resolveExecutable('dotnet');
    if (!dotnetPath) {
      return {
        languageId: 'csharp',
        available: false,
        missingTools: ['dotnet-sdk'],
        tools: [{ name: 'dotnet', ok: false }],
      };
    }

    const sdksRes = await this.probeDeps.runProcess(dotnetPath, ['--list-sdks'], {
      timeoutMs: this.probeDeps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    });

    if (sdksRes.timedOut) {
      return {
        languageId: 'csharp',
        available: false,
        runtimePath: dotnetPath,
        missingTools: ['dotnet-sdk'],
        tools: [{ name: 'dotnet', ok: false, path: dotnetPath }],
        notes: 'dotnet --list-sdks timed out',
      };
    }

    const sdkLines = sdksRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (sdksRes.exitCode === 0 && sdkLines.length > 0) {
      const version = sdkLines.join(', ');
      return {
        languageId: 'csharp',
        available: true,
        runtimePath: dotnetPath,
        compilerPath: dotnetPath,
        version,
        missingTools: [],
        tools: [{ name: 'dotnet', ok: true, path: dotnetPath, version }],
      };
    }

    return {
      languageId: 'csharp',
      available: false,
      runtimePath: dotnetPath,
      missingTools: ['dotnet-sdk'],
      tools: [{ name: 'dotnet', ok: false, path: dotnetPath, version: 'host only (no SDKs)' }],
      notes: 'dotnet host found, but no .NET SDKs installed',
    };
  }

  private async probeFirstCandidate(
    languageId: LanguageId,
    candidates: readonly string[],
    versionArgs: readonly string[],
  ): Promise<ToolchainStatus> {
    const tools: ToolchainToolCheck[] = [];

    for (const candidate of candidates) {
      const probe = await this.probeTool(candidate, versionArgs);
      if (!probe.found) {
        continue;
      }

      tools.push({
        name: candidate,
        ok: probe.ok,
        path: probe.path,
        version: probe.version,
      });

      if (probe.ok) {
        return {
          languageId,
          available: true,
          runtimePath: probe.path,
          compilerPath: probe.path,
          version: probe.version,
          missingTools: [],
          tools,
        };
      }
    }

    if (tools.length === 0) {
      tools.push({ name: candidates.join(' / '), ok: false });
    }

    return {
      languageId,
      available: false,
      missingTools: [candidates.join(' or ')],
      tools,
      notes: tools.some((t) => t.path !== undefined)
        ? `Probe failed or timed out for ${candidates.join(' / ')}`
        : undefined,
    };
  }
}

export function createDefaultLanguageRegistry(probeDeps?: ToolchainProbeDeps): LanguageRegistry {
  const registry = new LanguageRegistry(probeDeps);
  registry.registerAdapter(new JavaLanguageAdapter(probeDeps));
  return registry;
}
