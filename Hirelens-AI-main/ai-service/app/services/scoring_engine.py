DEFAULT_WEIGHTS = {
    "resumeQuality": 0.20,
    # GitHub activity is optional/unevenly available and is not identity or skill verification.
    # GitHub remains visible as advisory context but is never a scoring input.
    "githubVerification": 0.0,
    "skillMatch": 0.35,
    "experienceRelevance": 0.15,
    "interview": 0.20,
}


def _get_effective_weights(weights, include_interview=False):
    if weights is None:
        weights = {}
    if not isinstance(weights, dict):
        raise ValueError("Score weights must be an object")

    unknown = set(weights) - set(DEFAULT_WEIGHTS)
    if unknown:
        raise ValueError(f"Unknown score weight keys: {', '.join(sorted(unknown))}")
    if any(not isinstance(value, (int, float)) or not 0 <= value <= 1 for value in weights.values()):
        raise ValueError("Each score weight must be between 0 and 1")
    if weights.get("githubVerification", 0) > 0:
        raise ValueError("GitHub evidence cannot affect candidate scores")
    normalized_weights = DEFAULT_WEIGHTS.copy()
    normalized_weights.update(weights)
    if not include_interview:
        normalized_weights.pop("interview")
    total = sum(normalized_weights.values())
    if total <= 0:
        raise ValueError("At least one score weight must be greater than zero")
    return {key: value / total for key, value in normalized_weights.items()}


def calculate_score(
    resume_quality,
    github_verification,
    skill_match,
    experience_relevance,
    weights=None,
    interview=None
):

    effective_weights = _get_effective_weights(weights, interview is not None)

    score = (
        resume_quality
        * effective_weights["resumeQuality"]
        +

        github_verification
        * effective_weights["githubVerification"]
        +

        skill_match
        * effective_weights["skillMatch"]
        +

        experience_relevance
        * effective_weights["experienceRelevance"]
        +
        (interview or 0)
        * effective_weights.get("interview", 0)
    )

    return round(score, 2)


# Components that can appear in an explanation, in display order.
_EXPLAINED_COMPONENTS = (
    ("skillMatch", "skill match"),
    ("experienceRelevance", "experience relevance"),
    ("resumeQuality", "resume quality"),
    ("interview", "interview"),
)


def build_explanation(breakdown, score, weights=None):
    """Build a deterministic explanation using only supplied component values."""
    if weights is None:
        weights = _get_effective_weights(None, breakdown.get("interview") is not None)

    parts = []
    for key, label in _EXPLAINED_COMPONENTS:
        value = breakdown.get(key)
        weight = weights.get(key, 0)
        if value is None or weight <= 0:
            continue
        parts.append((label, float(value), float(weight), float(value) * float(weight)))

    if not parts:
        return f"Overall score {round(score, 2):g}/100. No weighted components were available to explain it."

    details = "; ".join(
        f"{label} {value:g}/100 (weight {round(weight * 100):g}%, about {points:.1f} points)"
        for label, value, weight, points in parts
    )
    top = max(parts, key=lambda p: p[3])
    low = min(parts, key=lambda p: p[1])
    sentences = [
        f"Overall score {round(score, 2):g}/100, a weighted average of {len(parts)} component"
        f"{'s' if len(parts) != 1 else ''}: {details}.",
    ]
    if len(parts) > 1:
        sentences.append(
            f"The largest contribution came from {top[0]}; the lowest-scoring component was {low[0]} at {low[1]:g}/100."
        )
    if "githubVerification" in breakdown:
        sentences.append("GitHub activity is shown for context only and is not part of this score.")
    sentences.append("Only the components above are used; no personal characteristics are considered.")
    return " ".join(sentences)


async def create_candidate_score(
    candidate_id,
    resume_quality,
    github_verification,
    skill_match,
    experience_relevance,
    weights=None,
    interview=None
):

    effective_weights = _get_effective_weights(weights, interview is not None)

    breakdown = {
        "resumeQuality": resume_quality,
        "githubVerification":
            github_verification,
        "skillMatch": skill_match,
        "experienceRelevance":
            experience_relevance,
        "interview": interview,
    }

    score = calculate_score(
        resume_quality,
        github_verification,
        skill_match,
        experience_relevance,
        effective_weights,
        interview
    )

    explanation = build_explanation(breakdown, score, effective_weights)

    return {
        "candidateId": candidate_id,
        "weightedScore": score,
        "breakdown": breakdown,
        "weights": effective_weights,
        "explanation": explanation,
        "biasAuditStatus": "not_performed",
        "biasAuditFlags": [],
    }
