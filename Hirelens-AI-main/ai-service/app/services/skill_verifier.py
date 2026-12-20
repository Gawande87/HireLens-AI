"""Verify resume skills against evidence found in a candidate's public GitHub repositories.

Statuses for each resume skill:
  verified        - strong evidence in a repository the candidate owns (not a fork):
                    meaningful language share, dependency manifest, config file, or repo topic
  partial         - weaker evidence only: mentioned in a README/description, minor language
                    share, or found only in forked repositories
  unverified      - nothing found. This does NOT mean the skill is false: private/employer
                    work and non-code skills are invisible to public GitHub.
  not_assessable  - soft skills / methodologies / generic concepts that public repositories
                    cannot demonstrate. Excluded from the percentages.

The percentages are advisory context for a recruiter. They never feed the candidate score.
"""
from typing import Dict, Iterable, List, Optional

from app.services import github_analyzer, github_evidence
from app.services.skill_vocabulary import (
    KNOWN_SKILLS,
    canonical_skill,
    display_name,
    expand_implied,
    is_non_assessable,
)

LANGUAGE_MIN_PERCENT = 5.0
STRONG_SOURCES = {"language", "dependency", "config", "topic"}
MAX_EVIDENCE_PER_SKILL = 5
MAX_EVIDENCE_SHOWN = 3
MAX_RESUME_SKILLS = 100
SOURCE_RANK = {"dependency": 0, "config": 1, "language": 2, "topic": 3, "language_minor": 4, "mention": 5}


def _add(evidence: Dict[str, List[dict]], record: dict) -> None:
    skill = record["skill"]
    if not skill:
        return
    bucket = evidence.setdefault(skill, [])
    key = (record["source"], record["repo"], record.get("file"))
    if any((item["source"], item["repo"], item.get("file")) == key for item in bucket):
        return
    if len(bucket) < MAX_EVIDENCE_PER_SKILL * 3:  # keep room; trimmed when ranked
        bucket.append(record)


def _add_with_implied(evidence: Dict[str, List[dict]], record: dict) -> None:
    _add(evidence, record)
    for implied in expand_implied(record["skill"]):
        _add(evidence, {**record, "skill": implied, "via": display_name(record["skill"])})


def build_evidence(repositories: Iterable[dict], file_records: Iterable[dict]) -> Dict[str, List[dict]]:
    """Merge zero-cost analysis signals with file-based records into skill -> evidence."""
    evidence: Dict[str, List[dict]] = {}
    for repo in repositories or []:
        if not isinstance(repo, dict):
            continue
        base = {
            "repo": repo.get("name", ""),
            "repositoryUrl": repo.get("repositoryUrl", ""),
            "isFork": bool(repo.get("isFork")),
            "file": None,
        }
        languages = repo.get("languages") if isinstance(repo.get("languages"), dict) else {}
        for language, percent in languages.items():
            canon = canonical_skill(language)
            if canon not in KNOWN_SKILLS or not isinstance(percent, (int, float)):
                continue
            source = "language" if percent >= LANGUAGE_MIN_PERCENT else "language_minor"
            _add_with_implied(evidence, {**base, "skill": canon, "source": source})
        for topic in repo.get("topics") or []:
            canon = canonical_skill(str(topic))
            if canon in KNOWN_SKILLS:
                _add_with_implied(evidence, {**base, "skill": canon, "source": "topic"})
        for mentioned in repo.get("mentionedSkills") or []:
            canon = canonical_skill(str(mentioned))
            if canon in KNOWN_SKILLS:
                _add(evidence, {**base, "skill": canon, "source": "mention"})
    for record in file_records or []:
        if isinstance(record, dict) and record.get("skill"):
            _add_with_implied(evidence, record)
    return evidence


def _rank(record: dict):
    return (record.get("isFork", False), SOURCE_RANK.get(record["source"], 9))


def _is_strong(record: dict) -> bool:
    return record["source"] in STRONG_SOURCES and not record.get("isFork", False)


def _public_evidence(records: List[dict]) -> List[dict]:
    ranked = sorted(records, key=_rank)[:MAX_EVIDENCE_SHOWN]
    shown = []
    for record in ranked:
        item = {
            "source": "mention" if record["source"] == "language_minor" else record["source"],
            "repo": record.get("repo", ""),
            "repositoryUrl": record.get("repositoryUrl", ""),
            "isFork": bool(record.get("isFork")),
        }
        if record.get("file"):
            item["file"] = record["file"]
        if record.get("via"):
            item["via"] = record["via"]
        shown.append(item)
    return shown


def _percent(part: int, whole: int) -> Optional[float]:
    return round(part * 100 / whole, 1) if whole else None


def verify_skills(resume_skills: Iterable[str], evidence: Dict[str, List[dict]], truncated: bool = False) -> dict:
    results: List[dict] = []
    seen = set()
    for raw in list(resume_skills or [])[:MAX_RESUME_SKILLS]:
        if not isinstance(raw, str) or not raw.strip():
            continue
        label = raw.strip()[:80]
        canon = canonical_skill(label)
        if not canon or canon in seen:
            continue
        seen.add(canon)
        if is_non_assessable(canon):
            results.append({"skill": label, "status": "not_assessable", "assessable": False, "evidence": []})
            continue
        records = evidence.get(canon, [])
        if any(_is_strong(record) for record in records):
            status = "verified"
        elif records:
            status = "partial"
        else:
            status = "unverified"
        results.append({"skill": label, "status": status, "assessable": True, "evidence": _public_evidence(records)})

    count = lambda name: sum(1 for item in results if item["status"] == name)  # noqa: E731
    verified, partial, unverified, not_assessable = count("verified"), count("partial"), count("unverified"), count("not_assessable")
    assessable = verified + partial + unverified

    ranked_skills = sorted(evidence.items(), key=lambda pair: (-sum(_is_strong(r) for r in pair[1]), -len(pair[1])))
    github_skills = [display_name(skill) for skill, _records in ranked_skills if any(_is_strong(r) for r in _records)][:50]

    return {
        "verifiedPercent": _percent(verified, assessable),
        "coveragePercent": _percent(verified + partial, assessable),
        "assessableCount": assessable,
        "verifiedCount": verified,
        "partialCount": partial,
        "unverifiedCount": unverified,
        "notAssessableCount": not_assessable,
        "skills": results,
        "githubSkills": github_skills,
        "evidenceTruncated": bool(truncated),
        "method": (
            "Skills are matched against repository languages, topics, dependency files and config files "
            "of the candidate's own public repositories (forks count only as partial). "
            "Unverified does not mean the skill is false."
        ),
    }


async def verify_candidate_skills(username: str, resume_skills: List[str]) -> dict:
    """Analyse a GitHub account and verify the given resume skills against it."""
    analysis = await github_analyzer.analyze_github(username)
    file_records, truncated = await github_evidence.collect_manifest_evidence(analysis["repositories"])
    evidence = build_evidence(analysis["repositories"], file_records)
    verification = verify_skills(resume_skills, evidence, truncated=truncated)
    return {"analysis": analysis, "verification": verification}
