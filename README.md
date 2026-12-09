# LeetX

Standalone, extensible, multi-language LeetCode practice management CLI.

> **Current Status:** Phase 3c: Java + Python + C++ runners — local Java (`LeetxHarness`), Python 3 (`python3 -I -B`, >= 3.8), and C++17 (`g++`/`clang++` `-std=c++17 -O2`) test execution (`leetx test run`), signature-driven starters and type validation, comparison modes, hardened process-group timeouts, temp-dir isolation, and unified `LanguageRegistry`/`doctor`.

## How the pieces fit

Each workspace stores problems under `problems/<padded-id>-<slug>/` with one `problem.json` holding the problem's metadata, structured method signature, and test suite (`tests/examples.json`, `tests/custom.json`). Inside a problem, you can maintain multiple independent **approaches** (`approaches/<name>/approach.json`), and each approach holds separate **language** directories (`java/Solution.java`, `python3/solution.py`, etc.) that never overwrite one another and record their own run state. Once an approach/language solution passes locally, `leetx promote` copies it into `submissions/<lang>/` and records the promoted source in `submissions/manifest.json` so further experiments never clobber your clean submission.

## Daily workflow

The walkthrough below sets up and solves **#1 Two Sum** across two approaches (`brute-force` in Java, `hashmap` in Python 3).

### 1. Initialize workspace, pick a problem, and set the signature

Or set up title, difficulty, Java signature, and example tests in one offline step by pasting problem details (via stdin + `Ctrl+D`, or `--from-file`):

```bash
leetx setup 1 --from-file ./problem.txt
```

Or configure each piece manually:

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
leetx approach 1 add --name hashmap --lang cpp --time "O(n)" --space "O(n)"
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

C++ (`problems/0001-two-sum/approaches/hashmap/cpp/solution.cpp`):

