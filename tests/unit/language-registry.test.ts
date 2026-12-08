import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import {
  createDefaultLanguageRegistry,
  LanguageRegistry,
  type ToolchainProbeDeps,
} from '../../src/languages/registry.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import type { ProcessRunResult } from '../../src/utils/process.js';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-reg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function okResult(stdout: string, stderr = ''): ProcessRunResult {
  return {
    found: true,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    outputLimitExceeded: false,
    stdout,
    stderr,
    durationMs: 5,
  };
}

describe('LanguageRegistry', () => {
  it('marks executionVerified=true for java, python3 and cpp ONLY and false for all other catalogued languages', async () => {
    const registry = createDefaultLanguageRegistry();
    const descriptors = registry.listDescriptors();
    expect(descriptors).toHaveLength(8);

    const isVerified = (id: string) => id === 'java' || id === 'python3' || id === 'cpp';
    for (const descriptor of descriptors) {
      expect(registry.isExecutionVerified(descriptor.id)).toBe(isVerified(descriptor.id));
    }

    const detected = await registry.detectAll();
    expect(detected).toHaveLength(8);
    for (const entry of detected) {
      expect(entry.catalogued).toBe(true);
      expect(entry.executionVerified).toBe(isVerified(entry.descriptor.id));
    }
  });

  it('detects all 8 toolchains when all tools are present (including stderr versions)', async () => {
    const bins: Record<string, string> = {
      java: '/usr/bin/java',
      javac: '/usr/bin/javac',
      python3: '/usr/bin/python3',
      'g++': '/usr/bin/g++',
      gcc: '/usr/bin/gcc',
      node: '/usr/bin/node',
      tsc: '/usr/bin/tsc',
      dotnet: '/usr/bin/dotnet',
      go: '/usr/bin/go',
    };

    const deps: ToolchainProbeDeps = {
      resolveExecutable: async (cmd) => bins[cmd] ?? null,
      runProcess: async (bin, args) => {
        if (bin === '/usr/bin/java') return okResult('', 'openjdk version "25.0.5.1"');
        if (bin === '/usr/bin/javac') return okResult('', 'javac 25.0.5.1');
        if (bin === '/usr/bin/python3') return okResult('Python 3.14.10\n');
        if (bin === '/usr/bin/g++') return okResult('g++ (GCC) 16.2.1\n');
        if (bin === '/usr/bin/gcc') return okResult('gcc (GCC) 16.2.1\n');
        if (bin === '/usr/bin/node') return okResult('v26.14.0\n');
        if (bin === '/usr/bin/tsc') return okResult('Version 5.8.2\n');
        if (bin === '/usr/bin/dotnet' && args[0] === '--list-sdks') {
          return okResult('10.0.100 [/usr/share/dotnet/sdk]\n');
        }
        if (bin === '/usr/bin/go') return okResult('go version go1.24.0 linux/amd64\n');
        return okResult('');
      },
    };

    const registry = new LanguageRegistry(deps);
    const results = await registry.detectAll();

    for (const entry of results) {
      expect(entry.catalogued).toBe(true);
      expect(entry.toolchain.detected).toBe(true);
      expect(entry.toolchain.missing).toEqual([]);
      expect(entry.executionVerified).toBe(false);
    }

    const javaEntry = results.find((r) => r.descriptor.id === 'java');
    expect(javaEntry?.toolchain.tools).toHaveLength(2);
    expect(javaEntry?.toolchain.tools.every((t) => t.ok)).toBe(true);
  });

  it('reports JRE without javac as not detected and names javac as missing', async () => {
    const deps: ToolchainProbeDeps = {
      resolveExecutable: async (cmd) => (cmd === 'java' ? '/usr/bin/java' : null),
      runProcess: async () => okResult('', 'openjdk version "25.0.5.1"'),
    };

    const registry = new LanguageRegistry(deps);
    const java = await registry.detectLanguage('java');

    expect(java?.toolchain.detected).toBe(false);
    expect(java?.toolchain.missing).toEqual(['javac']);
    expect(java?.toolchain.tools.find((t) => t.name === 'java')?.ok).toBe(true);
    expect(java?.toolchain.tools.find((t) => t.name === 'javac')?.ok).toBe(false);
    expect(java?.toolchain.notes).toContain('javac');
  });

  it('reports dotnet host without SDK as not detected', async () => {
    const deps: ToolchainProbeDeps = {
      resolveExecutable: async (cmd) => (cmd === 'dotnet' ? '/usr/bin/dotnet' : null),
      runProcess: async () => okResult(''),
    };

    const registry = new LanguageRegistry(deps);
    const csharp = await registry.detectLanguage('csharp');

    expect(csharp?.toolchain.detected).toBe(false);
    expect(csharp?.toolchain.missing).toEqual(['dotnet-sdk']);
    expect(csharp?.toolchain.notes).toContain('no .NET SDKs');
  });

  it('rejects Python 2 and Python < 3.8 fallback, accepts Python >= 3.8 fallback, and handles stderr versions', async () => {
    const py2Deps: ToolchainProbeDeps = {
      resolveExecutable: async (cmd) => (cmd === 'python' ? '/usr/bin/python' : null),
      runProcess: async () => okResult('', 'Python 2.7.18\n'),
    };
    const py2Registry = new LanguageRegistry(py2Deps);
    const py2 = await py2Registry.detectLanguage('python3');
    expect(py2?.toolchain.detected).toBe(false);
    expect(py2?.toolchain.missing).toEqual(['python3']);
    expect(py2?.toolchain.notes).toContain('Python 2.7.18');

    const py37Deps: ToolchainProbeDeps = {
      resolveExecutable: async (cmd) => (cmd === 'python3' ? '/usr/bin/python3' : null),
      runProcess: async () => okResult('Python 3.7.9\n'),
    };
    const py37Registry = new LanguageRegistry(py37Deps);
    const py37 = await py37Registry.detectLanguage('python3');
    expect(py37?.toolchain.detected).toBe(false);
    expect(py37?.toolchain.missing).toEqual(['python3']);
    expect(py37?.toolchain.notes).toContain('Python 3.7.9');
    expect(py37?.toolchain.notes).toContain('3.8');

    const py3Deps: ToolchainProbeDeps = {
      resolveExecutable: async (cmd) => (cmd === 'python' ? '/usr/bin/python' : null),
      runProcess: async () => okResult('', 'Python 3.8.19\n'),
    };
    const py3Registry = new LanguageRegistry(py3Deps);
    const py3 = await py3Registry.detectLanguage('python3');
    expect(py3?.toolchain.detected).toBe(true);
    expect(py3?.toolchain.tools[0]?.name).toBe('python');
    expect(py3?.toolchain.tools[0]?.version).toBe('Python 3.8.19');
  });

  it('handles probe timeouts and throws in one probe without breaking other probes', async () => {
    const deps: ToolchainProbeDeps = {
      resolveExecutable: async (cmd) => {
        if (cmd === 'go') {
          throw new Error('Unexpected permission error');
        }
        if (cmd === 'tsc') return '/usr/bin/tsc';
        if (cmd === 'node') return '/usr/bin/node';
        return null;
      },
      runProcess: async (bin) => {
        if (bin === '/usr/bin/tsc') {
          return {
            found: true,
            exitCode: null,
            signal: 'SIGTERM',
            timedOut: true,
            stdoutTruncated: false,
            stderrTruncated: false,
            outputLimitExceeded: false,
            stdout: '',
            stderr: '',
            durationMs: 3000,
          };
        }
        return okResult('v26.14.0\n');
      },
    };

    const registry = new LanguageRegistry(deps);
    const all = await registry.detectAll();

    expect(all).toHaveLength(8);
    const goEntry = all.find((e) => e.descriptor.id === 'go');
    expect(goEntry?.toolchain.detected).toBe(false);
    expect(goEntry?.toolchain.notes).toContain('Unexpected permission error');

    const tsEntry = all.find((e) => e.descriptor.id === 'typescript');
    expect(tsEntry?.toolchain.detected).toBe(false);
    expect(tsEntry?.toolchain.notes).toContain('timed out');

    const jsEntry = all.find((e) => e.descriptor.id === 'javascript');
    expect(jsEntry?.toolchain.detected).toBe(true);
  });

  it('reports doctor checks with warnings (never errors) for missing tools and never claims supported', async () => {
    const root = await makeTempWorkspace();
    const storage = new JsonStorageBackend(root);
    const registry = new LanguageRegistry({
      resolveExecutable: async (cmd) => (cmd === 'node' ? '/usr/bin/node' : null),
      runProcess: async () => okResult('v26.14.0\n'),
    });
    const workspace = new WorkspaceManager(root, storage, registry);
    await workspace.initWorkspace();

    const report = await workspace.runDoctor();
    expect(report.hasErrors).toBe(false);
    expect(report.hasWarnings).toBe(true);
    expect(report.languages).toHaveLength(8);
    expect(report.languages.every((l) => l.executionVerified === false)).toBe(true);

    for (const check of report.checks) {
      if (check.category === 'toolchain') {
        expect(check.message.toLowerCase()).not.toContain('supported');
        expect(check.message).toContain('local execution: not implemented yet');
      }
    }
  });
});
