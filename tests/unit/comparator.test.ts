import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  compareValues,
  INF_TAG,
  NAN_TAG,
  NEG_INF_TAG,
} from '../../src/testing/comparator.js';

describe('comparator', () => {
  it('supports exact structural equality and normalizes -0', () => {
    expect(compareValues([0, 1], [0, 1], 'exact')).toBe(true);
    expect(compareValues([0, 1], [1, 0], 'exact')).toBe(false);
    expect(compareValues(0, -0, 'exact')).toBe(true);
    expect(compareValues({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 }, 'exact')).toBe(true);
    expect(compareValues('abc', 'abd', 'exact')).toBe(false);
    expect(compareValues(true, 1, 'exact')).toBe(false);
  });

  it('supports unordered_array by sorting top-level elements via canonical JSON (1D and 2D)', () => {
    expect(compareValues([0, 1], [1, 0], 'unordered_array')).toBe(true);
    expect(compareValues([1, 1, 2], [2, 1, 1], 'unordered_array')).toBe(true);
    expect(compareValues([1, 2, 2], [1, 1, 2], 'unordered_array')).toBe(false);
    expect(
      compareValues(
        [
          [-1, -1, 2],
          [-1, 0, 1],
        ],
        [
          [-1, 0, 1],
          [-1, -1, 2],
        ],
        'unordered_array',
      ),
    ).toBe(true);
    // Inner element order is preserved for int[][] tuples
    expect(compareValues([[1, 2]], [[2, 1]], 'unordered_array')).toBe(false);
    expect(compareValues(['a', 'b'], ['b', 'a'], 'unordered_array')).toBe(true);
    expect(compareValues(123, [123], 'unordered_array')).toBe(false);
  });

  it('supports float_tolerance with absolute + relative tolerance and defined NaN/Infinity behavior', () => {
    // Absolute tolerance near 0 (1e-5)
    expect(compareValues(0.0, 5e-6, 'float_tolerance')).toBe(true);
    expect(compareValues(0.0, 2e-5, 'float_tolerance')).toBe(false);

    // Relative tolerance for large numbers
    expect(compareValues(1_000_000.0, 1_000_005.0, 'float_tolerance')).toBe(true);
    expect(compareValues(1_000_000.0, 1_000_050.0, 'float_tolerance')).toBe(false);

    // Arrays of floats
    expect(compareValues([0.33333, 0.5], [0.333333, 0.500001], 'float_tolerance')).toBe(true);

    // Defined NaN behavior: NaN never compares equal in float_tolerance
    expect(compareValues(Number.NaN, Number.NaN, 'float_tolerance')).toBe(false);
    expect(compareValues(0, NAN_TAG, 'float_tolerance')).toBe(false);
    expect(compareValues(NAN_TAG, NAN_TAG, 'float_tolerance')).toBe(false);

    // Infinity handling
    expect(compareValues(Number.POSITIVE_INFINITY, INF_TAG, 'float_tolerance')).toBe(true);
    expect(compareValues(Number.NEGATIVE_INFINITY, NEG_INF_TAG, 'float_tolerance')).toBe(true);
    expect(compareValues(INF_TAG, NEG_INF_TAG, 'float_tolerance')).toBe(false);
  });

  it('produces deterministic canonical JSON regardless of object key order', () => {
    expect(canonicalJson({ b: 1, a: -0 })).toBe('{"a":0,"b":1}');
  });

  it('compares widened Java scalar/array/nested-list/tree representations accurately', () => {
    // char / char[] / char[][]
    expect(compareValues(['o', 'l', 'l', 'e', 'h'], ['o', 'l', 'l', 'e', 'h'], 'exact')).toBe(true);
    expect(compareValues([['a', 'b'], ['c', '.']], [['a', 'b'], ['c', '.']], 'exact')).toBe(true);

    // String[][] & List<List<String>> unordered outer order
    expect(
      compareValues(
        [['eat', 'tea'], ['tan'], ['bat']],
        [['bat'], ['eat', 'tea'], ['tan']],
        'unordered_array',
      ),
    ).toBe(true);
    expect(
      compareValues(
        [[1, 2], [3]],
        [[3], [1, 2]],
        'unordered_array',
      ),
    ).toBe(true);

    // boolean[] & long[]
    expect(compareValues([true, false, true], [true, false, true], 'exact')).toBe(true);
    expect(compareValues([10000000000, -5], [10000000000, -5], 'exact')).toBe(true);

    // double[] with float_tolerance
    expect(compareValues([0.5, 1.333333], [0.5, 1.33333], 'float_tolerance')).toBe(true);
    expect(compareValues([0.5, 1.333333], [0.5, 1.4], 'float_tolerance')).toBe(false);

    // TreeNode level-order with null & ListNode arrays
    expect(compareValues([1, null, 2, 3], [1, null, 2, 3], 'exact')).toBe(true);
    expect(compareValues([], [], 'exact')).toBe(true);
  });
});
