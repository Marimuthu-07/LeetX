import { describe, expect, it } from 'vitest';
import { RemoteConversionError } from '../../src/core/errors.js';
import {
  convertLeetCodeHtmlToMarkdown,
  decodeHtmlEntities,
} from '../../src/providers/leetcode/leetcode-html-converter.js';

describe('LeetCode HTML-to-Markdown converter', () => {
  it('converts headings, paragraphs, emphasis, strong, inline code, and code blocks', () => {
    const html = `
      <h2>Problem Overview</h2>
      <p>Given an array of <strong>integers</strong> <em>nums</em> and <s>old</s> <code>target</code>.</p>
      <pre class="language-python">def solve(x):
    return x + 1</pre>
      <p>Inline backtick: <code>a\`b</code> and entity &lt;T&gt; &amp; &quot;quoted&quot; &#39;c&#39;.</p>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toBe(
      [
        '## Problem Overview',
        '',
        'Given an array of **integers** *nums* and ~~old~~ `target`.',
        '',
        '```python\ndef solve(x):\n    return x + 1\n```',
        '',
        'Inline backtick: ``a`b`` and entity \\<T\\> & "quoted" \'c\'.',
      ].join('\n'),
    );
  });

  it('converts unordered, ordered, and nested lists accurately', () => {
    const html = `
      <ul>
        <li>First item
          <ol start="3">
            <li>Nested ordered one</li>
            <li>Nested ordered two</li>
          </ol>
        </li>
        <li>Second item</li>
      </ul>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toBe(
      [
        '- First item',
        '  3. Nested ordered one',
        '  4. Nested ordered two',
        '- Second item',
      ].join('\n'),
    );
  });

  it('converts safe links, images, blockquotes, and tables while stripping unsafe URLs and event handlers', () => {
    const html = `
      <blockquote>
        <p onclick="alert(1)">Read <a href="https://leetcode.com/problems/two-sum/" onmouseover="steal()">Two Sum</a> or <a href="javascript:alert(1)">unsafe link</a>.</p>
      </blockquote>
      <p><img src="https://assets.leetcode.com/diagram.png" alt="Tree Diagram" onerror="evil()" /><img src="javascript:alert(2)" alt="Bad" /></p>
      <table>
        <thead>
          <tr><th>Input</th><th>Expected | Note</th></tr>
        </thead>
        <tbody>
          <tr><td><code>[1, 2]</code></td><td>3</td></tr>
        </tbody>
      </table>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toContain(
      '> Read [Two Sum](https://leetcode.com/problems/two-sum/) or unsafe link.',
    );
    expect(md).toContain('![Tree Diagram](https://assets.leetcode.com/diagram.png)');
    expect(md).not.toContain('javascript:');
    expect(md).not.toContain('onclick');
    expect(md).not.toContain('onerror');
    expect(md).toContain(
      ['| Input | Expected \\| Note |', '| --- | --- |', '| `[1, 2]` | 3 |'].join('\n'),
    );
  });

  it('decodes named, decimal, and hex HTML entities and preserves mathematical notation', () => {
    expect(decodeHtmlEntities('2 &le; n &le; 10&#94;4 &#x2260; 0&nbsp;ok')).toBe(
      '2 ≤ n ≤ 10^4 ≠ 0 ok',
    );

    const html = `
      <p>Find indices where <code>nums[i] + nums[j] == target</code> and 1 &lt;= n &le; 10<sup>4</sup>.</p>
      <p>Complexity: <code>O(n<sup>2</sup>)</code> with array <code>dp<sub>i</sub></code> and math $x_{i+1} \\le 2^{31} - 1$ and unescaped 1 < n.</p>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toContain('1 <= n ≤ 10^4');
    expect(md).toContain('`O(n^2)`');
    expect(md).toContain('`dp_i`');
    expect(md).toContain('$x_{i+1} \\le 2^{31} - 1$');
    expect(md).toContain('unescaped 1 < n');
  });

  it('removes script, style, noscript, and embedded active elements completely', () => {
    const html = `
      <style>.hidden { display: none; }</style>
      <script>window.stolen = document.cookie;</script>
      <p>Visible description.</p>
      <iframe src="https://evil.example/embed">fallback text</iframe>
      <noscript>Enable JS</noscript>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toBe('Visible description.');
    expect(md).not.toContain('window.stolen');
    expect(md).not.toContain('.hidden');
    expect(md).not.toContain('fallback text');
    expect(md).not.toContain('Enable JS');
  });

  it('escapes decoded tag-like HTML in Markdown prose while preserving math and code literals', () => {
    const html = `
      <p>Do not emit &lt;script&gt;alert(1)&lt;/script&gt; or &lt;img src=x onerror=evil()&gt; or &lt;!-- hidden --&gt;.</p>
      <p>Keep math 1 &lt; n, 2 &lt;= x &le; 10<sup>4</sup>, y &gt; 0 and code <code>&lt;script&gt;safe()&lt;/script&gt;</code> intact.</p>
      <pre>&lt;img src="literal.png" /&gt;</pre>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    const [prosePara, mathPara, codeBlock] = md.split('\n\n');
    expect(prosePara).not.toContain('Do not emit <script>');
    expect(prosePara).not.toContain('or <img ');
    expect(prosePara).not.toContain('or <!-- hidden -->');
    expect(prosePara).toBe(
      'Do not emit \\<script\\>alert(1)\\</script\\> or \\<img src=x onerror=evil()\\> or \\<!-- hidden --\\>.',
    );
    expect(mathPara).toContain('1 < n, 2 <= x ≤ 10^4, y > 0');
    expect(mathPara).toContain('`<script>safe()</script>`');
    expect(codeBlock).toBe('```\n<img src="literal.png" />\n```');
  });

  it('preserves word-boundary whitespace around inline and nested formatting without duplicate spaces', () => {
    const html = `
      <p>Find the <strong>maximum </strong>sum.</p>
      <p>Find <em>k </em>elements.</p>
      <p>Use <code>value </code>here.</p>
      <p>Keep <strong><em> nested bold-italic </em></strong>spacing clean.</p>
      <p>Avoid <strong> double </strong> spaces.</p>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toContain('Find the **maximum** sum.');
    expect(md).toContain('Find *k* elements.');
    expect(md).toContain('Use `value` here.');
    expect(md).toContain('Keep ***nested bold-italic*** spacing clean.');
    expect(md).toContain('Avoid **double** spaces.');
    expect(md).not.toContain('  ');
  });

  it('supports benign legacy and structural HTML elements while rejecting unknown tags', () => {
    const html = `
      <center><p><font color="red" size="4">Important</font> <big>Note</big></p></center>
      <p>Use <tt>helper()</tt> for <ins>updated</ins> behavior.</p>
      <figure>
        <img src="https://assets.leetcode.com/fig.png" alt="Graph" />
        <figcaption>Figure 1 caption</figcaption>
      </figure>
      <details>
        <summary>Hint 1</summary>
        <p>Use a stack.</p>
      </details>
      <table>
        <caption>Complexity Summary</caption>
        <colgroup><col width="50%" /><col /></colgroup>
        <thead><tr><th>Approach</th><th>Time</th></tr></thead>
        <tbody><tr><td>Hash</td><td>O(n)</td></tr></tbody>
      </table>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toContain('Important Note');
    expect(md).toContain('Use `helper()` for updated behavior.');
    expect(md).toContain('![Graph](https://assets.leetcode.com/fig.png)');
    expect(md).toContain('Figure 1 caption');
    expect(md).toContain('Hint 1\n\nUse a stack.');
    expect(md).toContain('*Complexity Summary*\n\n| Approach | Time |');
    expect(md).not.toContain('color="red"');

    expect(() => convertLeetCodeHtmlToMarkdown('<blink>bad</blink>')).toThrow(RemoteConversionError);
  });

  it('normalizes Markdown links and images and rejects control characters or unsafe URL schemes', () => {
    const html = `
      <p>
        <a href="https://en.wikipedia.org/wiki/Binary_search_(algorithm)">Binary Search</a>,
        <a href="/problems/two-sum/">Relative</a>,
        <a href="#constraints">Jump</a>,
        <a href="https://example.com/a&#10;b">EncodedNewline</a>,
        <a href="https://example.com/a\x07b">RawControl</a>,
        <a href="java&#10;script:alert(1)">ObfuscatedJS</a>,
        <a href="vbscript:msgbox(1)">VBS</a>,
        <a href="data:text/html,hi">DataLink</a>
      </p>
      <p>
        <img src="https://example.com/diagram_(v2).png" alt="Diagram" />
        <img src="https://example.com/bad&#10;.png" alt="BadImg" />
        <img src="data:image/svg+xml,<svg/>" alt="SvgData" />
      </p>
    `;

    const md = convertLeetCodeHtmlToMarkdown(html);
    expect(md).toContain('[Binary Search](https://en.wikipedia.org/wiki/Binary_search_%28algorithm%29)');
    expect(md).toContain('[Relative](/problems/two-sum/)');
    expect(md).toContain('[Jump](#constraints)');
    expect(md).toContain('![Diagram](https://example.com/diagram_%28v2%29.png)');
    expect(md).toContain('EncodedNewline');
    expect(md).not.toContain('(https://example.com/a');
    expect(md).toContain('RawControl');
    expect(md).not.toContain('\x07');
    expect(md).toContain('ObfuscatedJS');
    expect(md).toContain('VBS');
    expect(md).toContain('DataLink');
    expect(md).not.toContain('javascript:');
    expect(md).not.toContain('vbscript:');
    expect(md).not.toContain('data:');
    expect(md).not.toContain('BadImg');
  });

  it('rejects malformed or unsupported HTML explicitly without leaking raw HTML', () => {
    const malformedSamples = [
      '<p>Hello</p><pre>unclosed code block',
      '<ul><li>One</ol>',
      '<script>alert(1)',
      '<svg><circle cx="10" cy="10" r="5"/></svg>',
      '<math><mi>x</mi></math>',
      '<table><tr><td colspan="2">Merged</td></tr></table>',
      '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td></tr></table>',
      '<p>Broken <!-- comment',
    ];

    for (const sample of malformedSamples) {
      const err = (() => {
        try {
          convertLeetCodeHtmlToMarkdown(sample);
          return null;
        } catch (caught) {
          return caught;
        }
      })();

      expect(err).toBeInstanceOf(RemoteConversionError);
      expect((err as RemoteConversionError).stage).toBe('html');
      expect((err as RemoteConversionError).message).not.toContain('<svg>');
      expect((err as RemoteConversionError).message).not.toContain('<circle');
      expect((err as RemoteConversionError).message).not.toContain('alert(1)');
    }
  });
});
