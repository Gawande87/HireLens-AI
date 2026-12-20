"""Collect skill evidence from files inside a candidate's own public repositories.

Language statistics only say "this repo contains JavaScript". Dependency manifests
say "this repo actually uses React + Express + MongoDB", which is what a resume
skill list is really claiming.

Cost control (GitHub's unauthenticated limit is 60 requests/hour):
  * only non-fork repositories are scanned (forks do not show authorship);
  * a global request budget and a per-repository cap bound the number of calls;
  * with a GITHUB_TOKEN the budget is larger, without it the scan is deliberately small;
  * rate limiting or budget exhaustion marks the result as truncated instead of failing.
"""
import asyncio
import base64
import json
import os
import re
from typing import Dict, List, Optional, Tuple
from urllib.parse import quote

from app.services import github_analyzer
from app.services.skill_vocabulary import canonical_skill

MAX_EVIDENCE_REPOS_WITH_TOKEN = 5
MAX_EVIDENCE_REPOS_NO_TOKEN = 3
REQUEST_BUDGET_WITH_TOKEN = 45
REQUEST_BUDGET_NO_TOKEN = 15
MAX_REQUESTS_PER_REPO = 10
MAX_MANIFESTS_PER_DIRECTORY = 3
MAX_SUBDIRECTORIES = 3
MAX_MANIFEST_BYTES = 200_000
COMMON_SUBDIRECTORIES = {"frontend", "backend", "client", "server", "web", "api", "ai-service", "app"}

# file name (lower-case) -> ecosystem, in the order they are read
MANIFESTS = {
    "package.json": "npm",
    "requirements.txt": "python",
    "pyproject.toml": "python",
    "pipfile": "python",
    "pom.xml": "java",
    "build.gradle": "java",
    "build.gradle.kts": "java",
    "go.mod": "go",
    "composer.json": "php",
    "gemfile": "ruby",
}

NPM_DEPENDENCIES = {
    "react": "React", "react-dom": "React", "next": "Next.js", "vue": "Vue", "nuxt": "Nuxt",
    "@angular/core": "Angular", "svelte": "Svelte", "express": "Express", "@nestjs/core": "NestJS",
    "mongoose": "Mongoose", "mongodb": "MongoDB", "pg": "PostgreSQL", "mysql": "MySQL", "mysql2": "MySQL",
    "sqlite3": "SQLite", "redis": "Redis", "ioredis": "Redis", "tailwindcss": "Tailwind CSS",
    "bootstrap": "Bootstrap", "@mui/material": "Material UI", "redux": "Redux", "@reduxjs/toolkit": "Redux",
    "typescript": "TypeScript", "jest": "Jest", "mocha": "Mocha", "cypress": "Cypress", "vite": "Vite",
    "webpack": "Webpack", "socket.io": "WebSocket", "ws": "WebSocket", "graphql": "GraphQL",
    "apollo-server": "GraphQL", "@apollo/client": "GraphQL", "prisma": "Prisma", "@prisma/client": "Prisma",
    "sequelize": "Sequelize", "firebase": "Firebase", "firebase-admin": "Firebase", "three": "Three.js",
    "d3": "D3.js", "jquery": "jQuery", "react-native": "React Native", "electron": "Electron",
    "@tensorflow/tfjs": "TensorFlow", "aws-sdk": "AWS", "kafkajs": "Kafka",
    "@elastic/elasticsearch": "Elasticsearch", "elasticsearch": "Elasticsearch", "@supabase/supabase-js": "Supabase",
    "@grpc/grpc-js": "gRPC",
}
NPM_PREFIXES = {"@aws-sdk/": "AWS", "@google-cloud/": "GCP", "@azure/": "Azure"}

