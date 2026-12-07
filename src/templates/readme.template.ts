import type { ProblemMetadata } from '../config/schema.js';

export function renderProblemReadme(problem: ProblemMetadata, description?: string): string {
  const lines: string[] = [
    `# ${problem.frontendId}. ${problem.title}`,
    '',
    `- **Difficulty:** ${problem.difficulty}`,
    `- **Slug:** \`${problem.slug}\``,
    `- **Status:** ${problem.status}`,
  ];

  if (problem.tags.length > 0) {
    lines.push(`- **Tags:** ${problem.tags.join(', ')}`);
  }

  if (problem.source.url) {
    lines.push(`- **Source:** ${problem.source.url}`);
  }

  lines.push('', '## Description', '');
  lines.push(description?.trim() || '_Add problem statement or fetch from a provider._');

  if (problem.constraints.length > 0) {
    lines.push('', '## Constraints', '');
    for (const constraint of problem.constraints) {
      lines.push(`- ${constraint}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}
