import re

from fastapi import APIRouter, HTTPException

from app.models.github_schema import (
    GitHubAnalysisResponse,
    GitHubVerifyRequest,
    SkillMatchRequest,
    SkillMatchResponse,
)

from app.services.github_analyzer import (
    analyze_github
)
from app.services.github_analyzer import GitHubAPIError

from app.services.skill_matcher import (
    match_skills,
    SkillMatcherUnavailable,
)
from app.services.skill_verifier import verify_candidate_skills


router = APIRouter(
    prefix="/github",
    tags=["GitHub"]
)

GITHUB_USERNAME_PATTERN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")


@router.post("/verify")
async def verify(request: GitHubVerifyRequest):
    username = request.username.strip()
    resume_skills = [skill.strip() for skill in request.resumeSkills if isinstance(skill, str) and skill.strip()]
    if not GITHUB_USERNAME_PATTERN.fullmatch(username):
        raise HTTPException(status_code=422, detail="Invalid GitHub username")
    if not resume_skills or len(resume_skills) > 100 or any(len(skill) > 80 for skill in resume_skills):
        raise HTTPException(status_code=422, detail="resumeSkills must contain 1-100 valid skills")

    try:
        return await verify_candidate_skills(username, resume_skills)
    except GitHubAPIError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error
    except Exception as error:
        raise HTTPException(status_code=502, detail="GitHub verification failed") from error


@router.get("/{username}/analyze", response_model=GitHubAnalysisResponse)
async def analyze(username: str):
    try:
        result = await analyze_github(username)
        return result
    except GitHubAPIError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error
    except Exception as e:
        raise HTTPException(
            status_code=502,
            detail="GitHub analysis failed",
        ) from e


@router.post("/match", response_model=SkillMatchResponse)
async def match(request: SkillMatchRequest):
    try:
        return match_skills(request.resumeSkills, request.githubSkills)
    except SkillMatcherUnavailable as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