PYTHON_DEPENDENCIES = {
    "fastapi": "FastAPI", "flask": "Flask", "django": "Django", "numpy": "NumPy", "pandas": "Pandas",
    "scikit-learn": "scikit-learn", "sklearn": "scikit-learn", "tensorflow": "TensorFlow",
    "torch": "PyTorch", "pytorch": "PyTorch", "keras": "Keras", "opencv-python": "OpenCV",
    "opencv-python-headless": "OpenCV", "transformers": "Hugging Face", "sentence-transformers": "Hugging Face",
    "sqlalchemy": "SQLAlchemy", "pytest": "Pytest", "celery": "Celery", "selenium": "Selenium",
    "streamlit": "Streamlit", "langchain": "LangChain", "pymongo": "MongoDB", "psycopg2": "PostgreSQL",
    "psycopg2-binary": "PostgreSQL", "psycopg": "PostgreSQL", "pymysql": "MySQL", "mysql-connector-python": "MySQL",
    "redis": "Redis", "boto3": "AWS", "matplotlib": "Matplotlib", "pyspark": "Spark", "apache-airflow": "Airflow",
    "grpcio": "gRPC", "nltk": "NLP", "spacy": "NLP", "ultralytics": "Computer Vision",
    "google-genai": "Machine Learning", "kafka-python": "Kafka", "elasticsearch": "Elasticsearch",
}
JAVA_DEPENDENCIES = {
    "spring-boot": "Spring Boot", "springframework": "Spring", "junit": "JUnit",
    "mysql-connector": "MySQL", "postgresql": "PostgreSQL", "mongodb": "MongoDB", "kafka": "Kafka",
    "selenium": "Selenium",
}
GO_DEPENDENCIES = {"go-redis": "Redis", "mongo-driver": "MongoDB", "lib/pq": "PostgreSQL", "google.golang.org/grpc": "gRPC"}
PHP_DEPENDENCIES = {"laravel/framework": "Laravel"}
RUBY_DEPENDENCIES = {"rails": "Rails"}

DEPENDENCY_MAPS = {
    "npm": NPM_DEPENDENCIES,
    "python": PYTHON_DEPENDENCIES,
    "java": JAVA_DEPENDENCIES,
    "go": GO_DEPENDENCIES,
    "php": PHP_DEPENDENCIES,
    "ruby": RUBY_DEPENDENCIES,
}

# Cheap signal: file/folder names seen in a directory listing (no content download).
CONFIG_FILES = [
    (re.compile(r"^dockerfile(\..+)?$", re.I), "Docker"),
    (re.compile(r"^(docker-)?compose\.ya?ml$", re.I), "Docker"),
    (re.compile(r"^docker-compose(\..+)?\.ya?ml$", re.I), "Docker"),
    (re.compile(r"^jenkinsfile$", re.I), "Jenkins"),
    (re.compile(r".+\.tf$", re.I), "Terraform"),
    (re.compile(r"^angular\.json$", re.I), "Angular"),
    (re.compile(r"^next\.config\.(js|mjs|ts)$", re.I), "Next.js"),
    (re.compile(r"^nuxt\.config\.(js|ts)$", re.I), "Nuxt"),
    (re.compile(r"^svelte\.config\.js$", re.I), "Svelte"),
    (re.compile(r"^tailwind\.config\.(js|cjs|ts)$", re.I), "Tailwind CSS"),
    (re.compile(r"^vite\.config\.(js|ts|mjs)$", re.I), "Vite"),
    (re.compile(r"^webpack\.config\.js$", re.I), "Webpack"),
    (re.compile(r"^jest\.config\.(js|ts|cjs|json)$", re.I), "Jest"),
    (re.compile(r"^cypress(\.config\.(js|ts))?$", re.I), "Cypress"),
    (re.compile(r"^pytest\.ini$", re.I), "Pytest"),
    (re.compile(r"^manage\.py$", re.I), "Django"),
    (re.compile(r"^nginx\.conf$", re.I), "Nginx"),
    (re.compile(r"^ansible\.cfg$", re.I), "Ansible"),
    (re.compile(r"^firebase\.json$", re.I), "Firebase"),
    (re.compile(r"^(k8s|kubernetes|helm)$", re.I), "Kubernetes"),
]


class _Budget:
    def __init__(self, total: int):
        self.remaining = total

    def take(self) -> bool:
        if self.remaining <= 0:
            return False
        self.remaining -= 1
        return True


def _record(skill: str, source: str, repo: dict, file: Optional[str] = None) -> dict:
    return {
        "skill": canonical_skill(skill),
        "source": source,
        "repo": repo.get("name", ""),
        "repositoryUrl": repo.get("repositoryUrl", ""),
        "isFork": bool(repo.get("isFork")),
        "file": file,
    }


def scan_manifest(ecosystem: str, text: str) -> List[str]:
    """Return display names of known technologies declared in a dependency file."""
    mapping = DEPENDENCY_MAPS.get(ecosystem, {})
    found: List[str] = []

    def add(skill: str):
        if skill not in found:
            found.append(skill)

    if ecosystem == "npm":
        try:
            data = json.loads(text)
            names = set()
            if isinstance(data, dict):
                for key in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
                    section = data.get(key)
                    if isinstance(section, dict):
                        names.update(str(name).lower() for name in section)
            for name in names:
                if name in mapping:
                    add(mapping[name])
                for prefix, skill in NPM_PREFIXES.items():
                    if name.startswith(prefix):
                        add(skill)
            return found
        except (ValueError, TypeError):
            pass  # malformed JSON: fall through to the text scan

    lowered = text.lower().replace("_", "-") if ecosystem == "python" else text.lower()
    for package, skill in mapping.items():
        if re.search(rf"(?<![\w@/.\-]){re.escape(package)}(?![\w\-])", lowered):
            add(skill)
    return found


