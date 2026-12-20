"""Skill vocabulary shared by GitHub evidence collection and skill verification.

Responsibilities:
  * normalise skill names ("ReactJS", "react.js", "React" -> "react");
  * scan free text (README, repo description) for known technologies;
  * say which resume skills can never be proven from public repositories
    (soft skills, methodologies, generic concepts) so they are excluded from
    the verification percentage instead of counting as "unverified".

Deterministic on purpose: a hiring tool should be able to explain exactly why a
skill was or was not marked as evidenced.
"""
import re
from functools import lru_cache
from typing import Dict, Iterable, List, Set, Tuple

# (display name, aliases, safe_for_text_scan)
# safe_for_text_scan=False for words that are also ordinary English
# ("go", "swift", "express", "spring"...). Those are only trusted when they come
# from structured sources (language stats, topics, dependency files).
_RAW_ENTRIES: List[Tuple[str, Tuple[str, ...], bool]] = [
    # Languages
    ("Python", ("py", "python3"), True),
    ("JavaScript", ("js", "ecmascript", "es6", "es2015"), True),
    ("TypeScript", ("ts",), True),
    ("Java", (), True),
    ("C", (), False),
    ("C++", ("cpp", "cplusplus"), True),
    ("C#", ("csharp", "c sharp"), True),
    ("Go", ("golang",), False),
    ("Rust", (), True),
    ("Ruby", (), True),
    ("PHP", (), True),
    ("Swift", (), False),
    ("Kotlin", (), True),
    ("Scala", (), True),
    ("R", (), False),
    ("MATLAB", (), True),
    ("Dart", (), True),
    ("Perl", (), True),
    ("Lua", (), True),
    ("Haskell", (), True),
    ("Elixir", (), True),
    ("Shell", ("bash", "shell scripting", "zsh", "sh"), False),
    ("PowerShell", (), True),
    ("SQL", ("plsql", "pl/sql", "t-sql", "tsql"), True),
    ("HTML", ("html5",), True),
    ("CSS", ("css3",), True),
    ("SCSS", ("sass",), True),
    ("Solidity", (), True),
    ("Objective-C", ("objective c", "objc"), True),
    # Frontend
    ("React", ("react.js", "reactjs", "react js"), True),
    ("Next.js", ("nextjs", "next js", "next"), False),
    ("Vue", ("vue.js", "vuejs", "vue js"), True),
    ("Nuxt", ("nuxt.js", "nuxtjs"), True),
    ("Angular", ("angularjs", "angular.js", "angular js"), True),
    ("Svelte", ("sveltekit",), True),
    ("Redux", ("redux toolkit",), True),
    ("Tailwind CSS", ("tailwind", "tailwindcss"), True),
    ("Bootstrap", (), True),
    ("Material UI", ("mui", "material-ui"), True),
    ("jQuery", (), True),
    ("Vite", (), True),
    ("Webpack", (), True),
    ("React Native", (), True),
    ("Flutter", (), True),
    ("Electron", (), True),
    ("Three.js", ("threejs", "three js"), True),
    ("D3.js", ("d3", "d3js"), True),
    # Backend
    ("Node.js", ("node", "nodejs", "node js"), True),
    ("Express", ("express.js", "expressjs", "express js"), False),
    ("Django", (), True),
    ("Flask", (), True),
    ("FastAPI", ("fast api",), True),
    ("Spring Boot", ("springboot", "spring-boot"), True),
    ("Spring", ("spring framework",), False),
    ("NestJS", ("nest.js", "nest js"), True),
    ("Laravel", (), True),
    ("Rails", ("ruby on rails", "ror"), True),
    ("ASP.NET", ("asp.net", "aspnet", "asp.net core"), True),
    (".NET", ("dotnet", ".net core", "net core"), True),
    ("GraphQL", (), True),
    ("REST API", ("rest", "restful", "restful api", "rest apis", "restful apis", "rest api development"), True),
    ("gRPC", (), True),
    ("WebSocket", ("websockets", "socket.io", "socketio"), True),
    ("Celery", (), True),
    # Data / ML
    ("Machine Learning", ("ml",), True),
    ("Deep Learning", ("dl",), True),
    ("NLP", ("natural language processing",), True),
    ("Computer Vision", ("cv",), True),
    ("TensorFlow", ("tf",), True),
    ("PyTorch", ("torch",), True),
    ("Keras", (), True),
    ("scikit-learn", ("sklearn", "scikit learn"), True),
    ("Pandas", (), True),
    ("NumPy", (), True),
    ("Matplotlib", (), True),
    ("OpenCV", ("opencv-python", "cv2"), True),
    ("Hugging Face", ("huggingface", "transformers"), True),
    ("LangChain", (), True),
    ("Streamlit", (), True),
    ("Jupyter", ("jupyter notebook",), True),
    ("Spark", ("apache spark", "pyspark"), True),
    ("Hadoop", (), True),
    ("Kafka", ("apache kafka",), True),
    ("Airflow", ("apache airflow",), True),
    ("Tableau", (), True),
    ("Power BI", ("powerbi",), True),
    # Databases
    ("MongoDB", ("mongo",), True),
    ("Mongoose", (), True),
    ("PostgreSQL", ("postgres", "psql"), True),
    ("MySQL", (), True),
    ("SQLite", ("sqlite3",), True),
    ("Redis", (), True),
    ("Elasticsearch", ("elastic search",), True),
    ("Firebase", (), True),
    ("Supabase", (), True),
    ("DynamoDB", (), True),
    ("Cassandra", (), True),
    ("Prisma", (), True),
    ("Sequelize", (), True),
    ("SQLAlchemy", (), True),
    # DevOps / cloud
    ("Docker", ("dockerfile", "docker compose", "docker-compose"), True),
    ("Kubernetes", ("k8s",), True),
    ("AWS", ("amazon web services",), True),
    ("Azure", ("microsoft azure",), True),
    ("GCP", ("google cloud", "google cloud platform"), True),
    ("Terraform", (), True),
    ("Ansible", (), True),
    ("Jenkins", (), True),
    ("GitHub Actions", ("github action",), True),
    ("CI/CD", ("cicd", "ci cd", "ci/cd pipelines"), True),
    ("Linux", (), True),
    ("Nginx", (), True),
    # Testing
    ("Jest", (), True),
    ("Pytest", (), True),
    ("JUnit", (), True),
    ("Selenium", (), True),
    ("Cypress", (), True),
    ("Mocha", (), True),
    # Mobile / other
    ("Android", ("android development",), True),
    ("iOS", ("ios development",), True),
    ("Unity", (), False),
    ("Blockchain", ("web3",), True),
]

