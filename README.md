# LeetX

Standalone, extensible, multi-language LeetCode practice management CLI.

> **Current Status:** Phase 3b: Java + Python runners — local Java (`LeetxHarness`) and Python 3 (`python3 -I -B`, >= 3.8) test execution (`leetx test run`), signature-driven starters and type validation, comparison modes, hardened process-group timeouts, temp-dir isolation, and unified `LanguageRegistry`/`doctor`.

## How the pieces fit

Each workspace stores problems under `problems/<padded-id>-<slug>/` with one `problem.json` holding the problem's metadata, structured method signature, and test suite (`tests/examples.json`, `tests/custom.json`). Inside a problem, you can maintain multiple independent **approaches** (`approaches/<name>/approach.json`), and each approach holds separate **language** directories (`java/Solution.java`, `python3/solution.py`, etc.) that never overwrite one another and record their own run state. Once an approach/language solution passes locally, `leetx promote` copies it into `submissions/<lang>/` and records the promoted source in `submissions/manifest.json` so further experiments never clobber your clean submission.

## Daily workflow

The walkthrough below sets up and solves **#1 Two Sum** across two approaches (`brute-force` in Java, `hashmap` in Python 3).

### 1. Initialize workspace, pick a problem, and set the signature

```bash
leetx init --name Practice --lang java --yes
leetx pick 1 --title "Two Sum" --difficulty easy --tags array,hash-table
leetx signature set 1 --method twoSum --params "nums:int[],target:int" --returns "int[]"
```

### 2. Add example, unordered, and custom test cases

```bash
leetx test add 1 --args '[[2,7,11,15],9]' --expected '[0,1]' --name basic
leetx test add 1 --args '[[3,2,4],6]' --expected '[2,1]' --mode unordered_array --name unsorted-match
leetx test add 1 --args '[[3,3],6]' --expected '[0,1]' --suite custom --name duplicates
```

### 3. Create approaches and inspect generated starters

```bash
leetx approach 1 add --name brute-force --lang java --time "O(n^2)" --space "O(1)"
leetx approach 1 add --name hashmap --lang python3 --time "O(n)" --space "O(n)" --activate
```

Because a signature is already configured, LeetX generates signature-aware starter files (without overwriting existing files):

Java (`problems/0001-two-sum/approaches/brute-force/java/Solution.java`):

```java
// Problem 1: Two Sum (brute-force)
class Solution {
    public int[] twoSum(int[] nums, int target) {
        throw new UnsupportedOperationException("Not implemented yet");
    }
}
```

Python 3 (`problems/0001-two-sum/approaches/hashmap/python3/solution.py`):

```python
# Problem 1: Two Sum (hashmap)
from typing import List, Optional

class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        pass
```

### 4. Edit solutions and run tests

```bash
# Open in configured editor (or pass --print-path to print the file path only)
leetx edit 1 --approach brute-force --lang java
leetx edit 1 --approach hashmap --lang python3

# Run a single target with a per-run timeout override (100..120000 ms)
leetx test run 1 --approach hashmap --lang python3 --timeout 2000

# Run all approaches and verified languages together in one summary matrix
leetx test run 1 --all-approaches --all-langs --timeout 2000

# Preserve the isolated temp workspace (src/build/work) when investigating a failing run
leetx test run 1 --approach hashmap --lang python3 --keep-temp
```

### 5. Compare approaches, take notes, and promote a submission

```bash
leetx compare 1
leetx note 1 --append "Hashmap gives O(n) single pass; brute-force is O(n^2) baseline."

# Promote to submissions/<lang>/ (pass --force --yes to overwrite a prior submission in that language)
leetx promote 1 --approach hashmap --lang python3
leetx promote 1 --approach hashmap --lang python3 --force --yes
```

### 6. When something fails

| Error / Symptom | Cause | Fix |
| --- | --- | --- |
| `CONFLICTING_LEETCODE_TYPE` | `Solution.java` or `solution.py` declares its own `ListNode` or `TreeNode` class | Remove your custom `ListNode`/`TreeNode` definition; LeetX provides them automatically when the signature uses them |
| `UNSUPPORTED_SIGNATURE_TYPE` | Signature uses a non-whitelisted type (e.g. `Map<String,Integer>`), `kind: "design"`, or `void` without a mutable target | Use a whitelisted type from the table below, and pass `--mutates <param>` or a mutable array/`List` parameter for `void` methods |
| `Solution.<method>(...) not found` | Solution class is missing the expected method name, or parameter/return types do not match | Implement the method printed in the `Hint: Implement ...` line inside the target solution file |
| `Timed out after <ms>ms` | Solution exceeded `config.testTimeoutMs` or `--timeout <ms>` | Optimize the loop/recursion or pass `leetx test run --timeout <ms>` (valid range `100..120000`) |
| `TOOLCHAIN_MISSING` | Required runtime/compiler (`javac`, `java`, or `python3` >= 3.8) is not on `PATH` | Run `leetx doctor` (or `leetx doctor --no-record`) to see which binary is missing or below the minimum version |

## Supported Signature Types

Only function-style signatures (`kind: "function"`, `className: "Solution"`) with the whitelisted types below are accepted by the Java and Python 3 test runners:

