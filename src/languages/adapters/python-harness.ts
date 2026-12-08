import path from 'node:path';
import type { ProblemSignature } from '../../config/schema.js';
import { LeetxError } from '../../core/errors.js';
import {
  formatSupportedTypes,
  SUPPORTED_PARAM_TYPES,
  SUPPORTED_SIGNATURE_TYPES,
  validateLanguageIdentifier,
  validateWhitelistedSignature,
  type SupportedParamType,
  type SupportedSignatureType,
  type ValidatedSignature,
} from './shared.js';

export const PYTHON_SUPPORTED_PARAM_TYPES = SUPPORTED_PARAM_TYPES;
export const PYTHON_SUPPORTED_TYPES = SUPPORTED_SIGNATURE_TYPES;

export type PythonSupportedParamType = SupportedParamType;
export type PythonSupportedType = SupportedSignatureType;
export type ValidatedPythonSignature = ValidatedSignature;

export function formatSupportedPythonTypes(): string {
  return formatSupportedTypes();
}

export const PYTHON_HARNESS_FILE_NAME = 'leetx_harness.py';
export const PYTHON_TYPES_FILE_NAME = 'leetx_types.py';

export const PYTHON_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

export function validatePythonIdentifier(name: string, label: string): string {
  return validateLanguageIdentifier(name, label, PYTHON_KEYWORDS, 'Python');
}

export function validatePythonSignature(signature: ProblemSignature): ValidatedPythonSignature {
  return validateWhitelistedSignature(signature, {
    languageLabel: 'Python',
    keywords: PYTHON_KEYWORDS,
    validateParamNames: true,
  });
}

export function renderPythonTypesSource(options: {
  readonly usesListNode: boolean;
  readonly usesTreeNode: boolean;
}): string {
  const parts: string[] = [];

  if (options.usesListNode) {
    parts.push(
      'class ListNode:',
      '    def __init__(self, val=0, next=None):',
      '        self.val = val',
      '        self.next = next',
    );
  }

  if (options.usesTreeNode) {
    if (parts.length > 0) {
      parts.push('');
    }
    parts.push(
      'class TreeNode:',
      '    def __init__(self, val=0, left=None, right=None):',
      '        self.val = val',
      '        self.left = left',
      '        self.right = right',
    );
  }

  parts.push('');
  return parts.join('\n');
}

function assertSafeSolutionFileName(fileName: string): string {
  const base = path.basename(fileName);
  if (
    !base ||
    base !== fileName ||
    base === '.' ||
    base === '..' ||
    /[\0\r\n/\\]/.test(base)
  ) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      `Invalid Python entry file name "${fileName}".`,
    );
  }
  return base;
}