# Skills that cannot be demonstrated by public repositories. They are shown to
# the recruiter as "not assessable" and never lower the verification percentage.
_NON_ASSESSABLE = {
    "communication", "leadership", "teamwork", "team work", "collaboration", "team player",
    "problem solving", "problem-solving", "critical thinking", "creativity", "adaptability",
    "time management", "project management", "management", "public speaking", "presentation",
    "presentation skills", "analytical skills", "interpersonal skills", "mentoring",
    "agile", "scrum", "kanban", "jira", "confluence", "waterfall",
    "microsoft office", "ms office", "office", "excel", "ms excel", "powerpoint", "word",
    "git", "github", "version control", "gitlab", "bitbucket",
    "data structures", "algorithms", "data structures and algorithms", "dsa", "oop",
    "object oriented programming", "object-oriented programming", "design patterns",
    "system design", "debugging", "code review", "software development", "web development",
}

# A strong signal for one skill also evidences closely related concepts.
IMPLIES: Dict[str, Tuple[str, ...]] = {
    "tensorflow": ("machine learning", "deep learning"),
    "pytorch": ("machine learning", "deep learning"),
    "keras": ("machine learning", "deep learning"),
    "scikit-learn": ("machine learning",),
    "hugging face": ("machine learning", "nlp"),
    "opencv": ("computer vision",),
    "express": ("node.js", "rest api"),
    "nestjs": ("node.js", "rest api"),
    "fastapi": ("rest api",),
    "flask": ("rest api",),
    "spring boot": ("java", "spring", "rest api"),
    "next.js": ("react",),
    "react native": ("react",),
    "nuxt": ("vue",),
    "mongoose": ("mongodb",),
    "typescript": ("javascript",),
}


