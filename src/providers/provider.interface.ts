import type { ProblemSignature } from '../languages/language.interface.js';
import type { TestCaseInput } from '../testing/runner.interface.js';

export interface ProviderCapabilities {
  readonly remoteSearch: boolean;
  readonly dailyChallenge: boolean;
  readonly authentication: boolean;
  readonly submission: boolean;
  readonly submissionStatus?: boolean | undefined;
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

export interface RemoteProblemReference {
  readonly externalId: string;
  readonly slug?: string | undefined;
}

export interface SubmissionRequest {
  readonly problem: RemoteProblemReference;
  readonly languageId: string;
  readonly code: string;
}

export type RemoteSubmissionStatus =
  | 'pending'
  | 'processing'
  | 'accepted'
  | 'wrong_answer'
  | 'time_limit_exceeded'
  | 'memory_limit_exceeded'
  | 'runtime_error'
  | 'compile_error'
  | 'internal_error'
  | 'unknown';

export interface SubmissionReceipt {
  readonly submissionId: string;
  readonly status: RemoteSubmissionStatus;
  readonly submittedAt?: string | undefined;
  readonly detail?: string | undefined;
  readonly rawStatus?: string | undefined;
}

export interface SubmissionStatusQuery {
  readonly submissionId: string;
  readonly problem?: RemoteProblemReference | undefined;
}

export interface SubmissionOutcome {
  readonly submissionId: string;
  readonly status: RemoteSubmissionStatus;
  readonly checkedAt?: string | undefined;
  readonly runtimeMs?: number | undefined;
  readonly memoryKb?: number | undefined;
  readonly passedTestcases?: number | undefined;
  readonly totalTestcases?: number | undefined;
  readonly detail?: string | undefined;
  readonly rawStatus?: string | undefined;
}

export interface SubmissionProvider {
  submitSolution(request: SubmissionRequest): Promise<SubmissionReceipt>;
  getSubmissionStatus?(query: SubmissionStatusQuery): Promise<SubmissionOutcome>;
}