```cpp
// Problem 1: Two Sum (hashmap)
#include <vector>
#include <string>

using namespace std;

class Solution {
public:
    vector<int> twoSum(vector<int>& nums, int target) {
        return {};
    }
};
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
| `CONFLICTING_LEETCODE_TYPE` | `Solution.java`, `solution.py`, or `solution.cpp` declares its own `ListNode` or `TreeNode` (`class`/`struct`/`typedef`/`using`) | Remove your custom `ListNode`/`TreeNode` definition; LeetX provides them automatically when the signature uses them |
| `CONFLICTING_ENTRYPOINT` | `solution.cpp` defines `main(...)` | Remove `main()` from `solution.cpp`; LeetX generates and compiles the harness `main()` |
| `UNSUPPORTED_SIGNATURE_TYPE` | Signature uses a non-whitelisted type (e.g. `Map<String,Integer>`), `kind: "design"`, or `void` without a mutable target | Use a whitelisted type from the table below, and pass `--mutates <param>` or a mutable array/`List` parameter for `void` methods |
| `Solution.<method>(...) not found` | Solution class is missing the expected method name, or parameter/return types do not match | Implement the method printed on the following `Hint: Implement ...` line inside the target solution file |
| `Timed out after <ms>ms` | Solution exceeded `config.testTimeoutMs` or `--timeout <ms>` | Optimize the loop/recursion or pass `leetx test run --timeout <ms>` (valid range `100..120000`) |
| `TOOLCHAIN_MISSING` | Required runtime/compiler (`javac`/`java`, `python3` >= 3.8, or C++17 `g++`/`clang++`) is not on `PATH` | Run `leetx doctor` (or `leetx doctor --no-record`) to see which binary is missing or below the minimum version |

## Supported Signature Types

Only function-style signatures (`kind: "function"`, `className: "Solution"`) with the whitelisted types below are accepted by the Java, Python 3, and C++ test runners:

| Signature type | Java type | Python 3 type hint | C++ type (`param` / `return`) | Notes |
| --- | --- | --- | --- | --- |
| `int` | `int` | `int` | `int` / `int` | 32-bit signed integer range |
| `long` | `long` | `int` | `long long` / `long long` | Test values bounded to JS safe integers `±(2^53 - 1)` |
| `double` | `double` | `float` | `double` / `double` | Supports `NaN` and `±Infinity` tags in test cases |
| `boolean` | `boolean` | `bool` | `bool` / `bool` | Strict boolean |
| `char` | `char` | `str` | `char` / `char` | Single-character string (`length == 1`) |
| `String` | `String` | `str` | `string` / `string` | Nullable string (`""` in C++ for `null`) |
| `int[]` | `int[]` | `List[int]` | `vector<int>&` / `vector<int>` | 1D array |
| `long[]` | `long[]` | `List[int]` | `vector<long long>&` / `vector<long long>` | Elements bounded to `±(2^53 - 1)` |
| `double[]` | `double[]` | `List[float]` | `vector<double>&` / `vector<double>` | 1D double array |
| `boolean[]` | `boolean[]` | `List[bool]` | `vector<bool>&` / `vector<bool>` | 1D boolean array |
| `char[]` | `char[]` | `List[str]` | `vector<char>&` / `vector<char>` | Array of 1-character strings |
| `String[]` | `String[]` | `List[str]` | `vector<string>&` / `vector<string>` | 1D string array |
| `int[][]` | `int[][]` | `List[List[int]]` | `vector<vector<int>>&` / `vector<vector<int>>` | 2D integer grid/matrix |
| `String[][]` | `String[][]` | `List[List[str]]` | `vector<vector<string>>&` / `vector<vector<string>>` | 2D string grid |
| `char[][]` | `char[][]` | `List[List[str]]` | `vector<vector<char>>&` / `vector<vector<char>>` | 2D char grid |
| `List<Integer>` | `List<Integer>` | `List[int]` | `vector<int>&` / `vector<int>` | Dynamic integer list |
| `List<String>` | `List<String>` | `List[str]` | `vector<string>&` / `vector<string>` | Dynamic string list |
| `List<List<Integer>>` | `List<List<Integer>>` | `List[List[int]]` | `vector<vector<int>>&` / `vector<vector<int>>` | Nested integer list |
| `List<List<String>>` | `List<List<String>>` | `List[List[str]]` | `vector<vector<string>>&` / `vector<vector<string>>` | Nested string list |
| `ListNode` | `ListNode` | `Optional[ListNode]` | `ListNode*` / `ListNode*` | Linked list encoded as JSON array (`[]` for `null`); cyclic outputs rejected |
| `TreeNode` | `TreeNode` | `Optional[TreeNode]` | `TreeNode*` / `TreeNode*` | Level-order binary tree array with `null`s (`[]` for empty) |
| `void` | `void` | `None` | `void` / `void` | Return type only; inspects `--mutates <param>` or first mutable parameter |

## Implemented Commands

```bash
leetx [-w|--workspace <path>] <command> ...
leetx init [--name <name>] [--lang <lang>] [--problems-dir <dir>] [--force] [--yes]
leetx config [list [--json] | get <key> | set <key> <value>]
leetx doctor [--no-record] [--json]
leetx pick <id> [--title <title>] [--slug <slug>] [--difficulty <easy|medium|hard>] [--tags <a,b>]
leetx setup <id> [--from-file <path>] [--title <title>] [--difficulty <easy|medium|hard>] [--tags <a,b>] [--mutates <param>] [--mode <mode>] [--replace-examples] [--yes]
leetx list [--difficulty <level>] [--status <status>] [--tag <tag>] [--json]
leetx show <id> [--json]
leetx status [--json]
leetx approach <id> add --name <name> [--lang <language>] [--display-name <title>] [--summary <text>] [--pattern <pattern>] [--time <O(...)>] [--space <O(...)>] [--activate]
leetx approach <id> list [--json]
leetx approach <id> remove --name <name> [--yes]
leetx note [id] [--append <text>] [--show] [--edit]
leetx edit [id] [--approach <name>] [--lang <language>] [--create] [--print-path]
leetx promote <id> [--approach <name>] [--lang <language>] [--force] [--yes]
leetx compare [id] [--approaches <a,b>] [--json]
leetx signature set [id] --method <name> [--params "<name:type,...>"] --returns <type> [--mutates <paramName>] [--kind <function|design>] [--class <name>] [--yes]
leetx test add [id] --args <json-array> --expected <json> [--name <name>] [--suite examples|custom] [--mode exact|unordered_array|float_tolerance|custom_json]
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
- **Java, Python 3 & C++17 runner whitelist and precision limits:** Local execution supports Java, Python 3 (>= 3.8), and C++17 (`g++`/`clang++` with `-std=c++17 -O2`) function-style problems only, with scalars (`int`, `long`, `double`, `boolean`, `char`, `String`), 1D/2D arrays (`int[]`, `long[]`, `double[]`, `boolean[]`, `char[]`, `String[]`, `int[][]`, `String[][]`, `char[][]`), lists (`List<Integer>`, `List<String>`, `List<List<Integer>>`, `List<List<String>>`), `ListNode`, `TreeNode`, and in-place `void` methods (`--mutates`). Java solutions must define `class Solution` in the default package (`package ...;` is rejected), C++ solutions must not define `main()`, and none of the three may redeclare `ListNode` or `TreeNode`. `long`/`long[]` test inputs and outputs are bounded to JS safe integers (`±(2^53 - 1)`), C++ `ListNode`/`TreeNode` heap allocations are reclaimed by the OS when each short-lived per-case binary exits, and unsupported types (`Map`, `Set`, `Node` with random/graph pointers, arbitrary generic nesting) or `design` problems fail upfront.
- **No other language runners or remote LeetCode submission yet:** C, JavaScript, TypeScript, C#, Go local execution and LeetCode API submission are not implemented yet.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

[MIT](LICENSE)
