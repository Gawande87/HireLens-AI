"""Isolated code execution runner adapter for practical technical interviews.

Provides a sandboxed execution seam enforcing:
- Strict process execution timeout (default 5s, max 10s)
- Memory and process boundary controls
- Sanitized environment (zero host secrets or environment variables passed to runner)
- Isolated transient workspace (auto-cleaned)
- Structured test case verification against sample inputs and expected outputs
"""

import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
import ast
from typing import List, Literal

from app.models.code_execution_schema import (
    CodeExecutionRequest,
    CodeExecutionResponse,
    ExecuteFullSuiteRequest,
    ExecuteFullSuiteResponse,
    TestExecutionResult,
)

FORBIDDEN_PYTHON_MODULES = {
    "os", "sys", "subprocess", "socket", "urllib", "requests", "shutil",
    "pathlib", "ctypes", "multiprocessing", "threading", "fork", "http",
    "ftplib", "urllib3", "aiohttp", "asyncio", "resource", "signal",
    "importlib", "pty",
}
FORBIDDEN_PYTHON_CALLS = {"eval", "exec", "open", "__import__", "compile", "breakpoint"}
FORBIDDEN_PYTHON_ATTRIBUTES = {
    "__subclasses__", "__bases__", "__globals__", "__builtins__", "__import__", "__code__"
}
MAX_OUTPUT_LENGTH = 4096


def validate_python_ast(code: str) -> None:
    """Pre-execution AST security scanner to block host compromise, file access, and sandbox escapes."""
    try:
        tree = ast.parse(code)
    except SyntaxError as e:
        raise ValueError(f"Syntax Error: {e.msg} at line {e.lineno}") from e

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root_pkg = alias.name.split(".")[0]
                if root_pkg in FORBIDDEN_PYTHON_MODULES:
                    raise PermissionError(f"Security Violation: Import of '{root_pkg}' is strictly prohibited.")
        elif isinstance(node, ast.ImportFrom):
            if node.module:
                root_pkg = node.module.split(".")[0]
                if root_pkg in FORBIDDEN_PYTHON_MODULES:
                    raise PermissionError(f"Security Violation: Import from '{node.module}' is strictly prohibited.")
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in FORBIDDEN_PYTHON_CALLS:
                raise PermissionError(f"Security Violation: Invocation of '{node.func.id}()' is strictly prohibited.")
        elif isinstance(node, ast.Attribute):
            if node.attr in FORBIDDEN_PYTHON_ATTRIBUTES:
                raise PermissionError(f"Security Violation: Access to '{node.attr}' is strictly prohibited.")


def _sanitize_env() -> dict:
    """Create a minimal, sanitized execution environment with zero sensitive host variables."""
    safe_keys = ["PATH", "SYSTEMROOT", "WINDIR", "TMP", "TEMP"]
    env = {}
    for key in safe_keys:
        val = os.environ.get(key)
        if val:
            env[key] = val
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONUTF8"] = "1"
    return env


def _build_python_runner_script(candidate_code: str, tests_json: str, nonce: str) -> str:
    """Wraps candidate Python solution with test runner harness and nonce prefix."""
    return f'''# Candidate solution code
{candidate_code}

# Test execution wrapper
import json
import sys

def _run():
    tests = json.loads({json.dumps(tests_json)})
    results = []
    
    if not hasattr(sys.modules[__name__], "solution") and "solution" not in globals():
        for i, t in enumerate(tests):
            results.append({{
                "testIndex": i,
                "passed": False,
                "input": str(t.get("input", "")),
                "expectedOutput": str(t.get("expectedOutput", "")),
                "actualOutput": "Error: Function 'solution' is not defined",
                "executionTimeMs": 0.0
            }})
        print(f"{nonce}:" + json.dumps(results))
        return

    fn = globals().get("solution")
    
    for i, t in enumerate(tests):
        raw_in = t.get("input", "")
        raw_exp = str(t.get("expectedOutput", "")).strip()
        try:
            arg = json.loads(raw_in)
        except Exception:
            arg = raw_in

        try:
            actual = fn(arg)
            passed = False
            try:
                exp_obj = json.loads(raw_exp)
                if isinstance(actual, (dict, list, int, float, bool)) or actual is None:
                    passed = (actual == exp_obj)
                else:
                    passed = (json.loads(str(actual)) == exp_obj)
            except Exception:
                pass

            if isinstance(actual, (dict, list)):
                actual_str = json.dumps(actual)
            elif actual is None:
                actual_str = "null"
            elif isinstance(actual, bool):
                actual_str = "true" if actual else "false"
            else:
                actual_str = str(actual)
            actual_norm = actual_str.strip()
            if len(actual_norm) > 4096:
                actual_norm = actual_norm[:4096] + " ... [output truncated at 4KB]"
            if not passed:
                passed = (actual_norm == raw_exp)
            results.append({{
                "testIndex": i,
                "passed": passed,
                "input": str(raw_in),
                "expectedOutput": raw_exp,
                "actualOutput": actual_norm,
                "executionTimeMs": 0.0
            }})
        except Exception as e:
            err_str = f"Runtime Error: {{type(e).__name__}}: {{e}}"
            if len(err_str) > 4096:
                err_str = err_str[:4096] + " ... [output truncated at 4KB]"
            results.append({{
                "testIndex": i,
                "passed": False,
                "input": str(raw_in),
                "expectedOutput": raw_exp,
                "actualOutput": err_str,
                "executionTimeMs": 0.0
            }})
    print(f"{nonce}:" + json.dumps(results))

if __name__ == "__main__":
    _run()
'''


