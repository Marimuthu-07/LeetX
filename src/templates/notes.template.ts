import type { ProblemMetadata } from '../config/schema.js';

export function renderProblemNotes(problem: ProblemMetadata): string {
  return [
    `# Notes: ${problem.frontendId}. ${problem.title}`,
    '',
    '## Key Observations',
    '',
    '- ',
    '',
    '## Approaches Considered',
    '',
    '- ',
    '',
    '## Edge Cases & Mistakes',
    '',
    '- ',
    '',
    '## Revision Log',
    '',
    `- Created: ${problem.createdAt}`,
    '',
  ].join('\n');
}
