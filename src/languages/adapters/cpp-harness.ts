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

export const CPP_SUPPORTED_PARAM_TYPES = SUPPORTED_PARAM_TYPES;
export const CPP_SUPPORTED_TYPES = SUPPORTED_SIGNATURE_TYPES;

export type CppSupportedParamType = SupportedParamType;
export type CppSupportedType = SupportedSignatureType;
export type ValidatedCppSignature = ValidatedSignature;

export function formatSupportedCppTypes(): string {
  return formatSupportedTypes();
}

export const CPP_HARNESS_FILE_NAME = 'leetx_harness.cpp';
export const CPP_TYPES_FILE_NAME = 'leetx_types.h';

export const CPP_KEYWORDS = new Set([
  'alignas', 'alignof', 'and', 'and_eq', 'asm', 'auto', 'bitand', 'bitor', 'bool', 'break',
  'case', 'catch', 'char', 'char8_t', 'char16_t', 'char32_t', 'class', 'compl', 'concept',
  'const', 'consteval', 'constexpr', 'constinit', 'const_cast', 'continue', 'co_await',
  'co_return', 'co_yield', 'decltype', 'default', 'delete', 'do', 'double', 'dynamic_cast',
  'else', 'enum', 'explicit', 'export', 'extern', 'false', 'float', 'for', 'friend', 'goto',
  'if', 'inline', 'int', 'long', 'mutable', 'namespace', 'new', 'noexcept', 'not', 'not_eq',
  'nullptr', 'operator', 'or', 'or_eq', 'private', 'protected', 'public', 'register',
  'reinterpret_cast', 'requires', 'return', 'short', 'signed', 'sizeof', 'static',
  'static_assert', 'static_cast', 'struct', 'switch', 'template', 'this', 'thread_local',
  'throw', 'true', 'try', 'typedef', 'typeid', 'typename', 'union', 'unsigned', 'using',
  'virtual', 'void', 'volatile', 'wchar_t', 'while', 'xor', 'xor_eq',
]);

interface CppTypeMapping {
  readonly returnType: string;
  readonly paramDeclType: string;
  readonly declvalType: string;
  readonly storageType: string;
}

const CPP_TYPE_MAP: Record<SupportedSignatureType, CppTypeMapping> = {
  int: {
    returnType: 'int',
    paramDeclType: 'int',
    declvalType: 'int',
    storageType: 'int',
  },
  long: {
    returnType: 'long long',
    paramDeclType: 'long long',
    declvalType: 'long long',
    storageType: 'long long',
  },
  double: {
    returnType: 'double',
    paramDeclType: 'double',
    declvalType: 'double',
    storageType: 'double',
  },
  boolean: {
    returnType: 'bool',
    paramDeclType: 'bool',
    declvalType: 'bool',
    storageType: 'bool',
  },
  char: {
    returnType: 'char',
    paramDeclType: 'char',
    declvalType: 'char',
    storageType: 'char',
  },
  String: {
    returnType: 'std::string',
    paramDeclType: 'std::string',
    declvalType: 'std::string&',
    storageType: 'std::string',
  },
  'int[]': {
    returnType: 'std::vector<int>',
    paramDeclType: 'std::vector<int>&',
    declvalType: 'std::vector<int>&',
    storageType: 'std::vector<int>',
  },
  'long[]': {
    returnType: 'std::vector<long long>',
    paramDeclType: 'std::vector<long long>&',
    declvalType: 'std::vector<long long>&',
    storageType: 'std::vector<long long>',
  },
  'double[]': {
    returnType: 'std::vector<double>',
    paramDeclType: 'std::vector<double>&',
    declvalType: 'std::vector<double>&',
    storageType: 'std::vector<double>',
  },
  'boolean[]': {
    returnType: 'std::vector<bool>',
    paramDeclType: 'std::vector<bool>&',
    declvalType: 'std::vector<bool>&',
    storageType: 'std::vector<bool>',
  },
  'char[]': {
    returnType: 'std::vector<char>',
    paramDeclType: 'std::vector<char>&',
    declvalType: 'std::vector<char>&',
    storageType: 'std::vector<char>',
  },
  'String[]': {
    returnType: 'std::vector<std::string>',
    paramDeclType: 'std::vector<std::string>&',
    declvalType: 'std::vector<std::string>&',
    storageType: 'std::vector<std::string>',
  },
  'int[][]': {
    returnType: 'std::vector<std::vector<int>>',
    paramDeclType: 'std::vector<std::vector<int>>&',
    declvalType: 'std::vector<std::vector<int>>&',
    storageType: 'std::vector<std::vector<int>>',
  },
  'String[][]': {
    returnType: 'std::vector<std::vector<std::string>>',
    paramDeclType: 'std::vector<std::vector<std::string>>&',
    declvalType: 'std::vector<std::vector<std::string>>&',
    storageType: 'std::vector<std::vector<std::string>>',
  },
  'char[][]': {
    returnType: 'std::vector<std::vector<char>>',
    paramDeclType: 'std::vector<std::vector<char>>&',
    declvalType: 'std::vector<std::vector<char>>&',
    storageType: 'std::vector<std::vector<char>>',
  },
  'List<Integer>': {
    returnType: 'std::vector<int>',
    paramDeclType: 'std::vector<int>&',
    declvalType: 'std::vector<int>&',
    storageType: 'std::vector<int>',
  },
  'List<String>': {
    returnType: 'std::vector<std::string>',
    paramDeclType: 'std::vector<std::string>&',
    declvalType: 'std::vector<std::string>&',
    storageType: 'std::vector<std::string>',
  },
  'List<List<Integer>>': {
    returnType: 'std::vector<std::vector<int>>',
    paramDeclType: 'std::vector<std::vector<int>>&',
    declvalType: 'std::vector<std::vector<int>>&',
    storageType: 'std::vector<std::vector<int>>',
  },
  'List<List<String>>': {
    returnType: 'std::vector<std::vector<std::string>>',
    paramDeclType: 'std::vector<std::vector<std::string>>&',
    declvalType: 'std::vector<std::vector<std::string>>&',
    storageType: 'std::vector<std::vector<std::string>>',
  },
  ListNode: {
    returnType: 'ListNode*',
    paramDeclType: 'ListNode*',
    declvalType: 'ListNode*',
    storageType: 'ListNode*',
  },
  TreeNode: {
    returnType: 'TreeNode*',
    paramDeclType: 'TreeNode*',
    declvalType: 'TreeNode*',
    storageType: 'TreeNode*',
  },
  void: {
    returnType: 'void',
    paramDeclType: 'void',
    declvalType: 'void',
    storageType: 'void',
  },
};