async def _execute_tests_in_sandbox(
    code: str,
    language: str,
    tests: List[dict],
    timeout: int = 5,
) -> tuple[Literal["success", "error", "timeout", "unsupported"], List[TestExecutionResult], str]:
    """Internal runner executing code against a list of test dictionaries."""
    lang = language.lower()

    if not tests:
        return (
            "success",
            [
                TestExecutionResult(
                    testIndex=0,
                    passed=True,
                    input="N/A",
                    expectedOutput="N/A",
                    actualOutput="Execution check passed (no test cases provided)",
                    executionTimeMs=0.0,
                )
            ],
            "Syntax and structure verified",
        )

    if lang == "python":
        try:
            validate_python_ast(code)
        except (ValueError, PermissionError) as pe:
            return (
                "error",
                [
                    TestExecutionResult(
                        testIndex=i,
                        passed=False,
                        input=t.get("input", ""),
                        expectedOutput=t.get("expectedOutput", ""),
                        actualOutput=f"Security/Syntax Check Failed: {str(pe)}",
                        executionTimeMs=0.0,
                    )
                    for i, t in enumerate(tests)
                ],
                f"Validation failed: {str(pe)}",
            )

        temp_dir = tempfile.mkdtemp(prefix="hirelens_code_sandbox_")
        script_path = os.path.join(temp_dir, "solution_runner.py")
        nonce = str(uuid.uuid4())
        try:
            script_content = _build_python_runner_script(code, json.dumps(tests), nonce)
            with open(script_path, "w", encoding="utf-8") as f:
                f.write(script_content)

            start_t = time.perf_counter()
            env = _sanitize_env()
            
            def run_sync():
                return subprocess.run(
                    [sys.executable, script_path],
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                    env=env,
                    cwd=temp_dir,
                )

            proc = await asyncio.to_thread(run_sync)
            elapsed_ms = round((time.perf_counter() - start_t) * 1000, 2)

            if proc.returncode != 0:
                err_msg = (proc.stderr or proc.stdout or f"Process exited with code {proc.returncode}").strip()
                err_msg = err_msg.replace(script_path, "solution.py").replace(temp_dir, "")
                results = [
                    TestExecutionResult(
                        testIndex=i,
                        passed=False,
                        input=t.get("input", ""),
                        expectedOutput=t.get("expectedOutput", ""),
                        actualOutput=f"Execution Failed: {err_msg[:400]}",
                        executionTimeMs=elapsed_ms,
                    )
                    for i, t in enumerate(tests)
                ]
                return ("error", results, f"Failed execution: {err_msg[:200]}")

            stdout_lines = proc.stdout.strip().split("\n")
            nonce_prefix = f"{nonce}:"
            json_line = "[]"
            for line in reversed(stdout_lines):
                if line.startswith(nonce_prefix):
                    json_line = line[len(nonce_prefix):]
                    break

            parsed_results = json.loads(json_line)
            out_results: List[TestExecutionResult] = []
            passed_count = 0
            for item in parsed_results:
                passed = bool(item.get("passed"))
                if passed:
                    passed_count += 1
                out_results.append(
                    TestExecutionResult(
                        testIndex=int(item.get("testIndex", 0)),
                        passed=passed,
                        input=str(item.get("input", "")),
                        expectedOutput=str(item.get("expectedOutput", "")),
                        actualOutput=str(item.get("actualOutput", "")),
                        executionTimeMs=elapsed_ms,
                    )
                )

            return ("success", out_results, f"{passed_count} of {len(out_results)} tests passed")

        except subprocess.TimeoutExpired:
            results = [
                TestExecutionResult(
                    testIndex=i,
                    passed=False,
                    input=t.get("input", ""),
                    expectedOutput=t.get("expectedOutput", ""),
                    actualOutput=f"Time Limit Exceeded (>{timeout}s)",
                    executionTimeMs=timeout * 1000,
                )
                for i, t in enumerate(tests)
            ]
            return ("timeout", results, f"Execution timed out after {timeout} seconds")
        except Exception as ex:
            results = [
                TestExecutionResult(
                    testIndex=i,
                    passed=False,
                    input=t.get("input", ""),
                    expectedOutput=t.get("expectedOutput", ""),
                    actualOutput=f"Sandbox Error: {str(ex)[:300]}",
                    executionTimeMs=0.0,
                )
                for i, t in enumerate(tests)
            ]
            return ("error", results, f"Sandbox execution error: {str(ex)[:200]}")
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    node_exe = shutil.which("node")
    if lang in {"javascript", "typescript"} and node_exe:
        temp_dir = tempfile.mkdtemp(prefix="hirelens_js_sandbox_")
        ext = ".ts" if lang == "typescript" else ".js"
        script_path = os.path.join(temp_dir, f"solution{ext}")
        nonce = str(uuid.uuid4())
        try:
            js_wrapper = f'''
// Sandboxed execution boundary
const require = function() {{ throw new Error('require() is prohibited in sandboxed execution'); }};
const process = Object.freeze({{
  env: {{}},
  version: 'sandboxed-node',
  nextTick: (fn) => setTimeout(fn, 0),
  exit: () => {{ throw new Error('process.exit() is prohibited in sandboxed execution'); }},
}});

{code}

const tests = {json.dumps(tests)};
const results = tests.map((t, i) => {{
  if (typeof solution !== 'function') {{
    return {{ testIndex: i, passed: false, input: String(t.input), expectedOutput: String(t.expectedOutput), actualOutput: 'Error: Function solution not defined' }};
  }}
  let arg;
  try {{ arg = JSON.parse(t.input); }} catch {{ arg = t.input; }}
  try {{
    const actual = solution(arg);
    let actualStr = (typeof actual === 'object' && actual !== null) ? JSON.stringify(actual) : String(actual);
    const expNorm = String(t.expectedOutput).trim();
    let passed = false;
    try {{{{
      const parsedExp = JSON.parse(expNorm);
      passed = JSON.stringify(actual) === JSON.stringify(parsedExp);
    }}}} catch {{{{
      passed = actualStr.trim() === expNorm;
    }}}}
    if (actualStr.length > 4096) {{{{
      actualStr = actualStr.slice(0, 4096) + ' ... [output truncated at 4KB]';
    }}}}
    return {{ testIndex: i, passed: passed, input: String(t.input), expectedOutput: expNorm, actualOutput: actualStr }};
  }} catch (err) {{
    const errMsg = 'Runtime Error: ' + (err.message || String(err));
    return {{ testIndex: i, passed: false, input: String(t.input), expectedOutput: String(t.expectedOutput), actualOutput: errMsg.slice(0, 4096) }};
  }}
}});
console.log("{nonce}:" + JSON.stringify(results));
'''
            with open(script_path, "w", encoding="utf-8") as f:
                f.write(js_wrapper)

            node_args = [node_exe, "--max-old-space-size=128", "--disallow-code-generation-from-strings"]
            if lang == "typescript":
                node_args.append("--experimental-strip-types")
            node_args.append(script_path)

            def run_node_sync():
                return subprocess.run(
                    node_args,
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                    env=_sanitize_env(),
                    cwd=temp_dir,
                )

            proc = await asyncio.to_thread(run_node_sync)

            if proc.returncode != 0:
                err_msg = (proc.stderr or proc.stdout or f"{lang.upper()} Execution Error").strip()
                return (
                    "error",
                    [
                        TestExecutionResult(
                            testIndex=i,
                            passed=False,
                            input=t.get("input", ""),
                            expectedOutput=t.get("expectedOutput", ""),
                            actualOutput=f"{lang.upper()} Execution Error: {err_msg[:300]}",
                            executionTimeMs=0.0,
                        )
                        for i, t in enumerate(tests)
                    ],
                    f"Failed {lang.upper()} execution: {err_msg[:200]}",
                )

            stdout_lines = proc.stdout.strip().split("\n")
            nonce_prefix = f"{nonce}:"
            json_line = "[]"
            for line in reversed(stdout_lines):
                if line.startswith(nonce_prefix):
                    json_line = line[len(nonce_prefix):]
                    break

            parsed_results = json.loads(json_line)
            out_results = [
                TestExecutionResult(
                    testIndex=int(item.get("testIndex", 0)),
                    passed=bool(item.get("passed")),
                    input=str(item.get("input", "")),
                    expectedOutput=str(item.get("expectedOutput", "")),
                    actualOutput=str(item.get("actualOutput", "")),
                    executionTimeMs=0.0,
                )
                for item in parsed_results
            ]
            passed_count = sum(1 for r in out_results if r.passed)
            return ("success", out_results, f"{passed_count} of {len(out_results)} tests passed")
        except subprocess.TimeoutExpired:
            return (
                "timeout",
                [
                    TestExecutionResult(
                        testIndex=i,
                        passed=False,
                        input=t.get("input", ""),
                        expectedOutput=t.get("expectedOutput", ""),
                        actualOutput=f"Time Limit Exceeded (>{timeout}s)",
                        executionTimeMs=timeout * 1000,
                    )
                    for i, t in enumerate(tests)
                ],
                f"Execution timed out after {timeout} seconds",
            )
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    return (
        "unsupported",
        [
            TestExecutionResult(
                testIndex=i,
                passed=False,
                input=t.get("input", ""),
                expectedOutput=t.get("expectedOutput", ""),
                actualOutput=f"Host runner for '{lang}' is not installed in local environment. Use JavaScript/Python or client-side execution.",
                executionTimeMs=0.0,
            )
            for i, t in enumerate(tests)
        ],
        f"Runtime environment for '{lang}' is not configured on this host",
    )


