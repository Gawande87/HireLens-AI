from typing import List, Literal, Optional

from pydantic import BaseModel, Field


class CodeTestCase(BaseModel):
    input: str
    expectedOutput: str


class TestExecutionResult(BaseModel):
    testIndex: int
    passed: bool
    input: str
    expectedOutput: str
    actualOutput: str
    executionTimeMs: float


class CodeExecutionRequest(BaseModel):
    code: str
    language: str
    sampleTests: List[CodeTestCase] = Field(default_factory=list)
    timeoutSeconds: Optional[int] = 5


class CodeExecutionResponse(BaseModel):
    status: Literal["success", "error", "timeout", "unsupported"]
    results: List[TestExecutionResult]
    summary: str
    sandboxed: bool


class ExecuteFullSuiteRequest(BaseModel):
    code: str
    language: str
    problemId: Optional[str] = None
    sampleTests: List[CodeTestCase] = Field(default_factory=list)
    hiddenTests: List[CodeTestCase] = Field(default_factory=list)
    timeoutSeconds: Optional[int] = 5


class ExecuteFullSuiteResponse(BaseModel):
    status: Literal["success", "error", "timeout", "unsupported"]
    sampleResults: List[TestExecutionResult]
    hiddenResults: List[TestExecutionResult]
    totalTests: int
    passedTests: int
    scorePercent: float
    summary: str
    sandboxed: bool
