import asyncio

from app.models.code_execution_schema import (
    CodeExecutionRequest,
    CodeTestCase,
    ExecuteFullSuiteRequest,
)
from app.services.code_runner import execute_code_sandbox, execute_full_suite


def test_execute_code_sandbox_runs_python_sample_tests():
    request = CodeExecutionRequest(
        code="def solution(data):\n    return sum(data['nums'])",
        language="python",
        sampleTests=[
            CodeTestCase(input='{"nums":[1,2,3]}', expectedOutput="6"),
        ],
    )

    response = asyncio.run(execute_code_sandbox(request))

    assert response.status == "success"
    assert response.sandboxed is True
    assert len(response.results) == 1
    assert response.results[0].passed is True


def test_execute_full_suite_combines_visible_and_hidden_tests():
    request = ExecuteFullSuiteRequest(
        code="def solution(data):\n    return sum(data)",
        language="python",
        sampleTests=[CodeTestCase(input="[1,2]", expectedOutput="3")],
        hiddenTests=[CodeTestCase(input="[5,7]", expectedOutput="12")],
    )

    response = asyncio.run(execute_full_suite(request))

    assert response.status == "success"
    assert response.totalTests == 2
    assert response.passedTests == 2
    assert response.scorePercent == 100
    assert len(response.sampleResults) == 1
    assert len(response.hiddenResults) == 1