| Signature type | Java type | Python 3 type hint | Notes |
| --- | --- | --- | --- |
| `int` | `int` | `int` | 32-bit signed integer range |
| `long` | `long` | `int` | Test values bounded to JS safe integers `±(2^53 - 1)` |
| `double` | `double` | `float` | Supports `NaN` and `±Infinity` tags in test cases |
| `boolean` | `boolean` | `bool` | Strict boolean |
| `char` | `char` | `str` | Single-character string (`length == 1`) |
| `String` | `String` | `str` | Nullable string |
| `int[]` | `int[]` | `List[int]` | 1D array |
| `long[]` | `long[]` | `List[int]` | Elements bounded to `±(2^53 - 1)` |
| `double[]` | `double[]` | `List[float]` | 1D double array |
| `boolean[]` | `boolean[]` | `List[bool]` | 1D boolean array |
| `char[]` | `char[]` | `List[str]` | Array of 1-character strings |
| `String[]` | `String[]` | `List[str]` | 1D string array |
| `int[][]` | `int[][]` | `List[List[int]]` | 2D integer grid/matrix |
| `String[][]` | `String[][]` | `List[List[str]]` | 2D string grid |
| `char[][]` | `char[][]` | `List[List[str]]` | 2D char grid |
| `List<Integer>` | `List<Integer>` | `List[int]` | Dynamic integer list |
| `List<String>` | `List<String>` | `List[str]` | Dynamic string list |
| `List<List<Integer>>` | `List<List<Integer>>` | `List[List[int]]` | Nested integer list |
| `List<List<String>>` | `List<List<String>>` | `List[List[str]]` | Nested string list |
| `ListNode` | `ListNode` | `Optional[ListNode]` | Linked list encoded as JSON array (`[]` for `null`); cyclic outputs rejected |
| `TreeNode` | `TreeNode` | `Optional[TreeNode]` | Level-order binary tree array with `null`s (`[]` for empty) |
| `void` | `void` | `None` | Return type only; inspects `--mutates <param>` or first mutable parameter |

## Implemented Commands

```bash
leetx init [--name <name>] [--lang <lang>] [--problems-dir <dir>] [--force] [--yes]
leetx config [list | get <key> | set <key> <value>]
leetx doctor [--no-record] [--json]
leetx pick <id> [--title <title>] [--slug <slug>] [--difficulty <easy|medium|hard>] [--tags <a,b>]
leetx list [--difficulty <level>] [--status <status>] [--tag <tag>] [--json]
leetx show <id> [--json]
leetx status [--json]
leetx approach <id> add --name <name> [--lang <language>] [--time <O(...)>] [--space <O(...)>]
leetx approach <id> list [--json]
leetx approach <id> remove --name <name> [--yes]
leetx note [id] [--append <text>] [--show] [--edit]
leetx edit [id] [--approach <name>] [--lang <language>] [--create] [--print-path]
leetx promote <id> [--approach <name>] [--lang <language>] [--force] [--yes]
leetx compare [id] [--approaches <a,b>] [--json]
leetx signature set [id] --method <name> --params "<name:type,...>" --returns <type> [--mutates <paramName>] [--yes]
leetx test add [id] --args <json-array> --expected <json> [--name <name>] [--suite examples|custom] [--mode exact|unordered_array|float_tolerance]
leetx test list [id] [--suite examples|custom|all] [--json]
leetx test remove [id] --case <id> [--suite examples|custom] [--yes]
leetx test run [id] [-a <approach>] [-l <language>] [--all-approaches] [--all-langs] [--suite examples|custom|all] [--timeout <ms>] [--keep-temp] [--json]
```

## Known Limitations

- **Not sandboxed:** Local execution runs code directly under your OS user account with timeouts, temporary directories (`0700` on POSIX), and output byte caps, not an OS container or syscall sandbox. On POSIX, process-group termination uses `detached: true` (`pgid === pid`); a child process calling `setsid()` can create a new session and escape process-group kills.
- **No multi-file OS transactions:** Operations updating multiple JSON/source files include JavaScript-level rollback on thrown errors, but an uncatchable `SIGKILL` or power loss mid-operation can still leave metadata out of sync.
- **No file locking:** Concurrent LeetX processes writing `.leetx/state.json` or `tests/examples.json` are not coordinated with advisory file locks.
- **`leetx doctor` writes `lastDoctorRunAt` by default:** Running `doctor` on an initialized workspace updates `lastDoctorRunAt` and `updatedAt` in `.leetx/state.json`. Pass `--no-record` (`leetx doctor --no-record`) to run diagnostics read-only without modifying workspace state.
- **Python isolated mode (`python3 -I -B`):** `python3 -I` ignores `PYTHONPATH` and the user site-packages directory (and `-B` disables `.pyc` bytecode generation), so only the Python standard library is available to solutions.
- **Java & Python runner whitelist and precision limits:** Local execution supports Java and Python 3 (>= 3.8) function-style problems only, with scalars (`int`, `long`, `double`, `boolean`, `char`, `String`), 1D/2D arrays (`int[]`, `long[]`, `double[]`, `boolean[]`, `char[]`, `String[]`, `int[][]`, `String[][]`, `char[][]`), lists (`List<Integer>`, `List<String>`, `List<List<Integer>>`, `List<List<String>>`), `ListNode`, `TreeNode`, and in-place `void` methods (`--mutates`). Java solutions must define `class Solution` in the default package (`package ...;` is rejected), and neither language may redeclare `ListNode` or `TreeNode`. `long`/`long[]` test inputs and outputs are bounded to JS safe integers (`±(2^53 - 1)`), and unsupported types (`Map`, `Set`, `Node` with random/graph pointers, arbitrary generic nesting) or `design` problems fail upfront.
- **No other language runners or remote LeetCode submission yet:** C++, C, JavaScript, TypeScript, C#, Go local execution and LeetCode API submission are not implemented yet.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```
