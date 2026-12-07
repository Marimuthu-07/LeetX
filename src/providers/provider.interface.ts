import type { ProblemSignature } from '../languages/language.interface.js';
import type { TestCaseInput } from '../testing/runner.interface.js';

export interface ProviderCapabilities {
  readonly remoteSearch: boolean;
  readonly dailyChallenge: boolean;
  readonly authentication: boolean;
  readonly submission: boolean;
}

export interface ProblemSearchQuery {
  readonly query?: string | undefined;
  readonly difficulty?: 'easy' | 'medium' | 'hard' | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly limit?: number | undefined;
}

export interface ProblemSummary {
  readonly id: number;
  readonly frontendId: string;
  readonly slug: string;
  readonly title: string;
  readonly difficulty: 'easy' | 'medium' | 'hard';
  readonly tags: readonly string[];
  readonly isPaidOnly: boolean;
}

export interface ProblemDetail extends ProblemSummary {
  readonly descriptionMarkdown: string;
  readonly constraints: readonly string[];
  readonly examples: readonly TestCaseInput[];
  readonly signature?: ProblemSignature | undefined;
  readonly starterSnippets: Readonly<Record<string, string>>;
  readonly url?: string | undefined;
}

export interface ProblemProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  searchProblems(query: ProblemSearchQuery): Promise<readonly ProblemSummary[]>;
  getProblem(identifier: number | string): Promise<ProblemDetail>;
  getDailyChallenge?(): Promise<ProblemDetail>;
}

export interface AuthProvider {
  isAuthenticated(): Promise<boolean>;
  loginInteractive(): Promise<void>;
  logout(): Promise<void>;
}

export interface SubmissionRequest {
  readonly problemId: number;
  readonly slug: string;
  readonly leetcodeLanguage: string;
  readonly code: string;
}

export interface SubmissionOutcome {
  readonly submissionId: string;
  readonly status:
    | 'accepted'
    | 'wrong_answer'
    | 'tle'
    | 'mle'
    | 'runtime_error'
    | 'compile_error'
    | 'unknown';
  readonly runtimeMs?: number | undefined;
  readonly memoryKb?: number | undefined;
  readonly detail?: string | undefined;
}

export interface SubmissionProvider {
  submitSolution(request: SubmissionRequest): Promise<SubmissionOutcome>;
}
