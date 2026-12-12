import { describe, expect, it } from 'vitest';
import { RemoteConversionError } from '../../src/core/errors.js';
import { extractLeetCodeConstraints } from '../../src/providers/leetcode/leetcode-constraints-extractor.js';
import { extractLeetCodeExamples } from '../../src/providers/leetcode/leetcode-examples-extractor.js';

describe('LeetCode constraints extractor', () => {
  it('extracts valid constraints preserving mathematical notation and decoded entities', () => {
    const html = `
      <p>Given an array of integers <code>nums</code>.</p>
      <p><strong>Constraints:</strong></p>
      <ul>
        <li><code>2 &lt;= nums.length &lt;= 10<sup>4</sup></code></li>
        <li><code>-10<sup>9</sup> &lt;= nums[i] &lt;= 10<sup>9</sup></code></li>
        <li><code>2 &le; k &le; 10<sup>n + 1</sup></code></li>
        <li><strong>Only one valid answer exists.</strong></li>
      </ul>
    `;

    expect(extractLeetCodeConstraints(html)).toEqual([
      '2 <= nums.length <= 10^4',
      '-10^9 <= nums[i] <= 10^9',
      '2 ≤ k ≤ 10^{n + 1}',
      'Only one valid answer exists.',
    ]);

    // Short prose mentioning "constraints" does not trigger ambiguity when valid Constraints section exists
    const proseWithConstraintsWord = `
      <p>Solve under the given constraints:</p>
      <div><strong><span>Constraints:</span></strong></div>
      <ul><li><code>1 &lt;= n &lt;= 10<sup>5</sup></code></li></ul>
    `;
    expect(extractLeetCodeConstraints(proseWithConstraintsWord)).toEqual(['1 <= n <= 10^5']);

    // Plain <div>Constraints:</div> and standalone <b>Constraints:</b> labels also work cleanly
    expect(
      extractLeetCodeConstraints('<div>Constraints:</div><ul><li><code>n &gt; 0</code></li></ul>'),
    ).toEqual(['n > 0']);
    expect(
      extractLeetCodeConstraints('<b>Constraints</b><ol><li><code>1 &le; x &le; 9</code></li></ol>'),
    ).toEqual(['1 ≤ x ≤ 9']);
  });

  it('rejects missing constraints, non-list prose, and ambiguous headings', () => {
    const invalidCases = [
      '<p>Given an array.</p><p>Only examples here.</p>',
      '<p><strong>Constraints:</strong></p><p>Arbitrary paragraph instead of list.</p>',
      '<p><strong>Constraints:</strong></p><ul></ul>',
      '<h3>Notes and Constraints:</h3><ul><li><code>1 &lt;= n &lt;= 10</code></li></ul>',
      '<h3>Constraints:</h3><ul><li><code>1 &lt;= n</code></li></ul><h3>Constraints:</h3><ul><li><code>n &lt;= 10</code></li></ul>',
    ];

    for (const html of invalidCases) {
      let caught: unknown;
      try {
        extractLeetCodeConstraints(html);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RemoteConversionError);
      expect((caught as RemoteConversionError).stage).toBe('constraints');
    }
  });
});

