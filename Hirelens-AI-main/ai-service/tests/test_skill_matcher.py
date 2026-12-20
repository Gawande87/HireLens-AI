from types import ModuleType
import sys

import numpy as np
from fastapi.testclient import TestClient

from app.main import app
from app.services import skill_matcher

client = TestClient(app)


def test_match_skills_encodes_lists_once_and_returns_best_matches(monkeypatch):
    class FakeModel:
        def __init__(self):
            self.encoded = []

        def encode(self, skills):
            self.encoded.append(skills)
            return skills

    model = FakeModel()
    similarities = np.array([[0.8, 0.1], [0.2, 0.95]])
    monkeypatch.setattr(
        skill_matcher,
        "_load_model",
        lambda: (model, lambda resume, github: similarities),
    )

    result = skill_matcher.match_skills(
        ["Python", "React"],
        ["Python API development", "React UI development"],
    )

    assert model.encoded == [
        ["Python", "React"],
        ["Python API development", "React UI development"],
    ]
    assert result == {
        "score": 87.5,
        "matches": [
            {
                "resumeSkill": "Python",
                "githubSkill": "Python API development",
                "similarity": 80.0,
            },
            {
                "resumeSkill": "React",
                "githubSkill": "React UI development",
                "similarity": 95.0,
            },
        ],
    }


def test_match_skills_handles_empty_inputs():
    assert skill_matcher.match_skills([], ["Python"]) == {"score": 0, "matches": []}
    assert skill_matcher.match_skills(["Python"], []) == {"score": 0, "matches": []}


def test_tfidf_fallback_handles_sparse_skill_vectors(monkeypatch):
    class FakeVectorizer:
        def __init__(self, **_kwargs):
            pass

        def fit(self, texts):
            self.vocabulary = {text.casefold() for text in texts}
            return self

        def transform(self, texts):
            return [text.casefold() for text in texts]

    def fake_cosine_similarity(resume, github):
        return np.array([
            [float(skill in candidate) for candidate in github]
            for skill in resume
        ])

    sklearn = ModuleType("sklearn")
    sklearn.__path__ = []
    feature_extraction = ModuleType("sklearn.feature_extraction")
    feature_extraction.__path__ = []
    text = ModuleType("sklearn.feature_extraction.text")
    setattr(text, "TfidfVectorizer", FakeVectorizer)
    metrics = ModuleType("sklearn.metrics")
    metrics.__path__ = []
    pairwise = ModuleType("sklearn.metrics.pairwise")
    setattr(pairwise, "cosine_similarity", fake_cosine_similarity)

    monkeypatch.setitem(sys.modules, "sentence_transformers", None)
    monkeypatch.setitem(sys.modules, "sklearn", sklearn)
    monkeypatch.setitem(sys.modules, "sklearn.feature_extraction", feature_extraction)
    monkeypatch.setitem(sys.modules, "sklearn.feature_extraction.text", text)
    monkeypatch.setitem(sys.modules, "sklearn.metrics", metrics)
    monkeypatch.setitem(sys.modules, "sklearn.metrics.pairwise", pairwise)
    skill_matcher._load_model.cache_clear()
    try:
        result = skill_matcher.match_skills(
            ["python", "react"],
            ["python API development", "React UI development"],
        )

        assert result["matches"] == [
            {"resumeSkill": "python", "githubSkill": "python API development", "similarity": 100.0},
            {"resumeSkill": "react", "githubSkill": "React UI development", "similarity": 100.0},
        ]
    finally:
        skill_matcher._load_model.cache_clear()


def test_match_skills_route(monkeypatch):
    class FakeModel:
        def encode(self, skills):
            return skills

    similarities = np.array([[0.9]])
    monkeypatch.setattr(
        skill_matcher,
        "_load_model",
        lambda: (FakeModel(), lambda r, g: similarities),
    )

    response = client.post(
        "/ai/github/match",
        json={"resumeSkills": ["FastAPI"], "githubSkills": ["Python"]},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["score"] == 90.0
    assert data["matches"] == [
        {"resumeSkill": "FastAPI", "githubSkill": "Python", "similarity": 90.0}
    ]
