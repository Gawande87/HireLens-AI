# HireLens AI — Setup & Implementation Guide

## 1. Prerequisites
- Node.js (v18.x+) & npm
- Python (3.10+) & pip
- MongoDB running on port 27017 (`mongodb://127.0.0.1:27017/ai_recruitment`)
- Gemini API Key from Google AI Studio

## 2. Environment Configuration
From the project folder: `HireLens-AI-main/ai-recruitment-integrated/ai-recruitment/`

- Backend: Copy `backend/.env.example` -> `backend/.env`
- AI Service: Copy `ai-service/.env.example` -> `ai-service/.env` (insert your `GEMINI_API_KEY`)
- Frontend: Copy `frontend/.env.example` -> `frontend/.env`

## 3. Run the Services (3 Terminals)

# Terminal 1: AI Service (Port 8000)
cd ai-service
python -m venv .venv
.\.venv\Scripts\Activate.ps1       # On Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --port 8000 --reload

# Terminal 2: Backend (Port 5000)
cd backend
npm install
npm run dev

# Terminal 3: Frontend (Port 5173)
cd frontend
npm install
npm run dev

Open browser: http://localhost:5173

## 4. Automated Resume, GitHub, and Screening Flow

- Candidates upload a PDF or DOCX resume from their dashboard.
- The backend parses the resume, extracts skills/experience/projects, detects the public GitHub handle, and analyzes public repositories automatically.
- When the candidate applies to a job, the backend queues automatic screening and stores an advisory score against the candidate and job.
- Recruiters receive the application in their candidate queue, review the parsed resume and GitHub evidence, and can enter a separate human evaluation score from the candidate dossier.
- GitHub evidence and interview integrity signals are advisory and never replace the recruiter's decision.

## 5. Recruiter Screening & Integrity Reports

- Create jobs with comma-separated required skills in **Recruiter → Candidates**. Applications are screened in the background when `AUTO_SCREENING` is enabled (default: on). Screening requires a parsed candidate resume and at least one required skill.
- Use the job screening settings to configure the skill list, automatic screening, and shortlist threshold. **Run screening now** queues a re-screen of the job's applications; results remain recommendations and never change application decisions.
- During interviews, integrity events are recorded as advisory signals. Recruiters can view and download the JSON integrity log after an interview is completed; logs are withheld during an active interview.
- Live integrity alert emails require SMTP settings in `backend/.env`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS`. Set `SMTP_SECURE=true` when the SMTP provider requires TLS and optionally set `MAIL_FROM` and `CLIENT_ORIGIN`. Without SMTP credentials, alerts remain visible in the recruiter interface but are not emailed.
