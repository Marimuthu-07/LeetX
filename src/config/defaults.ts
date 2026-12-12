export const LEETX_DIR_NAME = '.leetx';
export const CONFIG_FILE_NAME = 'config.json';
export const LANGUAGES_FILE_NAME = 'languages.json';
export const STATE_FILE_NAME = 'state.json';

export const PROBLEM_FILE_NAME = 'problem.json';
export const APPROACH_FILE_NAME = 'approach.json';
export const README_FILE_NAME = 'README.md';
export const REMOTE_DESCRIPTION_FILE_NAME = 'DESCRIPTION.md';
export const NOTES_FILE_NAME = 'notes.md';
export const EXAMPLES_TEST_FILE_NAME = 'examples.json';
export const CUSTOM_TEST_FILE_NAME = 'custom.json';
export const REMOTE_EXAMPLES_BASELINE_FILE_NAME = '.remote-examples.json';
export const TEST_RESULTS_FILE_NAME = 'results.json';
export const SUBMISSION_MANIFEST_FILE_NAME = 'manifest.json';

export const CURRENT_SCHEMA_VERSION = 1 as const;

export const DEFAULT_DIRECTORY_CONFIG = {
  problemsDir: 'problems',
  approachesDir: 'approaches',
  submissionsDir: 'submissions',
  testsDir: 'tests',
} as const;

export const DEFAULT_ENABLED_LANGUAGES = ['java', 'python3', 'cpp'] as const;

export const DEFAULT_TEST_TIMEOUT_MS = 5000;
export const DEFAULT_PROBLEM_ID_PAD_WIDTH = 4;