export function getCppReturnType(type: SupportedSignatureType): string {
  return CPP_TYPE_MAP[type].returnType;
}

export function getCppParamDeclType(type: SupportedParamType): string {
  return CPP_TYPE_MAP[type].paramDeclType;
}

export function validateCppIdentifier(name: string, label: string): string {
  return validateLanguageIdentifier(name, label, CPP_KEYWORDS, 'C++');
}

export function validateCppSignature(signature: ProblemSignature): ValidatedCppSignature {
  return validateWhitelistedSignature(signature, {
    languageLabel: 'C++',
    keywords: CPP_KEYWORDS,
    validateParamNames: true,
  });
}

export function renderCppTypesSource(options: {
  readonly usesListNode: boolean;
  readonly usesTreeNode: boolean;
}): string {
  const parts: string[] = ['#pragma once', ''];

  if (options.usesListNode) {
    parts.push(
      'struct ListNode {',
      '    int val;',
      '    ListNode* next;',
      '    ListNode() : val(0), next(nullptr) {}',
      '    ListNode(int x) : val(x), next(nullptr) {}',
      '    ListNode(int x, ListNode* next) : val(x), next(next) {}',
      '};',
      '',
    );
  }

  if (options.usesTreeNode) {
    parts.push(
      'struct TreeNode {',
      '    int val;',
      '    TreeNode* left;',
      '    TreeNode* right;',
      '    TreeNode() : val(0), left(nullptr), right(nullptr) {}',
      '    TreeNode(int x) : val(x), left(nullptr), right(nullptr) {}',
      '    TreeNode(int x, TreeNode* left, TreeNode* right) : val(x), left(left), right(right) {}',
      '};',
      '',
    );
  }

  return parts.join('\n');
}

