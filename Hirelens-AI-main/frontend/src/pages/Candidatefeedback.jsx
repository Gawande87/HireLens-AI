import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../api/axiosInstance';
import { useAuth } from '../context/AuthContext';

export default function CandidateFeedback() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [items, setItems] = useState(null);
  const [interviews, setInterviews] = useState([]);
  const [applications, setApplications] = useState([]);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [appealNotes, setAppealNotes] = useState({});
  const [submittingAppealId, setSubmittingAppealId] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const [isErasing, setIsErasing] = useState(false);

  const candidateId = user?.id || user?._id;
  const isRecruiter = user?.role === 'recruiter' || user?.role === 'admin';

  const loadData = () => {
    if (!candidateId) return;
    api.get(`/candidates/${candidateId}/feedback`)
      .then((r) => setItems(r.data))
      .catch(() => setError('Could not load feedback.'));

    api.get('/interviews')
      .then((r) => setInterviews(r.data || []))
      .catch(() => {});

    if (!isRecruiter) {
      api.get('/jobs/applications/mine')
        .then((r) => setApplications(r.data || []))
        .catch(() => {});
    }
  };

  useEffect(() => {
    loadData();
  }, [candidateId, isRecruiter]);

  const completedInterviews = interviews.filter((iv) => iv.status === 'completed');

  const handleAppealSubmit = async (appId) => {
    const reason = appealNotes[appId] || '';
    if (reason.trim().length < 10) {
      setError('Appeal reason must be at least 10 characters.');
      return;
    }
    setError('');
    setSuccess('');
    setSubmittingAppealId(appId);
    try {
      await api.post(`/jobs/applications/${appId}/appeal`, { reason: reason.trim() });
      setSuccess('Adverse action appeal submitted successfully. A recruiter has been notified for human review.');
      setAppealNotes((prev) => ({ ...prev, [appId]: '' }));
      loadData();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to submit adverse action appeal.');
    } finally {
      setSubmittingAppealId('');
    }
  };

  const handleExportData = async () => {
    setIsExporting(true);
    setError('');
    setSuccess('');
    try {
      const res = await api.get('/candidates/me/export', { responseType: 'blob' });
      const blob = new Blob([res.data], { type: 'application/json' });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `hirelens_data_export_${candidateId}.json`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      setSuccess('GDPR Article 20 data package exported successfully.');
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to export candidate data.');
    } finally {
      setIsExporting(false);
    }
  };

  const handleEraseAccount = async () => {
    if (!window.confirm("CAUTION: This will permanently erase your HireLens profile, resumes, interviews, scores, and application history under GDPR Article 17. This action cannot be undone. Are you absolutely sure?")) {
      return;
    }
    setIsErasing(true);
    setError('');
    try {
      await api.delete('/candidates/me/erase');
      if (logout) await logout();
      navigate('/login');
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to execute GDPR account erasure.');
      setIsErasing(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 p-6 text-slate-900">
      <div className="mx-auto max-w-3xl space-y-6">
        <Link to={isRecruiter ? '/recruiter/dashboard' : '/dashboard'} className="text-sm font-semibold text-indigo-600 hover:underline">← Dashboard</Link>
        <div>
          <h1 className="text-3xl font-bold text-slate-900">{isRecruiter ? 'Published Candidate Feedback' : 'My Interview Feedback & Verified Receipts'}</h1>
          <p className="text-xs text-slate-500 mt-1">Review verified interview submissions, recruiter decisions, and constructive evaluations.</p>
        </div>

        {error && <p className="text-sm font-medium text-rose-600">{error}</p>}
        {success && <p className="text-sm font-medium text-emerald-600 bg-emerald-50 border border-emerald-200 rounded-lg p-3">{success}</p>}

        {/* Verified Technical Interview Completion Receipts for Candidates */}
        {!isRecruiter && completedInterviews.length > 0 && (
          <div className="space-y-3">
            <h2 className="text-sm font-bold uppercase tracking-wider text-slate-700">Verified Interview Completion Receipts</h2>
            {completedInterviews.map((iv) => (
              <div key={iv._id} className="rounded-2xl border border-emerald-200 bg-white p-5 shadow-xs space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-bold text-slate-900 text-base">{iv.jobTitle}</span>
                    <p className="text-xs text-slate-500">
                      Completed & Sealed: {iv.completedAt ? new Date(iv.completedAt).toLocaleString() : 'Recently'}
                    </p>
                  </div>
                  <span className="rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 px-3 py-1 text-xs font-semibold flex items-center gap-1">
                    <span>✓</span> Verified Submission
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1 text-xs text-slate-600">
                  <div className="rounded-lg bg-slate-50 p-2 border border-slate-100">
                    <span className="text-slate-400 block text-[10px] uppercase">Questions Answered</span>
                    <span className="font-semibold text-slate-800">{iv.questions?.length || 6} Questions</span>
                  </div>
                  <div className="rounded-lg bg-slate-50 p-2 border border-slate-100">
                    <span className="text-slate-400 block text-[10px] uppercase">Review Status</span>
                    <span className="font-semibold text-indigo-700">
                      {iv.rubricEvaluation?.recommendation ? `Evaluated (${iv.rubricEvaluation.overallScore || 0}/100)` : 'Under Human Recruiter Review'}
                    </span>
                  </div>
                  <div className="rounded-lg bg-slate-50 p-2 border border-slate-100 col-span-2 sm:col-span-1">
                    <span className="text-slate-400 block text-[10px] uppercase">Proctoring Storage</span>
                    <span className="font-semibold text-emerald-700">0 Frames Stored (In-Memory Only)</span>
                  </div>
                </div>

                {iv.rubricEvaluation?.breakdown && (
                  <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-slate-900 space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-slate-800 uppercase tracking-wide">Multi-Vector Composite Breakdown</span>
                      <span className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-indigo-700 font-mono text-[11px] font-semibold">
                        Overall: {iv.rubricEvaluation.overallScore}/100
                      </span>
                    </div>
                    <div className="grid grid-cols-5 gap-2 text-center text-[11px] pt-1">
                      <div className="rounded-lg bg-white p-2 border border-slate-200 shadow-2xs">
                        <span className="text-slate-500 block text-[9px] uppercase font-medium">Code (40%)</span>
                        <span className="font-bold text-emerald-700">{iv.rubricEvaluation.breakdown.code}%</span>
                      </div>
                      <div className="rounded-lg bg-white p-2 border border-slate-200 shadow-2xs">
                        <span className="text-slate-500 block text-[9px] uppercase font-medium">Arch (25%)</span>
                        <span className="font-bold text-sky-700">{iv.rubricEvaluation.breakdown.architecture}%</span>
                      </div>
                      <div className="rounded-lg bg-white p-2 border border-slate-200 shadow-2xs">
                        <span className="text-slate-500 block text-[9px] uppercase font-medium">Comm (15%)</span>
                        <span className="font-bold text-amber-700">{iv.rubricEvaluation.breakdown.communication}%</span>
                      </div>
                      <div className="rounded-lg bg-white p-2 border border-slate-200 shadow-2xs">
                        <span className="text-slate-500 block text-[9px] uppercase font-medium">GitHub (10%)</span>
                        <span className="font-bold text-purple-700">{iv.rubricEvaluation.breakdown.github}%</span>
                      </div>
                      <div className="rounded-lg bg-white p-2 border border-slate-200 shadow-2xs">
                        <span className="text-slate-500 block text-[9px] uppercase font-medium">Integrity (10%)</span>
                        <span className="font-bold text-teal-700">{iv.rubricEvaluation.breakdown.integrity}%</span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Decisions & Feedback */}
        <div className="space-y-3">
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-700">Decisions & Evaluations</h2>
          {items?.length === 0 && <p className="text-slate-500 text-sm">No feedback published yet.</p>}
          {items?.map((f) => {
            const matchingApp = !isRecruiter && applications.find(
              (a) => (a.jobId?._id || a.jobId) === (f.jobId?._id || f.jobId)
            );

            return (
              <div key={f._id} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm space-y-3">
                <div className="flex items-center justify-between">
                  <p className="font-bold text-slate-900">
                    {isRecruiter && f.candidateId?.name ? `${f.candidateId.name} — ` : ''}{f.jobId?.title}
                  </p>
                  <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ${
                    f.decision === 'selected' ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' : 'bg-rose-100 text-rose-800 border border-rose-200'
                  }`}>{f.decision === 'selected' ? 'Selected / Offer Extended' : 'Not Selected'}</span>
                </div>
                <p className="text-sm leading-relaxed text-slate-700 whitespace-pre-wrap">{f.text}</p>
                {f.decision === 'selected' && (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-emerald-50 border border-emerald-200 p-3.5 text-xs text-emerald-800">
                    <div className="flex items-center gap-2">
                      <span className="text-base">📄</span>
                      <span><strong>Official Vector PDF Offer Letter:</strong> A signed vector PDF offer package has been dynamically generated and dispatched to your registered email address.</span>
                    </div>
                    <a
                      href={`/api/jobs/applications/${f.jobId?._id || f.jobId}/offer-letter`}
                      target="_blank"
                      rel="noreferrer"
                      className="shrink-0 rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white shadow-2xs hover:bg-emerald-500 transition text-center"
                    >
                      Download PDF Offer →
                    </a>
                  </div>
                )}

                {/* Candidate Adverse Action Appeal Flow (Invariant 1 & 5) */}
                {!isRecruiter && f.decision !== 'selected' && matchingApp && (
                  <div className="pt-2 border-t border-slate-100">
                    {matchingApp.appealStatus === 'requested' && (
                      <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3.5 text-xs text-amber-900 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-amber-800 flex items-center gap-1.5">
                            <span>⏳</span> Adverse Action Appeal Pending Recruiter Review
                          </span>
                          <span className="rounded-full bg-amber-100 border border-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-800 uppercase">
                            Under Review
                          </span>
                        </div>
                        <p className="text-slate-700 italic">"{matchingApp.appealReason}"</p>
                        {matchingApp.appealSubmittedAt && (
                          <p className="text-[10px] text-slate-500">Submitted: {new Date(matchingApp.appealSubmittedAt).toLocaleString()}</p>
                        )}
                      </div>
                    )}

                    {matchingApp.appealStatus === 'reviewed' && (
                      <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-3.5 text-xs text-sky-900 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-sky-800 flex items-center gap-1.5">
                            <span>⚖️</span> Recruiter Appeal Adjudication Completed
                          </span>
                          <span className="rounded-full bg-sky-100 border border-sky-200 px-2 py-0.5 text-[10px] font-bold text-sky-800 uppercase">
                            Adjudicated
                          </span>
                        </div>
                        <p className="text-slate-700">{matchingApp.humanReviewNotes || 'Your adverse action appeal was reviewed by our recruiting team.'}</p>
                      </div>
                    )}

                    {(!matchingApp.appealStatus || matchingApp.appealStatus === 'none') && (
                      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                            Request Adverse Action Appeal (GDPR Art 22)
                          </span>
                          <span className="text-[11px] text-slate-500">
                            {(appealNotes[matchingApp._id] || '').length}/1000 characters
                          </span>
                        </div>
                        <p className="text-xs text-slate-600">
                          You are entitled to human review and adjudication of automated hiring determinations. Provide factual context, updated portfolio links, or architectural justifications.
                        </p>
                        <textarea
                          rows={3}
                          maxLength={1000}
                          placeholder="Explain why this decision should be reviewed (minimum 10 characters)..."
                          value={appealNotes[matchingApp._id] || ''}
                          onChange={(e) => setAppealNotes((prev) => ({ ...prev, [matchingApp._id]: e.target.value }))}
                          className="w-full rounded-lg border border-slate-300 bg-white p-2.5 text-xs text-slate-900 placeholder-slate-400 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 outline-none"
                        />
                        <div className="flex justify-end">
                          <button
                            type="button"
                            disabled={submittingAppealId === matchingApp._id || (appealNotes[matchingApp._id] || '').trim().length < 10}
                            onClick={() => handleAppealSubmit(matchingApp._id)}
                            className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50 transition shadow-2xs"
                          >
                            {submittingAppealId === matchingApp._id ? 'Submitting Appeal…' : 'Submit Human Review Appeal →'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Self-Service GDPR Compliance & Data Privacy Center (Invariants 3 & 4) */}
        {!isRecruiter && (
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <span>🛡️</span> Data Privacy & Self-Service GDPR Rights
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Exercise statutory rights under GDPR Articles 17 (Right to Erasure) & 20 (Right to Data Portability).
                </p>
              </div>
              <span className="rounded-full bg-slate-100 border border-slate-200 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                GDPR Compliant
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
              {/* Article 20: Data Portability */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col justify-between space-y-3">
                <div>
                  <span className="text-xs font-bold text-slate-800 uppercase tracking-wide block">
                    Article 20 — Data Portability
                  </span>
                  <p className="text-xs text-slate-600 mt-1">
                    Export your complete HireLens archive in structured JSON format including profile, applications, interview questions, responses, code evaluations, and score audits.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="gdpr-export-btn"
                  disabled={isExporting}
                  onClick={handleExportData}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 shadow-2xs hover:bg-slate-50 transition"
                >
                  <span>📥</span>
                  {isExporting ? 'Exporting Archive…' : 'Export My Data (GDPR Art 20) ↓'}
                </button>
              </div>

              {/* Article 17: Right to Erasure */}
              <div className="rounded-xl border border-rose-100 bg-rose-50/40 p-4 flex flex-col justify-between space-y-3">
                <div>
                  <span className="text-xs font-bold text-rose-800 uppercase tracking-wide block">
                    Article 17 — Right to Erasure
                  </span>
                  <p className="text-xs text-slate-600 mt-1">
                    Permanently erase all personal data, resumes, interview transcripts, and scores across all systems. This action is immediate and non-reversible.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="gdpr-erase-btn"
                  disabled={isErasing}
                  onClick={handleEraseAccount}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 shadow-2xs hover:bg-rose-100 transition"
                >
                  <span>🗑️</span>
                  {isErasing ? 'Erasing Account…' : 'Erase My Account & Data (GDPR Art 17)'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