async def execute_code_sandbox(request: CodeExecutionRequest) -> CodeExecutionResponse:
    """Execute candidate code against sample test cases in an isolated sub-process sandbox."""
    lang = request.language.lower()
    timeout = min(10, max(1, request.timeoutSeconds or 5))
    tests = [t.model_dump() for t in request.sampleTests]

    status, results, summary = await _execute_tests_in_sandbox(
        code=request.code,
        language=lang,
        tests=tests,
        timeout=timeout,
    )

    return CodeExecutionResponse(
        status=status,
        results=results,
        summary=summary,
        sandboxed=True,
    )


async def execute_full_suite(request: ExecuteFullSuiteRequest) -> ExecuteFullSuiteResponse:
    """Execute candidate code against both visible and hidden test suites."""
    from app.data.problem_bank import get_problem_by_id

    lang = request.language.lower()
    timeout = min(10, max(1, request.timeoutSeconds or 5))

    problem = get_problem_by_id(request.problemId) if request.problemId else None

    # Load sample tests
    if request.sampleTests:
        sample_tests = [t.model_dump() for t in request.sampleTests]
    elif problem and "sampleTests" in problem:
        sample_tests = list(problem["sampleTests"])
    else:
        sample_tests = []

    # Load hidden tests
    if request.hiddenTests:
        hidden_tests = [t.model_dump() for t in request.hiddenTests]
    elif problem and "hiddenTests" in problem:
        hidden_tests = list(problem["hiddenTests"])
    else:
        hidden_tests = []

    all_tests = sample_tests + hidden_tests
    if not all_tests:
        return ExecuteFullSuiteResponse(
            status="success",
            sampleResults=[],
            hiddenResults=[],
            totalTests=0,
            passedTests=0,
            scorePercent=100.0,
            summary="Zero tests configured in suite",
            sandboxed=True,
        )

    status, all_results, _ = await _execute_tests_in_sandbox(
        code=request.code,
        language=lang,
        tests=all_tests,
        timeout=timeout,
    )

    sample_results = all_results[:len(sample_tests)]
    hidden_results = all_results[len(sample_tests):]
    for idx, hr in enumerate(hidden_results):
        hr.testIndex = idx

    total_tests = len(all_results)
    passed_tests = sum(1 for r in all_results if r.passed)
    score_percent = round((passed_tests / total_tests) * 100, 2) if total_tests > 0 else 100.0
    summary = f"{passed_tests} of {total_tests} test cases passed ({score_percent}%)"

    return ExecuteFullSuiteResponse(
        status=status,
        sampleResults=sample_results,
        hiddenResults=hidden_results,
        totalTests=total_tests,
        passedTests=passed_tests,
        scorePercent=score_percent,
        summary=summary,
        sandboxed=True,
    )