export function renderPythonHarnessSource(
  signature: ProblemSignature,
  solutionFileName = 'solution.py',
): string {
  const validated = validatePythonSignature(signature);
  const safeSolutionFileName = assertSafeSolutionFileName(solutionFileName);
  const paramTypeDisplay = validated.params.map((p) => p.type).join(', ');
  const paramTypeNames = validated.params.map((p) => p.type);

  return `import importlib.util
import io
import json
import math
import os
import sys
import time
from collections import deque

SOLUTION_FILE_NAME = ${JSON.stringify(safeSolutionFileName)}
METHOD_NAME = ${JSON.stringify(validated.methodName)}
PARAM_TYPE_DISPLAY = ${JSON.stringify(paramTypeDisplay)}
PARAM_TYPE_NAMES = ${JSON.stringify(paramTypeNames)}
RETURN_TYPE_NAME = ${JSON.stringify(validated.returnType)}
EFFECTIVE_RETURN_TYPE_NAME = ${JSON.stringify(validated.effectiveReturnType)}
MUTATED_PARAM_INDEX = ${validated.mutatedParamIndex}
USES_LIST_NODE = ${validated.usesListNode ? 'True' : 'False'}
USES_TREE_NODE = ${validated.usesTreeNode ? 'True' : 'False'}
MAX_USER_STDOUT_CHARS = 65536
SRC_DIR = os.path.dirname(os.path.abspath(__file__))

ListNode = None
TreeNode = None


def _is_strict_int(raw):
    return isinstance(raw, int) and not isinstance(raw, bool)


def _to_int(raw, label):
    if not _is_strict_int(raw):
        raise ValueError(f"Expected integer for {label}.")
    if raw < -2147483648 or raw > 2147483647:
        raise ValueError(f"Integer out of 32-bit range for {label}: {raw}")
    return raw


def _to_long(raw, label):
    if not _is_strict_int(raw):
        raise ValueError(f"Expected long integer for {label}.")
    if raw < -9223372036854775808 or raw > 9223372036854775807:
        raise ValueError(f"Long integer out of 64-bit range for {label}: {raw}")
    return raw


def _to_double(raw, label):
    if isinstance(raw, str):
        if raw == "__LEETX_NAN__":
            return float("nan")
        if raw == "__LEETX_INF__":
            return float("inf")
        if raw == "__LEETX_NEG_INF__":
            return float("-inf")
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(f"Expected number for {label}.")
    return float(raw)


def _to_boolean(raw, label):
    if not isinstance(raw, bool):
        raise ValueError(f"Expected boolean for {label}.")
    return raw


def _to_char(raw, label):
    if not isinstance(raw, str) or len(raw) != 1:
        raise ValueError(f"Expected 1-character string for char {label}.")
    return raw


def _to_string(raw, label):
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError(f"Expected String for {label}.")
    return raw


def _to_list(raw, elem_fn, label, expected_desc):
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise ValueError(f"Expected array for {expected_desc} {label}.")
    return [elem_fn(item, f"{label}[{idx}]") for idx, item in enumerate(raw)]


def _to_nullable_int(raw, label):
    if raw is None:
        return None
    return _to_int(raw, label)


def _to_list_node(raw, label):
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise ValueError(f"Expected array for ListNode {label}.")
    dummy = ListNode(0)
    tail = dummy
    for idx, item in enumerate(raw):
        tail.next = ListNode(_to_int(item, f"{label}[{idx}]"))
        tail = tail.next
    return dummy.next


def _to_tree_node(raw, label):
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise ValueError(f"Expected array for TreeNode {label}.")
    if len(raw) == 0:
        return None
    if raw[0] is None:
        if len(raw) > 1:
            raise ValueError(f"Malformed TreeNode array for {label}: non-empty nodes under null root.")
        return None
    root = TreeNode(_to_int(raw[0], f"{label}[0]"))
    queue = deque([root])
    idx = 1
    while queue and idx < len(raw):
        node = queue.popleft()
        if idx < len(raw):
            left_val = raw[idx]
            idx += 1
            if left_val is not None:
                node.left = TreeNode(_to_int(left_val, f"{label}[{idx - 1}]"))
                queue.append(node.left)
        if idx < len(raw):
            right_val = raw[idx]
            idx += 1
            if right_val is not None:
                node.right = TreeNode(_to_int(right_val, f"{label}[{idx - 1}]"))
                queue.append(node.right)
    if idx < len(raw):
        raise ValueError(f"Malformed TreeNode array for {label}: unreachable trailing nodes.")
    return root


def _convert_arg(raw, type_name, index):
    label = f"arg[{index}]"
    if type_name == "int":
        return _to_int(raw, label)
    if type_name == "long":
        return _to_long(raw, label)
    if type_name == "double":
        return _to_double(raw, label)
    if type_name == "boolean":
        return _to_boolean(raw, label)
    if type_name == "char":
        return _to_char(raw, label)
    if type_name == "String":
        return _to_string(raw, label)
    if type_name == "int[]":
        return _to_list(raw, _to_int, label, "int[]")
    if type_name == "long[]":
        return _to_list(raw, _to_long, label, "long[]")
    if type_name == "double[]":
        return _to_list(raw, _to_double, label, "double[]")
    if type_name == "boolean[]":
        return _to_list(raw, _to_boolean, label, "boolean[]")
    if type_name == "char[]":
        return _to_list(raw, _to_char, label, "char[]")
    if type_name == "String[]":
        return _to_list(raw, _to_string, label, "String[]")
    if type_name == "int[][]":
        return _to_list(raw, lambda r, l: _to_list(r, _to_int, l, "int[]"), label, "int[][]")
    if type_name == "String[][]":
        return _to_list(raw, lambda r, l: _to_list(r, _to_string, l, "String[]"), label, "String[][]")
    if type_name == "char[][]":
        return _to_list(raw, lambda r, l: _to_list(r, _to_char, l, "char[]"), label, "char[][]")
    if type_name == "List<Integer>":
        return _to_list(raw, _to_nullable_int, label, "List<Integer>")
    if type_name == "List<String>":
        return _to_list(raw, _to_string, label, "List<String>")
    if type_name == "List<List<Integer>>":
        return _to_list(
            raw,
            lambda r, l: _to_list(r, _to_nullable_int, l, "List<Integer>"),
            label,
            "List<List<Integer>>",
        )
    if type_name == "List<List<String>>":
        return _to_list(
            raw,
            lambda r, l: _to_list(r, _to_string, l, "List<String>"),
            label,
            "List<List<String>>",
        )
    if type_name == "ListNode":
        return _to_list_node(raw, label)
    if type_name == "TreeNode":
        return _to_tree_node(raw, label)
    raise ValueError(f"Unsupported type: {type_name}")


def _serialize_list_node(head):
    visited = set()
    out = []
    cur = head
    while cur is not None:
        node_id = id(cur)
        if node_id in visited:
            raise ValueError("Cycle detected while serializing ListNode output")
        visited.add(node_id)
        out.append(cur.val)
        cur = cur.next
    return out


def _serialize_tree_node(root):
    if root is None:
        return []
    visited = {id(root)}
    out = []
    queue = deque([root])
    while queue:
        node = queue.popleft()
        if node is None:
            out.append(None)
            continue
        out.append(node.val)
        if node.left is not None:
            left_id = id(node.left)
            if left_id in visited:
                raise ValueError("Cycle detected while serializing TreeNode output")
            visited.add(left_id)
            queue.append(node.left)
        else:
            queue.append(None)
        if node.right is not None:
            right_id = id(node.right)
            if right_id in visited:
                raise ValueError("Cycle detected while serializing TreeNode output")
            visited.add(right_id)
            queue.append(node.right)
        else:
            queue.append(None)
    while out and out[-1] is None:
        out.pop()
    return out


def _serialize_value(val, type_name):
    if val is None:
        if type_name in ("ListNode", "TreeNode"):
            return []
        return None
    if type_name == "ListNode":
        if ListNode is None or not isinstance(val, ListNode):
            raise ValueError(f"Expected ListNode return value, got {type(val).__name__}")
        return _serialize_list_node(val)
    if type_name == "TreeNode":
        if TreeNode is None or not isinstance(val, TreeNode):
            raise ValueError(f"Expected TreeNode return value, got {type(val).__name__}")
        return _serialize_tree_node(val)
    if isinstance(val, bool):
        return val
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        if math.isnan(val):
            return "__LEETX_NAN__"
        if math.isinf(val):
            return "__LEETX_INF__" if val > 0 else "__LEETX_NEG_INF__"
        return val
    if isinstance(val, str):
        return val
    if isinstance(val, list):
        if type_name == "List<List<Integer>>":
            elem_type = "List<Integer>"
        elif type_name == "List<List<String>>":
            elem_type = "List<String>"
        elif type_name == "int[][]":
            elem_type = "int[]"
        elif type_name == "String[][]":
            elem_type = "String[]"
        elif type_name == "char[][]":
            elem_type = "char[]"
        elif type_name in ("List<Integer>", "int[]", "long[]"):
            elem_type = "int"
        elif type_name == "double[]":
            elem_type = "double"
        elif type_name == "boolean[]":
            elem_type = "boolean"
        else:
            elem_type = "String"
        return [_serialize_value(item, elem_type) for item in val]
    raise ValueError(f"Unsupported return runtime value: {type(val).__name__}")


def _bound_user_stdout(text):
    if not text:
        return ""
    if len(text) <= MAX_USER_STDOUT_CHARS:
        return text
    return text[:MAX_USER_STDOUT_CHARS] + "\\n... [truncated]"


def _emit_result(real_out, prefix, case_id, ok, actual, error_kind, error_message, duration_ms, user_stdout):
    payload = {
        "caseId": case_id,
        "ok": ok,
        "durationMs": round(duration_ms, 3),
        "userStdout": _bound_user_stdout(user_stdout),
    }
    if ok:
        payload["actual"] = actual
    else:
        payload["errorKind"] = error_kind or "runtime"
        payload["errorMessage"] = error_message or "Execution failed"
    real_out.write(prefix + json.dumps(payload, separators=(",", ":"), allow_nan=False) + "\\n")
    real_out.flush()


def _load_types_module():
    global ListNode, TreeNode
    if not (USES_LIST_NODE or USES_TREE_NODE):
        return
    types_path = os.path.join(SRC_DIR, ${JSON.stringify(PYTHON_TYPES_FILE_NAME)})
    spec = importlib.util.spec_from_file_location("leetx_types", types_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {types_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["leetx_types"] = mod
    spec.loader.exec_module(mod)
    if USES_LIST_NODE:
        ListNode = getattr(mod, "ListNode", None)
    if USES_TREE_NODE:
        TreeNode = getattr(mod, "TreeNode", None)


def _load_solution_module():
    sol_path = os.path.join(SRC_DIR, SOLUTION_FILE_NAME)
    spec = importlib.util.spec_from_file_location("leetx_user_solution", sol_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load solution module at {sol_path}")
    user_mod = importlib.util.module_from_spec(spec)
    # Inject standard LeetCode helper types into module globals before executing user code.
    if USES_LIST_NODE and ListNode is not None:
        user_mod.__dict__.setdefault("ListNode", ListNode)
    if USES_TREE_NODE and TreeNode is not None:
        user_mod.__dict__.setdefault("TreeNode", TreeNode)
    sys.modules["leetx_user_solution"] = user_mod
    spec.loader.exec_module(user_mod)
    return user_mod


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: ${PYTHON_HARNESS_FILE_NAME} <nonce> <case-json-file>\\n")
        sys.exit(2)

    # Per-run random nonce prevents accidental collisions with normal stdout, not forgery by malicious user code.
    nonce = sys.argv[1]
    case_file = sys.argv[2]
    start_prefix = f"@@LEETX_{nonce}_START@@"
    result_prefix = f"@@LEETX_{nonce}_RESULT@@"

    case_id = "unknown"
    real_out = sys.stdout
    user_out_buf = io.StringIO()
    start_perf = time.perf_counter()

    try:
        with open(case_file, "r", encoding="utf-8") as f:
            root = json.load(f)
        if not isinstance(root, dict):
            raise ValueError("Case payload must be a JSON object.")
        raw_case_id = root.get("caseId")
        if not isinstance(raw_case_id, str):
            raise ValueError("Missing string field 'caseId'.")
        case_id = raw_case_id

        raw_args = root.get("args")
        if not isinstance(raw_args, list):
            raise ValueError("Missing array field 'args'.")
        if len(raw_args) != len(PARAM_TYPE_NAMES):
            raise ValueError(f"Expected {len(PARAM_TYPE_NAMES)} argument(s), got {len(raw_args)}.")

        _load_types_module()
        converted_args = [_convert_arg(raw_args[i], PARAM_TYPE_NAMES[i], i) for i in range(len(PARAM_TYPE_NAMES))]

        try:
            user_mod = _load_solution_module()
        except SyntaxError as syn_err:
            duration_ms = (time.perf_counter() - start_perf) * 1000.0
            if syn_err.lineno is not None:
                detail = f"{SOLUTION_FILE_NAME}:{syn_err.lineno}: {type(syn_err).__name__}: {syn_err.msg}"
            else:
                detail = f"{SOLUTION_FILE_NAME}: {type(syn_err).__name__}: {syn_err.msg}"
            _emit_result(real_out, result_prefix, case_id, False, None, "compile", detail, duration_ms, "")
            return

        sol_cls = getattr(user_mod, "Solution", None)
        if not isinstance(sol_cls, type):
            _emit_result(
                real_out,
                result_prefix,
                case_id,
                False,
                None,
                "runtime",
                "Python solution file must define class Solution.",
                0.0,
                "",
            )
            return

        instance = sol_cls()
        target_method = getattr(instance, METHOD_NAME, None)
        if target_method is None or not callable(target_method):
            _emit_result(
                real_out,
                result_prefix,
                case_id,
                False,
                None,
                "runtime",
                f"Solution.{METHOD_NAME}({PARAM_TYPE_DISPLAY}) not found",
                0.0,
                "",
            )
            return

        real_out.write(start_prefix + json.dumps({"caseId": case_id}, separators=(",", ":")) + "\\n")
        real_out.flush()

        start_perf = time.perf_counter()
        sys.stdout = user_out_buf
        try:
            return_value = target_method(*converted_args)
        finally:
            sys.stdout = real_out
        duration_ms = (time.perf_counter() - start_perf) * 1000.0

        actual_value = converted_args[MUTATED_PARAM_INDEX] if MUTATED_PARAM_INDEX >= 0 else return_value
        serialized_actual = _serialize_value(actual_value, EFFECTIVE_RETURN_TYPE_NAME)
        _emit_result(
            real_out,
            result_prefix,
            case_id,
            True,
            serialized_actual,
            None,
            None,
            duration_ms,
            user_out_buf.getvalue(),
        )
    except (SystemExit, KeyboardInterrupt):
        sys.stdout = real_out
        raise
    except Exception as exc:
        sys.stdout = real_out
        duration_ms = (time.perf_counter() - start_perf) * 1000.0
        msg = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
        _emit_result(
            real_out,
            result_prefix,
            case_id,
            False,
            None,
            "runtime",
            msg,
            duration_ms,
            user_out_buf.getvalue(),
        )


if __name__ == "__main__":
    main()
`;
}