function assertSafeSolutionFileName(fileName: string): string {
  const base = path.basename(fileName);
  if (
    !base ||
    base !== fileName ||
    base === '.' ||
    base === '..' ||
    /[\0\r\n/\\"]/.test(base)
  ) {
    throw new LeetxError('INVALID_IDENTIFIER', `Invalid C++ entry file name "${fileName}".`);
  }
  return base;
}

export function renderCppHarnessSource(
  signature: ProblemSignature,
  solutionFileName = 'solution.cpp',
): string {
  const validated = validateCppSignature(signature);
  const safeSolutionFileName = assertSafeSolutionFileName(solutionFileName);
  const paramTypeDisplay = validated.params.map((p) => p.type).join(', ');

  const declvalArgs = validated.params
    .map((p) => `std::declval<${CPP_TYPE_MAP[p.type].declvalType}>()`)
    .join(', ');

  const argConversions = validated.params
    .map(
      (p, idx) =>
        `        ${CPP_TYPE_MAP[p.type].storageType} arg_${idx} = leetx_convert(raw_args[${idx}], leetx_tag<${CPP_TYPE_MAP[p.type].storageType}>{}, "arg[${idx}]", ${JSON.stringify(p.type)});`,
    )
    .join('\n');

  const callArgs = validated.params.map((_, idx) => `arg_${idx}`).join(', ');
  const expectedCppRetType = CPP_TYPE_MAP[validated.returnType].returnType;
  const effectiveCppRetType = CPP_TYPE_MAP[validated.effectiveReturnType].storageType;

  const invokeBlock =
    validated.returnType === 'void'
      ? `            if constexpr (!std::is_void_v<leetx_ret_t>) {
                capture.restore();
                leetx_emit_error(real_out, result_prefix, case_id, "runtime",
                    "Solution." + std::string(LEETX_METHOD_NAME) + "(" + LEETX_PARAM_DISPLAY + ") return type mismatch",
                    0.0, "");
                return;
            } else {
                sol.${validated.methodName}(${callArgs});
                auto elapsed_ms = std::chrono::duration<double, std::milli>(
                    std::chrono::steady_clock::now() - invoke_start).count();
                std::string captured = capture.finish();
                std::string actual_json = leetx_serialize_value(arg_${validated.mutatedParamIndex}, ${JSON.stringify(validated.effectiveReturnType)});
                leetx_emit_success(real_out, result_prefix, case_id, elapsed_ms, captured, actual_json);
            }`
      : `            if constexpr (std::is_void_v<leetx_ret_t> || !std::is_convertible_v<leetx_ret_t, ${expectedCppRetType}>) {
                capture.restore();
                leetx_emit_error(real_out, result_prefix, case_id, "runtime",
                    "Solution." + std::string(LEETX_METHOD_NAME) + "(" + LEETX_PARAM_DISPLAY + ") return type mismatch",
                    0.0, "");
                return;
            } else {
                ${effectiveCppRetType} ret_val = sol.${validated.methodName}(${callArgs});
                auto elapsed_ms = std::chrono::duration<double, std::milli>(
                    std::chrono::steady_clock::now() - invoke_start).count();
                std::string captured = capture.finish();
                std::string actual_json = leetx_serialize_value(ret_val, ${JSON.stringify(validated.effectiveReturnType)});
                leetx_emit_success(real_out, result_prefix, case_id, elapsed_ms, captured, actual_json);
            }`;

  const typesInclude =
    validated.usesListNode || validated.usesTreeNode
      ? `#include ${JSON.stringify(CPP_TYPES_FILE_NAME)}\n`
      : '';

  return `#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <fstream>
#include <iostream>
#include <limits>
#include <sstream>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>
#ifndef _WIN32
#include <unistd.h>
#endif

${typesInclude}using namespace std;

// Note: short-lived per-case harness process; heap nodes allocated for ListNode/TreeNode
// are reclaimed on process exit rather than freed individually so user pointer mutations never double-free.
#include ${JSON.stringify(safeSolutionFileName)}

namespace {

static constexpr const char* LEETX_METHOD_NAME = ${JSON.stringify(validated.methodName)};
static constexpr const char* LEETX_PARAM_DISPLAY = ${JSON.stringify(paramTypeDisplay)};
static constexpr size_t LEETX_PARAM_COUNT = ${validated.params.length};
static constexpr size_t MAX_USER_STDOUT_BYTES = 65536;

template <typename T>
struct leetx_tag {};

template <typename T, typename = void>
struct leetx_has_target_method : std::false_type {};

template <typename T>
struct leetx_has_target_method<
    T,
    std::void_t<decltype(std::declval<T&>().${validated.methodName}(${declvalArgs}))>
> : std::true_type {};

struct JsonValue {
    enum Kind { JNull, JBool, JNumber, JString, JArray, JObject };
    Kind kind = JNull;
    bool bool_val = false;
    std::string num_raw;
    bool is_decimal = false;
    std::string str_val;
    std::vector<JsonValue> arr_val;
    std::vector<std::pair<std::string, JsonValue>> obj_val;

    const JsonValue* find(const std::string& key) const {
        for (const auto& kv : obj_val) {
            if (kv.first == key) {
                return &kv.second;
            }
        }
        return nullptr;
    }
};

class JsonParser {
public:
    explicit JsonParser(std::string input) : input_(std::move(input)) {}

    JsonValue parse() {
        JsonValue val = read_value();
        skip_ws();
        if (pos_ != input_.size()) {
            throw error(std::string("Unexpected trailing character '") + input_[pos_] + "'");
        }
        return val;
    }

private:
    std::string input_;
    size_t pos_ = 0;

    std::runtime_error error(const std::string& msg) const {
        return std::runtime_error("Malformed JSON at position " + std::to_string(pos_) + ": " + msg);
    }

    void skip_ws() {
        while (pos_ < input_.size()) {
            char c = input_[pos_];
            if (c == ' ' || c == '\\t' || c == '\\n' || c == '\\r') {
                pos_++;
            } else {
                break;
            }
        }
    }

    JsonValue read_value() {
        skip_ws();
        if (pos_ >= input_.size()) {
            throw error("Unexpected end of JSON input");
        }
        char c = input_[pos_];
        if (c == '"') return read_string_val();
        if (c == '[') return read_array();
        if (c == '{') return read_object();
        if (c == 't') return read_literal("true", true);
        if (c == 'f') return read_literal("false", false);
        if (c == 'n') return read_null();
        if (c == '-' || (c >= '0' && c <= '9')) return read_number();
        throw error(std::string("Unexpected character '") + c + "'");
    }

    JsonValue read_literal(const char* lit, bool bval) {
        size_t len = std::char_traits<char>::length(lit);
        if (input_.compare(pos_, len, lit) != 0) {
            throw error(std::string("Expected '") + lit + "'");
        }
        pos_ += len;
        JsonValue v;
        v.kind = JsonValue::JBool;
        v.bool_val = bval;
        return v;
    }

    JsonValue read_null() {
        if (input_.compare(pos_, 4, "null") != 0) {
            throw error("Expected 'null'");
        }
        pos_ += 4;
        JsonValue v;
        v.kind = JsonValue::JNull;
        return v;
    }

    static void append_utf8(std::string& out, uint32_t cp) {
        if (cp <= 0x7F) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }

    uint32_t read_hex4() {
        if (pos_ + 4 > input_.size()) {
            throw error("Incomplete unicode escape");
        }
        uint32_t val = 0;
        for (int i = 0; i < 4; i++) {
            char c = input_[pos_++];
            val <<= 4;
            if (c >= '0' && c <= '9') val |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') val |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') val |= static_cast<uint32_t>(c - 'A' + 10);
            else throw error("Invalid hex escape digit");
        }
        return val;
    }

    std::string read_string() {
        pos_++; // opening quote
        std::string out;
        while (pos_ < input_.size()) {
            char c = input_[pos_++];
            if (c == '"') {
                return out;
            }
            if (c == '\\\\') {
                if (pos_ >= input_.size()) {
                    throw error("Unterminated escape");
                }
                char esc = input_[pos_++];
                switch (esc) {
                    case '"': out.push_back('"'); break;
                    case '\\\\': out.push_back('\\\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\\b'); break;
                    case 'f': out.push_back('\\f'); break;
                    case 'n': out.push_back('\\n'); break;
                    case 'r': out.push_back('\\r'); break;
                    case 't': out.push_back('\\t'); break;
                    case 'u': {
                        uint32_t cp = read_hex4();
                        if (cp >= 0xD800 && cp <= 0xDBFF && pos_ + 2 <= input_.size() &&
                            input_[pos_] == '\\\\' && input_[pos_ + 1] == 'u') {
                            size_t saved = pos_;
                            pos_ += 2;
                            uint32_t low = read_hex4();
                            if (low >= 0xDC00 && low <= 0xDFFF) {
                                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                            } else {
                                pos_ = saved;
                            }
                        }
                        append_utf8(out, cp);
                        break;
                    }
                    default:
                        throw error(std::string("Invalid escape \\\\") + esc);
                }
            } else if (static_cast<unsigned char>(c) < 0x20) {
                throw error("Unescaped control character in string");
            } else {
                out.push_back(c);
            }
        }
        throw error("Unterminated JSON string");
    }

    JsonValue read_string_val() {
        JsonValue v;
        v.kind = JsonValue::JString;
        v.str_val = read_string();
        return v;
    }

    JsonValue read_number() {
        size_t start = pos_;
        bool is_dec = false;
        if (input_[pos_] == '-') pos_++;
        if (pos_ >= input_.size()) throw error("Invalid number");
        if (input_[pos_] == '0') {
            pos_++;
        } else if (input_[pos_] >= '1' && input_[pos_] <= '9') {
            while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') pos_++;
        } else {
            throw error("Invalid number");
        }
        if (pos_ < input_.size() && input_[pos_] == '.') {
            is_dec = true;
            pos_++;
            if (pos_ >= input_.size() || input_[pos_] < '0' || input_[pos_] > '9') {
                throw error("Invalid decimal fraction");
            }
            while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') pos_++;
        }
        if (pos_ < input_.size() && (input_[pos_] == 'e' || input_[pos_] == 'E')) {
            is_dec = true;
            pos_++;
            if (pos_ < input_.size() && (input_[pos_] == '+' || input_[pos_] == '-')) pos_++;
            if (pos_ >= input_.size() || input_[pos_] < '0' || input_[pos_] > '9') {
                throw error("Invalid exponent");
            }
            while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') pos_++;
        }
        JsonValue v;
        v.kind = JsonValue::JNumber;
        v.num_raw = input_.substr(start, pos_ - start);
        v.is_decimal = is_dec;
        return v;
    }

    JsonValue read_array() {
        pos_++; // '['
        JsonValue v;
        v.kind = JsonValue::JArray;
        skip_ws();
        if (pos_ < input_.size() && input_[pos_] == ']') {
            pos_++;
            return v;
        }
        while (true) {
            v.arr_val.push_back(read_value());
            skip_ws();
            if (pos_ >= input_.size()) throw error("Unterminated array");
            char c = input_[pos_++];
            if (c == ']') break;
            if (c != ',') throw error("Expected ',' or ']' in array");
        }
        return v;
    }

    JsonValue read_object() {
        pos_++; // '{'
        JsonValue v;
        v.kind = JsonValue::JObject;
        skip_ws();
        if (pos_ < input_.size() && input_[pos_] == '}') {
            pos_++;
            return v;
        }
        while (true) {
            skip_ws();
            if (pos_ >= input_.size() || input_[pos_] != '"') {
                throw error("Expected string key in object");
            }
            std::string key = read_string();
            skip_ws();
            if (pos_ >= input_.size() || input_[pos_] != ':') {
                throw error("Expected ':' after object key");
            }
            pos_++;
            v.obj_val.emplace_back(std::move(key), read_value());
            skip_ws();
            if (pos_ >= input_.size()) throw error("Unterminated object");
            char c = input_[pos_++];
            if (c == '}') break;
            if (c != ',') throw error("Expected ',' or '}' in object");
        }
        return v;
    }
};

std::string json_escape(const std::string& s) {
    std::string out = "\\"";
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\\\\""; break;
            case '\\\\': out += "\\\\\\\\"; break;
            case '\\b': out += "\\\\b"; break;
            case '\\f': out += "\\\\f"; break;
            case '\\n': out += "\\\\n"; break;
            case '\\r': out += "\\\\r"; break;
            case '\\t': out += "\\\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[7];
                    std::snprintf(buf, sizeof(buf), "\\\\u%04x", static_cast<unsigned int>(c));
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    out.push_back('"');
    return out;
}

int to_int_val(const JsonValue& v, const std::string& label) {
    if (v.kind != JsonValue::JNumber) {
        throw std::invalid_argument("Expected integer for " + label + ".");
    }
    if (v.is_decimal) {
        throw std::invalid_argument("Expected integer (not decimal) for " + label + ": " + v.num_raw);
    }
    try {
        size_t idx = 0;
        long long parsed = std::stoll(v.num_raw, &idx, 10);
        if (idx != v.num_raw.size() || parsed < -2147483648LL || parsed > 2147483647LL) {
            throw std::invalid_argument("Integer out of 32-bit range for " + label + ": " + v.num_raw);
        }
        return static_cast<int>(parsed);
    } catch (const std::invalid_argument&) {
        throw;
    } catch (...) {
        throw std::invalid_argument("Integer out of 32-bit range for " + label + ": " + v.num_raw);
    }
}

long long to_long_val(const JsonValue& v, const std::string& label) {
    if (v.kind != JsonValue::JNumber) {
        throw std::invalid_argument("Expected long integer for " + label + ".");
    }
    if (v.is_decimal) {
        throw std::invalid_argument("Expected integer (not decimal) for " + label + ": " + v.num_raw);
    }
    try {
        size_t idx = 0;
        long long parsed = std::stoll(v.num_raw, &idx, 10);
        if (idx != v.num_raw.size()) {
            throw std::invalid_argument("Invalid long integer for " + label + ": " + v.num_raw);
        }
        return parsed;
    } catch (const std::invalid_argument&) {
        throw;
    } catch (...) {
        throw std::invalid_argument("Long integer out of 64-bit range for " + label + ": " + v.num_raw);
    }
}

double to_double_val(const JsonValue& v, const std::string& label) {
    if (v.kind == JsonValue::JString) {
        if (v.str_val == "__LEETX_NAN__") return std::numeric_limits<double>::quiet_NaN();
        if (v.str_val == "__LEETX_INF__") return std::numeric_limits<double>::infinity();
        if (v.str_val == "__LEETX_NEG_INF__") return -std::numeric_limits<double>::infinity();
    }
    if (v.kind != JsonValue::JNumber) {
        throw std::invalid_argument("Expected number for " + label + ".");
    }
    try {
        size_t idx = 0;
        double d = std::stod(v.num_raw, &idx);
        if (idx != v.num_raw.size()) {
            throw std::invalid_argument("Invalid double for " + label + ": " + v.num_raw);
        }
        return d;
    } catch (const std::invalid_argument&) {
        throw;
    } catch (...) {
        throw std::invalid_argument("Invalid double for " + label + ": " + v.num_raw);
    }
}

bool to_bool_val(const JsonValue& v, const std::string& label) {
    if (v.kind != JsonValue::JBool) {
        throw std::invalid_argument("Expected boolean for " + label + ".");
    }
    return v.bool_val;
}

char to_char_val(const JsonValue& v, const std::string& label) {
    if (v.kind != JsonValue::JString || v.str_val.size() != 1) {
        throw std::invalid_argument("Expected 1-character string for char " + label + ".");
    }
    return v.str_val[0];
}

std::string to_string_val(const JsonValue& v, const std::string& label) {
    if (v.kind == JsonValue::JNull) return "";
    if (v.kind != JsonValue::JString) {
        throw std::invalid_argument("Expected String for " + label + ".");
    }
    return v.str_val;
}

int leetx_convert(const JsonValue& v, leetx_tag<int>, const std::string& label, const std::string&) {
    return to_int_val(v, label);
}

long long leetx_convert(const JsonValue& v, leetx_tag<long long>, const std::string& label, const std::string&) {
    return to_long_val(v, label);
}

double leetx_convert(const JsonValue& v, leetx_tag<double>, const std::string& label, const std::string&) {
    return to_double_val(v, label);
}

bool leetx_convert(const JsonValue& v, leetx_tag<bool>, const std::string& label, const std::string&) {
    return to_bool_val(v, label);
}

char leetx_convert(const JsonValue& v, leetx_tag<char>, const std::string& label, const std::string&) {
    return to_char_val(v, label);
}

std::string leetx_convert(const JsonValue& v, leetx_tag<std::string>, const std::string& label, const std::string&) {
    return to_string_val(v, label);
}

template <typename T>
std::vector<T> leetx_convert(const JsonValue& v, leetx_tag<std::vector<T>>, const std::string& label, const std::string& type_desc) {
    if (v.kind == JsonValue::JNull) return {};
    if (v.kind != JsonValue::JArray) {
        throw std::invalid_argument("Expected array for " + type_desc + " " + label + ".");
    }
    std::vector<T> out;
    out.reserve(v.arr_val.size());
    for (size_t i = 0; i < v.arr_val.size(); i++) {
        out.push_back(leetx_convert(v.arr_val[i], leetx_tag<T>{}, label + "[" + std::to_string(i) + "]", type_desc));
    }
    return out;
}

${
  validated.usesListNode
    ? `ListNode* leetx_convert(const JsonValue& v, leetx_tag<ListNode*>, const std::string& label, const std::string&) {
    if (v.kind == JsonValue::JNull) return nullptr;
    if (v.kind != JsonValue::JArray) {
        throw std::invalid_argument("Expected array for ListNode " + label + ".");
    }
    ListNode dummy(0);
    ListNode* tail = &dummy;
    for (size_t i = 0; i < v.arr_val.size(); i++) {
        tail->next = new ListNode(to_int_val(v.arr_val[i], label + "[" + std::to_string(i) + "]"));
        tail = tail->next;
    }
    return dummy.next;
}

std::string serialize_list_node(const ListNode* head) {
    std::unordered_set<const ListNode*> visited;
    std::string out = "[";
    const ListNode* cur = head;
    bool first = true;
    while (cur != nullptr) {
        if (!visited.insert(cur).second) {
            throw std::runtime_error("Cycle detected while serializing ListNode output");
        }
        if (!first) out.push_back(',');
        first = false;
        out += std::to_string(cur->val);
        cur = cur->next;
    }
    out.push_back(']');
    return out;
}`
    : ''
}

${
  validated.usesTreeNode
    ? `TreeNode* leetx_convert(const JsonValue& v, leetx_tag<TreeNode*>, const std::string& label, const std::string&) {
    if (v.kind == JsonValue::JNull) return nullptr;
    if (v.kind != JsonValue::JArray) {
        throw std::invalid_argument("Expected array for TreeNode " + label + ".");
    }
    if (v.arr_val.empty()) return nullptr;
    if (v.arr_val[0].kind == JsonValue::JNull) {
        if (v.arr_val.size() > 1) {
            throw std::invalid_argument("Malformed TreeNode array for " + label + ": non-empty nodes under null root.");
        }
        return nullptr;
    }
    TreeNode* root = new TreeNode(to_int_val(v.arr_val[0], label + "[0]"));
    std::deque<TreeNode*> q;
    q.push_back(root);
    size_t i = 1;
    while (!q.empty() && i < v.arr_val.size()) {
        TreeNode* node = q.front();
        q.pop_front();
        if (i < v.arr_val.size()) {
            const JsonValue& left_v = v.arr_val[i++];
            if (left_v.kind != JsonValue::JNull) {
                node->left = new TreeNode(to_int_val(left_v, label + "[" + std::to_string(i - 1) + "]"));
                q.push_back(node->left);
            }
        }
        if (i < v.arr_val.size()) {
            const JsonValue& right_v = v.arr_val[i++];
            if (right_v.kind != JsonValue::JNull) {
                node->right = new TreeNode(to_int_val(right_v, label + "[" + std::to_string(i - 1) + "]"));
                q.push_back(node->right);
            }
        }
    }
    if (i < v.arr_val.size()) {
        throw std::invalid_argument("Malformed TreeNode array for " + label + ": unreachable trailing nodes.");
    }
    return root;
}

std::string serialize_tree_node(const TreeNode* root) {
    if (root == nullptr) return "[]";
    std::unordered_set<const TreeNode*> visited;
    visited.insert(root);
    std::vector<std::pair<bool, int>> out;
    std::deque<const TreeNode*> q;
    q.push_back(root);
    while (!q.empty()) {
        const TreeNode* node = q.front();
        q.pop_front();
        if (node == nullptr) {
            out.emplace_back(false, 0);
            continue;
        }
        out.emplace_back(true, node->val);
        if (node->left != nullptr) {
            if (!visited.insert(node->left).second) {
                throw std::runtime_error("Cycle detected while serializing TreeNode output");
            }
            q.push_back(node->left);
        } else {
            q.push_back(nullptr);
        }
        if (node->right != nullptr) {
            if (!visited.insert(node->right).second) {
                throw std::runtime_error("Cycle detected while serializing TreeNode output");
            }
            q.push_back(node->right);
        } else {
            q.push_back(nullptr);
        }
    }
    size_t end = out.size();
    while (end > 0 && !out[end - 1].first) {
        end--;
    }
    std::string sb = "[";
    for (size_t i = 0; i < end; i++) {
        if (i > 0) sb.push_back(',');
        sb += out[i].first ? std::to_string(out[i].second) : "null";
    }
    sb.push_back(']');
    return sb;
}`
    : ''
}

std::string leetx_serialize_value(int v, const std::string&) { return std::to_string(v); }
std::string leetx_serialize_value(long long v, const std::string&) { return std::to_string(v); }
std::string leetx_serialize_value(bool v, const std::string&) { return v ? "true" : "false"; }
std::string leetx_serialize_value(char v, const std::string&) { return json_escape(std::string(1, v)); }
std::string leetx_serialize_value(const std::string& v, const std::string&) { return json_escape(v); }

std::string leetx_serialize_value(double v, const std::string&) {
    if (std::isnan(v)) return json_escape("__LEETX_NAN__");
    if (std::isinf(v)) return json_escape(v > 0 ? "__LEETX_INF__" : "__LEETX_NEG_INF__");
    std::ostringstream oss;
    oss << v;
    return oss.str();
}

std::string leetx_serialize_value(const std::vector<bool>& vec, const std::string&) {
    std::string sb = "[";
    for (size_t i = 0; i < vec.size(); i++) {
        if (i > 0) sb.push_back(',');
        sb += (vec[i] ? "true" : "false");
    }
    sb.push_back(']');
    return sb;
}

template <typename T>
std::string leetx_serialize_value(const std::vector<T>& vec, const std::string& elem_desc) {
    std::string sb = "[";
    for (size_t i = 0; i < vec.size(); i++) {
        if (i > 0) sb.push_back(',');
        sb += leetx_serialize_value(vec[i], elem_desc);
    }
    sb.push_back(']');
    return sb;
}

${
  validated.usesListNode
    ? `std::string leetx_serialize_value(const ListNode* head, const std::string&) { return serialize_list_node(head); }`
    : ''
}
${
  validated.usesTreeNode
    ? `std::string leetx_serialize_value(const TreeNode* root, const std::string&) { return serialize_tree_node(root); }`
    : ''
}

std::string bound_user_stdout(const std::string& text) {
    if (text.size() <= MAX_USER_STDOUT_BYTES) return text;
    return text.substr(0, MAX_USER_STDOUT_BYTES) + "\\n... [truncated]";
}

void leetx_emit_error(
    std::FILE* real_out,
    const std::string& prefix,
    const std::string& case_id,
    const std::string& error_kind,
    const std::string& error_msg,
    double duration_ms,
    const std::string& user_stdout
) {
    double rounded = std::round(duration_ms * 1000.0) / 1000.0;
    std::ostringstream sb;
    sb << prefix
       << "{\\"caseId\\":" << json_escape(case_id)
       << ",\\"ok\\":false"
       << ",\\"durationMs\\":" << rounded
       << ",\\"userStdout\\":" << json_escape(bound_user_stdout(user_stdout))
       << ",\\"errorKind\\":" << json_escape(error_kind)
       << ",\\"errorMessage\\":" << json_escape(error_msg)
       << "}\\n";
    std::string line = sb.str();
    std::fwrite(line.data(), 1, line.size(), real_out);
    std::fflush(real_out);
}

void leetx_emit_success(
    std::FILE* real_out,
    const std::string& prefix,
    const std::string& case_id,
    double duration_ms,
    const std::string& user_stdout,
    const std::string& actual_json
) {
    double rounded = std::round(duration_ms * 1000.0) / 1000.0;
    std::ostringstream sb;
    sb << prefix
       << "{\\"caseId\\":" << json_escape(case_id)
       << ",\\"ok\\":true"
       << ",\\"durationMs\\":" << rounded
       << ",\\"userStdout\\":" << json_escape(bound_user_stdout(user_stdout))
       << ",\\"actual\\":" << actual_json
       << "}\\n";
    std::string line = sb.str();
    std::fwrite(line.data(), 1, line.size(), real_out);
    std::fflush(real_out);
}

class StdoutCaptureGuard {
public:
    StdoutCaptureGuard() {
        std::cout.flush();
        std::fflush(stdout);
        old_cout_ = std::cout.rdbuf(cout_buf_.rdbuf());
#ifndef _WIN32
        saved_stdout_fd_ = ::dup(STDOUT_FILENO);
        cap_file_ = std::tmpfile();
        if (saved_stdout_fd_ >= 0 && cap_file_ != nullptr) {
            if (::dup2(::fileno(cap_file_), STDOUT_FILENO) >= 0) {
                fd_redirected_ = true;
            }
        }
#endif
    }

    ~StdoutCaptureGuard() {
        restore();
    }

    StdoutCaptureGuard(const StdoutCaptureGuard&) = delete;
    StdoutCaptureGuard& operator=(const StdoutCaptureGuard&) = delete;

    void restore() {
        if (old_cout_ != nullptr) {
            std::cout.flush();
            std::cout.rdbuf(old_cout_);
            old_cout_ = nullptr;
        }
#ifndef _WIN32
        if (fd_redirected_) {
            std::fflush(stdout);
            ::dup2(saved_stdout_fd_, STDOUT_FILENO);
            ::close(saved_stdout_fd_);
            saved_stdout_fd_ = -1;
            fd_redirected_ = false;
        } else if (saved_stdout_fd_ >= 0) {
            ::close(saved_stdout_fd_);
            saved_stdout_fd_ = -1;
        }
#endif
    }

    std::string finish() {
        restore();
        if (finished_) {
            return cached_captured_;
        }
        finished_ = true;
        std::string combined = cout_buf_.str();
#ifndef _WIN32
        if (cap_file_ != nullptr) {
            std::rewind(cap_file_);
            char chunk[4096];
            while (combined.size() <= MAX_USER_STDOUT_BYTES + 1) {
                size_t n = std::fread(chunk, 1, sizeof(chunk), cap_file_);
                if (n == 0) break;
                combined.append(chunk, n);
            }
            std::fclose(cap_file_);
            cap_file_ = nullptr;
        }
#endif
        cached_captured_ = bound_user_stdout(combined);
        return cached_captured_;
    }

private:
    std::ostringstream cout_buf_;
    std::streambuf* old_cout_ = nullptr;
    bool finished_ = false;
    std::string cached_captured_;
#ifndef _WIN32
    int saved_stdout_fd_ = -1;
    std::FILE* cap_file_ = nullptr;
    bool fd_redirected_ = false;
#endif
};

template <typename SolT>
void leetx_invoke_solution(
    SolT& sol,
    std::FILE* real_out,
    const std::string& start_prefix,
    const std::string& result_prefix,
    const std::string& case_id,
    const std::vector<JsonValue>& raw_args
) {
    if constexpr (!leetx_has_target_method<SolT>::value) {
        leetx_emit_error(
            real_out,
            result_prefix,
            case_id,
            "runtime",
            "Solution." + std::string(LEETX_METHOD_NAME) + "(" + LEETX_PARAM_DISPLAY + ") not found",
            0.0,
            "");
    } else {
${argConversions}

        std::string start_line = start_prefix + "{\\"caseId\\":" + json_escape(case_id) + "}\\n";
        std::fwrite(start_line.data(), 1, start_line.size(), real_out);
        std::fflush(real_out);

        using leetx_ret_t = decltype(std::declval<SolT&>().${validated.methodName}(${declvalArgs}));

        auto invoke_start = std::chrono::steady_clock::now();
        StdoutCaptureGuard capture;
        try {
${invokeBlock}
        } catch (const std::exception& exc) {
            auto elapsed_ms = std::chrono::duration<double, std::milli>(
                std::chrono::steady_clock::now() - invoke_start).count();
            std::string captured = capture.finish();
            std::string msg = std::string("std::exception: ") + (exc.what() ? exc.what() : "");
            leetx_emit_error(real_out, result_prefix, case_id, "runtime", msg, elapsed_ms, captured);
        } catch (...) {
            auto elapsed_ms = std::chrono::duration<double, std::milli>(
                std::chrono::steady_clock::now() - invoke_start).count();
            std::string captured = capture.finish();
            leetx_emit_error(real_out, result_prefix, case_id, "runtime", "Unknown C++ exception thrown", elapsed_ms, captured);
        }
    }
}

} // namespace

int main(int argc, char** argv) {
    if (argc < 3) {
        std::fprintf(stderr, "Usage: %s <nonce> <case-json-file>\\n", argv[0]);
        return 2;
    }

    // Per-run random nonce prevents accidental collisions with normal stdout, not forgery by malicious user code.
    const std::string nonce = argv[1];
    const std::string case_file = argv[2];
    const std::string start_prefix = "@@LEETX_" + nonce + "_START@@";
    const std::string result_prefix = "@@LEETX_" + nonce + "_RESULT@@";

    std::FILE* real_out = stdout;
    std::string case_id = "unknown";

    try {
        std::ifstream ifs(case_file, std::ios::binary);
        if (!ifs) {
            throw std::runtime_error("Unable to open case file: " + case_file);
        }
        std::ostringstream raw_ss;
        raw_ss << ifs.rdbuf();
        JsonValue root = JsonParser(raw_ss.str()).parse();
        if (root.kind != JsonValue::JObject) {
            throw std::invalid_argument("Case payload must be a JSON object.");
        }
        const JsonValue* raw_id = root.find("caseId");
        if (raw_id == nullptr || raw_id->kind != JsonValue::JString) {
            throw std::invalid_argument("Missing string field 'caseId'.");
        }
        case_id = raw_id->str_val;

        const JsonValue* raw_args_val = root.find("args");
        if (raw_args_val == nullptr || raw_args_val->kind != JsonValue::JArray) {
            throw std::invalid_argument("Missing array field 'args'.");
        }
        const auto& raw_args = raw_args_val->arr_val;
        if (raw_args.size() != LEETX_PARAM_COUNT) {
            throw std::invalid_argument(
                "Expected " + std::to_string(LEETX_PARAM_COUNT) + " argument(s), got " +
                std::to_string(raw_args.size()) + ".");
        }

        Solution sol;
        leetx_invoke_solution(sol, real_out, start_prefix, result_prefix, case_id, raw_args);
    } catch (const std::exception& exc) {
        leetx_emit_error(real_out, result_prefix, case_id, "runtime", exc.what() ? exc.what() : "Execution failed", 0.0, "");
    } catch (...) {
        leetx_emit_error(real_out, result_prefix, case_id, "runtime", "Unknown internal C++ harness error", 0.0, "");
    }
    return 0;
}
`;
}