def _scan_listing(entries, prefix: str, repo: dict) -> Tuple[List[dict], List[str], List[str]]:
    """From a directory listing: config-file evidence, manifest paths, sub-directory names."""
    records: List[dict] = []
    manifests: List[str] = []
    directories: List[str] = []
    if not isinstance(entries, list):
        return records, manifests, directories
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
            continue
        name = entry["name"]
        lowered = name.lower()
        for pattern, skill in CONFIG_FILES:
            if pattern.match(name):
                records.append(_record(skill, "config", repo, f"{prefix}{name}"))
                break
        if entry.get("type") == "file" and lowered in MANIFESTS:
            manifests.append(name)
        elif entry.get("type") == "dir":
            directories.append(name)
    order = list(MANIFESTS)
    manifests.sort(key=lambda item: order.index(item.lower()))
    return records, manifests[:MAX_MANIFESTS_PER_DIRECTORY], directories


async def _scan_repo(repo: dict, budget: _Budget, state: dict) -> List[dict]:
    owner = quote(repo.get("ownerLogin", ""), safe="")
    name = quote(repo.get("name", ""), safe="")
    base = f"{github_analyzer.GITHUB_API}/repos/{owner}/{name}"
    used = 0
    records: List[dict] = []

    async def fetch(url: str):
        nonlocal used
        if state["stop"]:
            return None
        if used >= MAX_REQUESTS_PER_REPO or not budget.take():
            state["truncated"] = True
            return None
        used += 1
        try:
            return await github_analyzer.github_request(url)
        except github_analyzer.GitHubAPIError as error:
            if error.status_code == 429:
                state["truncated"] = True
                state["stop"] = True
            return None

    async def read_manifests(prefix: str, manifests: List[str]):
        for manifest in manifests:
            data = await fetch(f"{base}/contents/{quote(prefix + manifest, safe='/')}")
            if not isinstance(data, dict) or data.get("encoding") != "base64":
                continue
            size = data.get("size")
            if isinstance(size, int) and size > MAX_MANIFEST_BYTES:
                continue
            try:
                text = base64.b64decode(re.sub(r"\s+", "", data.get("content", "")), validate=True).decode("utf-8", errors="replace")
            except (ValueError, TypeError):
                continue
            ecosystem = MANIFESTS[manifest.lower()]
            for skill in scan_manifest(ecosystem, text):
                records.append(_record(skill, "dependency", repo, f"{prefix}{manifest}"))

    root = await fetch(f"{base}/contents")
    root_records, root_manifests, root_dirs = _scan_listing(root, "", repo)
    records.extend(root_records)
    await read_manifests("", root_manifests)

    subdirectories = [d for d in root_dirs if d.lower() in COMMON_SUBDIRECTORIES][:MAX_SUBDIRECTORIES]
    for directory in subdirectories:
        listing = await fetch(f"{base}/contents/{quote(directory, safe='')}")
        sub_records, sub_manifests, _ = _scan_listing(listing, f"{directory}/", repo)
        records.extend(sub_records)
        await read_manifests(f"{directory}/", sub_manifests)
    return records


async def collect_manifest_evidence(repositories: List[dict]) -> Tuple[List[dict], bool]:
    """Scan the most recently updated non-fork repositories. Returns (records, truncated)."""
    has_token = bool(os.getenv("GITHUB_TOKEN"))
    max_repos = MAX_EVIDENCE_REPOS_WITH_TOKEN if has_token else MAX_EVIDENCE_REPOS_NO_TOKEN
    budget = _Budget(REQUEST_BUDGET_WITH_TOKEN if has_token else REQUEST_BUDGET_NO_TOKEN)
    state = {"truncated": False, "stop": False}
    targets = [repo for repo in repositories if isinstance(repo, dict) and not repo.get("isFork")][:max_repos]
    results = await asyncio.gather(*(_scan_repo(repo, budget, state) for repo in targets), return_exceptions=True)
    records: List[dict] = []
    for result in results:
        if isinstance(result, list):
            records.extend(result)
        elif isinstance(result, Exception):
            state["truncated"] = True
    return records, state["truncated"]