describe('LeetCode examples extractor', () => {
  it('extracts single and multiple examples with input, output, and optional explanation in original order', () => {
    const html = `
      <p>Return indices of the two numbers.</p>
      <p><strong class="example">Example 1:</strong></p>
      <pre>
      <strong>Input:</strong> nums = [2,7,11,15], target = 9
      <strong>Output:</strong> [0,1]
      <strong>Explanation:</strong> Because nums[0] + nums[1] == 9, we return [0, 1].
      </pre>
      <p><strong class="example">Example 2:</strong></p>
      <div class="example-block">
      <p><strong>Input:</strong> <span class="example-io">nums = [3,2,4], target = 6</span></p>
      <p><strong>Output:</strong> <span class="example-io">[1,2]</span></p>
      </div>
      <p><strong class="example">Example 3:</strong></p>
      <p><strong>Input:</strong> nums = [3,3], target = 6<br>
      <strong>Output:</strong> [0,1]</p>
    `;

    expect(extractLeetCodeExamples(html)).toEqual([
      {
        index: 1,
        name: 'example-1',
        inputText: 'nums = [2,7,11,15], target = 9',
        outputText: '[0,1]',
        explanation: 'Because nums[0] + nums[1] == 9, we return [0, 1].',
      },
      {
        index: 2,
        name: 'example-2',
        inputText: 'nums = [3,2,4], target = 6',
        outputText: '[1,2]',
      },
      {
        index: 3,
        name: 'example-3',
        inputText: 'nums = [3,3], target = 6',
        outputText: '[0,1]',
      },
    ]);
  });

  it('prevents trailing prose after <pre> from corrupting outputText while supporting diagrams and multiline matrices', () => {
    const htmlWithTrailingProseAndDiagram = `
      <p><strong>Example 1:</strong></p>
      <p><img src="https://assets.leetcode.com/matrix.png" alt="Matrix" /></p>
      <pre>
      <strong>Input:</strong> matrix = [
        [1, 2],
        [3, 4]
      ]
      <strong>Output:</strong> [
        [1, 3],
        [2, 4]
      ]
      </pre>
      <p>Note that rows and columns are swapped.</p>
      <p>This is an ordinary paragraph before the next example.</p>
      <p><strong>Example 2:</strong></p>
      <pre>
      <strong>Input:</strong> matrix = [[5]]
      <strong>Output:</strong> [[5]]
      </pre>
      <p><strong>Explanation:</strong> Single element stays unchanged.</p>
      <p><strong>Constraints:</strong></p>
      <ul><li><code>1 &lt;= matrix.length &lt;= 10</code></li></ul>
    `;

    expect(extractLeetCodeExamples(htmlWithTrailingProseAndDiagram)).toEqual([
      {
        index: 1,
        name: 'example-1',
        inputText: 'matrix = [\n[1, 2],\n[3, 4]\n]',
        outputText: '[\n[1, 3],\n[2, 4]\n]',
      },
      {
        index: 2,
        name: 'example-2',
        inputText: 'matrix = [[5]]',
        outputText: '[[5]]',
        explanation: 'Single element stays unchanged.',
      },
    ]);

    const divExampleFollowedByProse = `
      <p><strong class="example">Example 1:</strong></p>
      <div class="example-block">
      <p><strong>Input:</strong> <span class="example-io">s = "abc"</span></p>
      <p><strong>Output:</strong> <span class="example-io">3</span></p>
      </div>
      <p>Unrelated remark after example block.</p>
    `;
    expect(extractLeetCodeExamples(divExampleFollowedByProse)).toEqual([
      {
        index: 1,
        name: 'example-1',
        inputText: 's = "abc"',
        outputText: '3',
      },
    ]);
  });

  it('rejects missing output, incomplete examples, out-of-order headings, and never invents output from exampleTestcases', () => {
    const badExamples = [
      '<p>Description without examples.</p>',
      '<p><strong>Example 1:</strong></p><pre><strong>Input:</strong> nums = [1,2,3]</pre>',
      '<p><strong>Example 1:</strong></p><pre><strong>Input:</strong> nums = [1,2]\n<strong>Output:</strong>   </pre>',
      '<p><strong>Example 1:</strong></p><pre><strong>Output:</strong> [0,1]</pre>',
      '<p><strong>Example 2:</strong></p><pre><strong>Input:</strong> a = 1\n<strong>Output:</strong> 2</pre><p><strong>Example 1:</strong></p><pre><strong>Input:</strong> a = 2\n<strong>Output:</strong> 3</pre>',
      '<p><strong>Example 1:</strong></p><p>See the diagram only.</p>',
    ];

    for (const html of badExamples) {
      let caught: unknown;
      try {
        extractLeetCodeExamples(html);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RemoteConversionError);
      expect((caught as RemoteConversionError).stage).toBe('examples');
    }
  });
});