def _compact(value: str) -> str:
    return re.sub(r"[\s._\-]+", "", value.lower())


def _build_tables():
    alias_to_canon: Dict[str, str] = {}
    compact_to_canon: Dict[str, str] = {}
    display: Dict[str, str] = {}
    text_safe: Set[str] = set()
    for name, aliases, safe in _RAW_ENTRIES:
        canon = name.lower()
        display[canon] = name
        if safe:
            text_safe.add(canon)
        for alias in (name, *aliases):
            alias_to_canon[alias.lower()] = canon
            compact_to_canon.setdefault(_compact(alias), canon)
    return alias_to_canon, compact_to_canon, display, text_safe


_ALIAS_TO_CANON, _COMPACT_TO_CANON, _DISPLAY, _TEXT_SAFE = _build_tables()
KNOWN_SKILLS: Set[str] = set(_DISPLAY)


def canonical_skill(raw: str) -> str:
    """Return the canonical (lower-case) key for a skill name."""
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"\s+", " ", raw.strip().lower())
    if cleaned in _ALIAS_TO_CANON:
        return _ALIAS_TO_CANON[cleaned]
    compact = _compact(cleaned)
    if compact and compact in _COMPACT_TO_CANON:
        return _COMPACT_TO_CANON[compact]
    return cleaned


def display_name(canonical: str) -> str:
    return _DISPLAY.get(canonical, canonical.title() if canonical else canonical)


def is_non_assessable(canonical: str) -> bool:
    return canonical in _NON_ASSESSABLE or _compact(canonical) in {_compact(s) for s in _NON_ASSESSABLE}


def expand_implied(canonical: str) -> Tuple[str, ...]:
    return IMPLIES.get(canonical, ())


# Aliases that are fine as structured evidence (topics, dependency names) but are
# ordinary English words in README prose.
_TEXT_EXCLUDED_ALIASES = {"rest", "node", "torch", "spark", "transformers", "mongo", "net core"}


@lru_cache(maxsize=1)
def _text_patterns() -> List[Tuple[str, "re.Pattern[str]"]]:
    patterns = []
    for name, aliases, safe in _RAW_ENTRIES:
        if not safe:
            continue
        canon = name.lower()
        for alias in {name.lower(), *[a.lower() for a in aliases]}:
            if len(alias) < 3 and alias not in {"c#"}:
                continue  # "ml", "dl", "cv", "tf", "ts", "js" are too ambiguous in prose
            if alias in _TEXT_EXCLUDED_ALIASES:
                continue
            # Not preceded/followed by word characters or the symbols that extend a name
            # (c++, c#, .net, node.js, next.js).
            patterns.append((canon, re.compile(rf"(?<![\w+#.]){re.escape(alias)}(?![\w+#])", re.IGNORECASE)))
    return patterns


def extract_skills_from_text(text: str, limit: int = 25) -> List[str]:
    """Canonical skills mentioned in free text. Weak evidence: mention only."""
    if not isinstance(text, str) or not text.strip():
        return []
    sample = text[:20000]
    found: List[str] = []
    for canon, pattern in _text_patterns():
        if canon not in found and pattern.search(sample):
            found.append(canon)
            if len(found) >= limit:
                break
    return found


def canonicalize_many(values: Iterable[str]) -> List[str]:
    seen: List[str] = []
    for value in values or []:
        canon = canonical_skill(value)
        if canon and canon not in seen:
            seen.append(canon)
    return seen
