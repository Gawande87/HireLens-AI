import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axiosInstance';
import { evidenceLabel } from '../utils/integrityEvidence';
const LABELS = {
  multiple_faces: 'Multiple faces', face_absent: 'Face absent > 5s',
  phone_detected: 'Phone-like object', looking_away: 'Looking away > 6s',
  tab_switch: 'Tab / window switch', gaze_away: 'Gaze off-screen (advisory)',
};
const field = 'rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:ring-1 focus:ring-indigo-600 outline-none';
const isSafeGithubUrl = (url) => typeof url === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+/.test(url);
const applicationScoreFrom = (score) => {
  const weights = Object.fromEntries(
    Object.entries(score?.weights || {}).filter(([key]) => key !== 'interview' && key !== 'githubVerification')
  );
  const total = Object.values(weights).reduce((sum, value) => sum + Number(value || 0), 0);
  if (!total) return null;
  return Math.round(Object.entries(weights).reduce(
    (sum, [key, weight]) => sum + Number(score.breakdown?.[key] || 0) * (Number(weight) / total),
    0
  ) * 100) / 100;
};

export default function RecruiterCandidates() {
  const [jobs, setJobs] = useState([]);
  const [jobId, setJobId] = useState('');
  const [newJob, setNewJob] = useState('');
  const [newJobSkills, setNewJobSkills] = useState('');
  const [newJobNiceSkills, setNewJobNiceSkills] = useState('');
  const [newJobAutoScreen, setNewJobAutoScreen] = useState(true);
  const [requiredSkillsInput, setRequiredSkillsInput] = useState('');
  const [niceToHaveInput, setNiceToHaveInput] = useState('');
  const [autoScreen, setAutoScreen] = useState(true);
  const [shortlistThreshold, setShortlistThreshold] = useState(70);
  const [savingScreeningSettings, setSavingScreeningSettings] = useState(false);
  const [runningScreening, setRunningScreening] = useState(false);
  const [screeningMessage, setScreeningMessage] = useState('');
  // Bulk feedback
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkDecision, setBulkDecision] = useState('rejected');
  const [bulkNotes, setBulkNotes] = useState('');
  const [bulkSending, setBulkSending] = useState(false);
  const [bulkResult, setBulkResult] = useState(null);
  const [bulkDrafts, setBulkDrafts] = useState(null); // null = not previewing; else [{candidateId,name,ok,text,error}]
  const [bulkPreviewing, setBulkPreviewing] = useState(false);
  const [sort, setSort] = useState('score');
  const [minScore, setMinScore] = useState(0);
  const [rows, setRows] = useState([]);
  const [applications, setApplications] = useState([]);
  const [report, setReport] = useState(null);
  const [manualScore, setManualScore] = useState('');
  const [manualNotes, setManualNotes] = useState('');
  const [savingManualScore, setSavingManualScore] = useState(false);
  const [dossierTab, setDossierTab] = useState('overview');
  const [fb, setFb] = useState({ decision: 'rejected', notes: '' });
  const [fbText, setFbText] = useState('');
  const [fbDraft, setFbDraft] = useState(''); // editable draft, nothing is sent until the recruiter publishes
  const [previewingFb, setPreviewingFb] = useState(false);
  const [liveSkillMatch, setLiveSkillMatch] = useState(null);
  const [matchingSkills, setMatchingSkills] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reviewNotes, setReviewNotes] = useState({});
  const [reviewingAppealId, setReviewingAppealId] = useState('');
  const [downloadingResume, setDownloadingResume] = useState(false);
  const [talentPool, setTalentPool] = useState([]);
  const [assigningJobId, setAssigningJobId] = useState('');

  const loadJobs = () =>
    api.get('/jobs').then((r) => {
      setJobs(r.data);
      if (!jobId && r.data[0]) setJobId(r.data[0]._id);
      else if (!jobId) setJobId('talent-pool');
    });
  useEffect(() => {
    loadJobs();
    api.get('/candidates/talent-pool')
      .then((r) => setTalentPool(r.data || []))
      .catch(() => {});
  }, []); // eslint-disable-line

  useEffect(() => {
    if (!jobId || jobId === 'talent-pool') return;
    api.get(`/jobs/${jobId}/candidates`, { params: { sort, minScore } })
      .then((r) => setRows(r.data.candidates))
      .catch(() => setError('Could not load candidates.'));
  }, [jobId, sort, minScore]);

  useEffect(() => {
    if (!jobId || jobId === 'talent-pool') return;
    api.get(`/jobs/${jobId}/applications`)
      .then((r) => setApplications(r.data))
      .catch(() => setError('Could not load job applications.'));
  }, [jobId]);

  useEffect(() => {
    const selectedJob = jobs.find((job) => job._id === jobId);
    if (!selectedJob) return;
    setRequiredSkillsInput((selectedJob.requiredSkills || []).join(', '));
    setNiceToHaveInput((selectedJob.niceToHaveSkills || []).join(', '));
    setAutoScreen(selectedJob.autoScreen !== false);
    setShortlistThreshold(selectedJob.shortlistThreshold ?? 70);
  }, [jobs, jobId]);

  useEffect(() => {
    setSelectedIds([]);
    setBulkResult(null);
    setBulkDrafts(null);
  }, [jobId]);

  const candidateIdOf = (application) => application.candidateId?._id || application.candidateId;
  const MAX_BULK = 50;
  const toggleSelected = (candidateId) => setSelectedIds((current) => (
    current.includes(candidateId) ? current.filter((id) => id !== candidateId) : [...current, candidateId]
  ));
  const allSelectable = applications.map(candidateIdOf).filter(Boolean).slice(0, MAX_BULK);

  const sendBulkFeedback = async () => {
    if (selectedIds.length === 0 || bulkSending) return;
    const verb = bulkDecision === 'selected' ? 'positive (advancing)' : 'regretful (not advancing)';
    if (!window.confirm(`Send ${verb} feedback emails to ${selectedIds.length} candidate(s)? This cannot be undone.`)) return;
    setBulkSending(true);
    setBulkResult(null);
    setError('');
    try {
      const { data } = await api.post(`/jobs/${jobId}/feedback/bulk`, {
        candidateIds: selectedIds,
        decision: bulkDecision,
        interviewNotes: bulkNotes.trim(),
      });
      setBulkResult(data);
      const failed = new Set(data.results.filter((r) => !r.ok).map((r) => r.candidateId));
      setSelectedIds((current) => current.filter((id) => failed.has(id))); // keep only the ones that failed, for retry
    } catch (e) {
      setError(e.response?.data?.error || 'Could not send feedback.');
    } finally {
      setBulkSending(false);
    }
  };

  const previewBulkDrafts = async () => {
    if (selectedIds.length === 0 || bulkPreviewing) return;
    setBulkPreviewing(true);
    setBulkResult(null);
    setError('');
    try {
      const { data } = await api.post(`/jobs/${jobId}/feedback/bulk/preview`, {
        candidateIds: selectedIds,
        decision: bulkDecision,
        interviewNotes: bulkNotes.trim(),
      });
      setBulkDrafts(data.drafts);
    } catch (e) {
      setError(e.response?.data?.error || 'Could not generate drafts.');
    } finally {
      setBulkPreviewing(false);
    }
  };

  const editBulkDraft = (candidateId, text) => setBulkDrafts((current) => current.map((d) => (
    d.candidateId === candidateId ? { ...d, text } : d
  )));
  const removeBulkDraft = (candidateId) => setBulkDrafts((current) => current.filter((d) => d.candidateId !== candidateId));

  const sendReviewedDrafts = async () => {
    const ready = (bulkDrafts || []).filter((d) => d.ok && d.text.trim());
    if (ready.length === 0 || bulkSending) return;
    if (!window.confirm(`Send ${ready.length} reviewed feedback email(s)? This cannot be undone.`)) return;
    setBulkSending(true);
    setError('');
    try {
      const { data } = await api.post(`/jobs/${jobId}/feedback/bulk`, {
        candidateIds: ready.map((d) => d.candidateId),
        decision: bulkDecision,
        interviewNotes: bulkNotes.trim(),
        texts: Object.fromEntries(ready.map((d) => [d.candidateId, d.text.trim()])),
      });
      setBulkResult(data);
      setBulkDrafts(null);
      const failed = new Set(data.results.filter((r) => !r.ok).map((r) => r.candidateId));
      setSelectedIds((current) => current.filter((id) => failed.has(id)));
    } catch (e) {
      setError(e.response?.data?.error || 'Could not send feedback.');
    } finally {
      setBulkSending(false);
    }
  };

  const refreshApplications = async () => {
    if (!jobId || jobId === 'talent-pool') return;
    try {
      const { data } = await api.get(`/jobs/${jobId}/applications`);
      setApplications(data);
    } catch (e) {
      setError(e.response?.data?.error || 'Could not refresh applications.');
    }
  };

  const addJob = async (e) => {
    e.preventDefault();
    const requiredSkills = [...new Set(newJobSkills.split(',').map((skill) => skill.trim()).filter(Boolean))];
    if (!newJob.trim()) {
      setError('Enter a job title.');
      return;
    }
    if (newJobAutoScreen && requiredSkills.length === 0) {
      setError('Add required skills to enable automatic screening for this job.');
      return;
    }
    setError('');
    try {
      const { data } = await api.post('/jobs', {
        title: newJob.trim(),
        requiredSkills,
        niceToHaveSkills: [...new Set(newJobNiceSkills.split(',').map((skill) => skill.trim()).filter(Boolean))],
        autoScreen: newJobAutoScreen,
      });
      setNewJob('');
      setNewJobSkills('');
      setNewJobNiceSkills('');
      await loadJobs();
      setJobId(data._id);
    } catch (e) {
      setError(e.response?.data?.error || 'Could not create job.');
    }
  };

  const saveScreeningSettings = async () => {
    const requiredSkills = [...new Set(requiredSkillsInput.split(',').map((skill) => skill.trim()).filter(Boolean))];
    const threshold = Number(shortlistThreshold);
    if (autoScreen && requiredSkills.length === 0) {
      setError('Add at least one required skill before enabling automatic screening.');
      return;
    }
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
      setError('Shortlist threshold must be between 0 and 100.');
      return;
    }
    setSavingScreeningSettings(true);
    setError('');
    setScreeningMessage('');
    try {
      const { data } = await api.patch(`/jobs/${jobId}`, {
        requiredSkills,
        niceToHaveSkills: [...new Set(niceToHaveInput.split(',').map((skill) => skill.trim()).filter(Boolean))],
        autoScreen,
        shortlistThreshold: threshold,
      });
      setJobs((current) => current.map((job) => job._id === data._id ? data : job));
      setScreeningMessage('Screening settings saved.');
    } catch (e) {
      setError(e.response?.data?.error || 'Could not save screening settings.');
    } finally {
      setSavingScreeningSettings(false);
    }
  };

  const runScreening = async () => {
    if (!requiredSkillsInput.split(',').some((skill) => skill.trim())) {
      setError('Add required skills before running screening.');
      return;
    }
    setRunningScreening(true);
    setError('');
    setScreeningMessage('');
    try {
      const { data } = await api.post(`/jobs/${jobId}/rescreen?force=true`);
      await refreshApplications();
      setScreeningMessage(data.queued > 0
        ? `Screening queued for ${data.queued} application(s). Refresh shortly to see results.`
        : 'No applications were queued. Check that the backend screening service is enabled and applicants have parsed resumes.');
    } catch (e) {
      setError(e.response?.data?.error || 'Could not start automated screening.');
    } finally {
      setRunningScreening(false);
    }
  };

  const openReport = async (candidateId) => {
    setFbText('');
    setFbDraft('');
    setError('');
    try {
      const { data } = await api.get(`/candidates/${candidateId}/report`, { params: { jobId } });
      setReport(data);
      setManualScore(data.manualScore ? String(data.manualScore.weightedScore) : '');
      setManualNotes(data.manualScore?.notes?.[0] || '');
      setLiveSkillMatch(data.skillMatch || null);
      setDossierTab('overview');
      api.get(`/candidates/${candidateId}/feedback`).then((r) => {
        const mine = r.data.find((f) => f.jobId?._id === jobId);
        if (mine) setFbText(mine.text);
      }).catch(() => {});
    } catch (e) {
      setError(e.response?.data?.error || 'Could not load candidate report.');
    }
  };

  const runSkillMatch = async () => {
    if (!report?.resume?.skills?.length || !report?.github?.skills?.length) return;
    setMatchingSkills(true);
    setError('');
    try {
      const { data } = await api.post('/ai/github/match', {
        resumeSkills: report.resume.skills,
        githubSkills: report.github.skills,
      });
      setLiveSkillMatch(data);
    } catch {
      setError('Semantic skill matching failed.');
    } finally {
      setMatchingSkills(false);
    }
  };

  const previewFeedback = async () => {
    setPreviewingFb(true);
    setError('');
    try {
      const { data } = await api.post(`/candidates/${report.candidate._id}/feedback/preview`, {
        jobId, decision: fb.decision, interviewNotes: fb.notes,
      });
      setFbDraft(data.text);
    } catch (e) {
      setError(e.response?.data?.error || 'Could not generate a draft.');
    } finally {
      setPreviewingFb(false);
    }
  };

  // Publishes exactly the text the recruiter reviewed (or wrote). If the box is empty the server generates it.
  const sendFeedback = async () => {
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`/candidates/${report.candidate._id}/feedback`, {
        jobId, decision: fb.decision, interviewNotes: fb.notes,
        ...(fbDraft.trim() ? { text: fbDraft.trim() } : {}),
      });
      setFbText(data.text);
      setFbDraft('');
    } catch (e) {
      setError(e.response?.data?.error || 'Publishing feedback failed.');
    } finally {
      setBusy(false);
    }
  };

  const saveManualScore = async () => {
    const score = Number(manualScore);
    if (!report?.candidate?._id || !Number.isFinite(score) || score < 0 || score > 100) {
      setError('Enter a recruiter score between 0 and 100.');
      return;
    }
    setSavingManualScore(true);
    setError('');
    try {
      const { data } = await api.post(`/jobs/${jobId}/candidates/${report.candidate._id}/score`, {
        weightedScore: score,
        notes: manualNotes.trim(),
      });
      setReport((current) => ({ ...current, manualScore: data }));
      setManualScore(String(data.weightedScore));
      setManualNotes(data.notes?.[0] || '');
      await refreshApplications();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not save the recruiter score.');
    } finally {
      setSavingManualScore(false);
    }
  };

  const updateApplicationStatus = async (applicationId, status) => {
    try {
      await api.patch(`/jobs/applications/${applicationId}/status`, { status });
      const { data } = await api.get(`/jobs/${jobId}/applications`);
      setApplications(data);
    } catch (e) {
      setError(e.response?.data?.error || 'Could not update application status.');
    }
  };

  const toggleJobStatus = async () => {
    const selectedJob = jobs.find((job) => job._id === jobId);
    if (!selectedJob) return;
    try {
      const { data } = await api.patch(`/jobs/${jobId}`, { status: selectedJob.status === 'closed' ? 'open' : 'closed' });
      setJobs((current) => current.map((job) => job._id === data._id ? data : job));
    } catch (e) {
      setError(e.response?.data?.error || 'Could not update job status.');
    }
  };

  const submitAppealReview = async (applicationId, decision = 'approve') => {
    const notes = reviewNotes[applicationId] || '';
    setReviewingAppealId(applicationId);
    setError('');
    try {
      await api.patch(`/jobs/applications/${applicationId}/review-appeal`, { notes, decision });
      const { data } = await api.get(`/jobs/${jobId}/applications`);
      setApplications(data);
      setReviewNotes((prev) => ({ ...prev, [applicationId]: '' }));
    } catch (e) {
      setError(e.response?.data?.error || 'Could not submit appeal review.');
    } finally {
      setReviewingAppealId('');
    }
  };

  const downloadOriginalResume = async (candidateId, fileName) => {
    setDownloadingResume(true);
    setError('');
    try {
      const response = await api.get(`/resume/${candidateId}/file`, {
        responseType: 'blob',
      });
      const blob = new Blob([response.data], {
        type: response.headers['content-type'] || 'application/pdf',
      });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName || `resume_${candidateId}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.response?.data?.error || 'Could not download original resume file.');
    } finally {
      setDownloadingResume(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 p-6 text-slate-900">
      <div className="mx-auto max-w-5xl space-y-6">
        <Link to="/recruiter/dashboard" className="text-sm font-medium text-indigo-600 hover:text-indigo-800 hover:underline">← Dashboard</Link>
        <h1 className="text-3xl font-bold text-slate-900">Ranked candidates</h1>

        {jobs.length === 0 && (
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50/70 p-4 shadow-xs">
            <h2 className="text-sm font-bold text-indigo-900">🚀 Welcome to HireLens Recruiter Portal</h2>
            <p className="text-xs text-indigo-700 mt-1">
              You do not have any active job requisitions yet. Use the form below to create your first requisition (e.g. &quot;Full-Stack Engineer&quot;) or explore candidates from the Open Talent Pool!
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-end gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <select className={field} value={jobId} onChange={(e) => { setJobId(e.target.value); setReport(null); }}>
            <option value="talent-pool">🌐 Open Talent Pool ({talentPool.length} Verified Candidates)</option>
            {jobs.map((j) => <option key={j._id} value={j._id}>{j.title}</option>)}
          </select>
          <select className={field} value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="score">Sort: score</option>
            <option value="name">Sort: name</option>
          </select>
          <label className="text-sm text-slate-700">
            Min score <input type="number" min="0" max="100" className={`${field} w-20 ml-1`} value={minScore}
              onChange={(e) => setMinScore(e.target.value)} />
          </label>
          {jobId && <button type="button" onClick={toggleJobStatus} className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800 hover:bg-amber-100">
            {jobs.find((job) => job._id === jobId)?.status === 'closed' ? 'Reopen job' : 'Close job'}
          </button>}
          <form onSubmit={addJob} className="ml-auto flex flex-wrap items-center gap-2">
            <input aria-label="New job title" className={field} placeholder="New job title" value={newJob} onChange={(e) => setNewJob(e.target.value)} />
            <input aria-label="Required skills" className={field} placeholder="Required skills, comma separated" value={newJobSkills} onChange={(e) => setNewJobSkills(e.target.value)} />
            <input aria-label="Nice-to-have skills" className={field} placeholder="Nice-to-have skills (optional)" value={newJobNiceSkills} onChange={(e) => setNewJobNiceSkills(e.target.value)} />
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input type="checkbox" checked={newJobAutoScreen} onChange={(e) => setNewJobAutoScreen(e.target.checked)} />
              Auto-screen
            </label>
            <button className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 shadow-xs">Add job</button>
          </form>
        </div>

        {error && <p role="alert" className="text-rose-600">{error}</p>}
        {screeningMessage && <p role="status" className="text-sm text-emerald-700">{screeningMessage}</p>}

        {jobId === 'talent-pool' && (
          <section className="space-y-4 rounded-2xl border border-indigo-200 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
                  <span>🌐</span> Open Platform Talent Pool ({talentPool.length} Verified Candidates)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Candidates who registered and uploaded verified technical resumes. Assign them to any of your active requisitions with 1 click.
                </p>
              </div>
            </div>

            {talentPool.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-500">No verified candidates in the talent pool yet.</p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {talentPool.map((candidate) => (
                  <div key={candidate.candidateId} className="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/60 p-4 shadow-xs">
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-900 text-base">{candidate.name}</span>
                        {candidate.githubUsername && (
                          <a
                            href={`https://github.com/${candidate.githubUsername}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs font-semibold text-indigo-600 hover:underline"
                          >
                            @{candidate.githubUsername}
                          </a>
                        )}
                      </div>
                      <p className="text-xs text-slate-500">{candidate.email}</p>

                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {candidate.skills.slice(0, 6).map((sk) => (
                          <span key={sk} className="rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                            {sk}
                          </span>
                        ))}
                        {candidate.skills.length > 6 && (
                          <span className="text-[11px] text-slate-400 self-center">+{candidate.skills.length - 6} more</span>
                        )}
                      </div>
                    </div>

                    <div className="mt-4 pt-3 border-t border-slate-200/80 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-400 truncate max-w-[140px]">
                        {candidate.resumeFileName ? `📄 ${candidate.resumeFileName}` : 'Verified Resume'}
                      </span>
                      {jobs.length > 0 ? (
                        <div className="flex items-center gap-1.5">
                          <select
                            className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700"
                            id={`assign-${candidate.candidateId}`}
                            defaultValue={jobs[0]._id}
                          >
                            {jobs.map((j) => (
                              <option key={j._id} value={j._id}>{j.title}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={async () => {
                              const selectEl = document.getElementById(`assign-${candidate.candidateId}`);
                              const targetJobId = selectEl?.value || jobs[0]._id;
                              try {
                                await api.post(`/candidates/${candidate.candidateId}/assign-job`, { jobId: targetJobId });
                                alert(`Candidate assigned to ${jobs.find(j => j._id === targetJobId)?.title || 'job'} successfully!`);
                                setJobId(targetJobId);
                              } catch (err) {
                                setError(err.response?.data?.error || 'Failed to assign candidate');
                              }
                            }}
                            className="rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white shadow-2xs hover:bg-indigo-700 cursor-pointer"
                          >
                            Assign
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
                          Create a job above to assign
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {jobId && jobId !== 'talent-pool' && <section className="flex flex-wrap items-end gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <label className="min-w-64 flex-1 text-xs text-slate-700">
            Screening skills (comma separated)
            <input className={`${field} mt-1 w-full`} value={requiredSkillsInput}
              onChange={(e) => setRequiredSkillsInput(e.target.value)} />
          </label>
          <label className="min-w-64 flex-1 text-xs text-slate-700">
            Nice-to-have skills (optional, count for less)
            <input className={`${field} mt-1 w-full`} value={niceToHaveInput}
              onChange={(e) => setNiceToHaveInput(e.target.value)} />
          </label>
          <label className="text-xs text-slate-700">
            Shortlist threshold
            <input type="number" min="0" max="100" className={`${field} mt-1 block w-28`} value={shortlistThreshold}
              onChange={(e) => setShortlistThreshold(e.target.value)} />
          </label>
          <label className="flex items-center gap-2 pb-2 text-sm text-slate-700">
            <input type="checkbox" checked={autoScreen} onChange={(e) => setAutoScreen(e.target.checked)} />
            Auto-screen new applications
          </label>
          <button type="button" onClick={saveScreeningSettings} disabled={savingScreeningSettings}
            className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50">
            {savingScreeningSettings ? 'Saving…' : 'Save screening settings'}
          </button>
          <button type="button" onClick={runScreening} disabled={runningScreening || applications.length === 0}
            className="rounded-xl bg-indigo-600 px-3 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50">
            {runningScreening ? 'Queuing…' : 'Run screening now'}
          </button>
          <p className="basis-full text-xs text-slate-500">Screening results are advisory recommendations. They never change an application's stage.</p>
        </section>}

        {jobId && jobId !== 'talent-pool' && <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-semibold text-slate-900">Applications ({applications.length})</h2>
            <button type="button" onClick={refreshApplications}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50">
              Refresh
            </button>
          </div>
          {applications.length > 0 && (
            <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
                  <input
                    type="checkbox"
                    aria-label="Select all candidates"
                    checked={allSelectable.length > 0 && allSelectable.every((id) => selectedIds.includes(id))}
                    onChange={(e) => setSelectedIds(e.target.checked ? allSelectable : [])}
                  />
                  Select all{applications.length > MAX_BULK ? ` (first ${MAX_BULK})` : ''}
                </label>
                <span className="text-xs text-slate-500">{selectedIds.length} selected</span>
                <select aria-label="Feedback type" className={field} value={bulkDecision} onChange={(e) => setBulkDecision(e.target.value)}>
                  <option value="rejected">Not advancing</option>
                  <option value="selected">Advancing</option>
                </select>
                <input
                  aria-label="Note for selected candidates"
                  className={`${field} min-w-56 flex-1`}
                  placeholder="Optional note included in every email"
                  maxLength={3000}
                  value={bulkNotes}
                  onChange={(e) => setBulkNotes(e.target.value)}
                />
                <button
                  type="button"
                  onClick={previewBulkDrafts}
                  disabled={selectedIds.length === 0 || bulkPreviewing || bulkSending}
                  className="rounded-xl bg-indigo-600 px-3 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {bulkPreviewing ? 'Generating drafts…' : `Preview & edit drafts (${selectedIds.length})`}
                </button>
                <button
                  type="button"
                  onClick={sendBulkFeedback}
                  disabled={selectedIds.length === 0 || bulkSending || bulkPreviewing}
                  className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                >
                  {bulkSending ? 'Sending…' : 'Send without review'}
                </button>
              </div>
              <p className="text-xs text-slate-500">
                Each candidate gets personalised feedback by email; replies go to your account email. Up to {MAX_BULK} per send.
              </p>
 {bulkDrafts && (
                <div className="space-y-3 rounded-lg border border-indigo-200 bg-white p-3">
                  <p className="text-xs font-semibold text-slate-900">
                    Review each draft. Edit freely or remove anyone you don&apos;t want to email. Nothing is sent until you click Send.
                  </p>
                  {bulkDrafts.length === 0 && <p className="text-xs text-slate-500">No drafts left.</p>}
                  {bulkDrafts.map((d) => (
                    <div key={d.candidateId} className="space-y-1 rounded-lg border border-slate-200 p-2">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-medium text-slate-900">{d.name || d.candidateId}</p>
                        <button type="button" onClick={() => removeBulkDraft(d.candidateId)}
                          className="text-xs text-slate-500 underline hover:text-rose-600">Remove</button>
                      </div>
                      {d.ok ? (
                        <textarea
                          aria-label={`Feedback draft for ${d.name || d.candidateId}`}
                          rows={4}
                          maxLength={4000}
                          className={`${field} w-full text-xs`}
                          value={d.text}
                          onChange={(e) => editBulkDraft(d.candidateId, e.target.value)}
                        />
                      ) : (
                        <p className="text-xs text-rose-700">Could not draft: {d.error}</p>
                      )}
                    </div>
                  ))}
                  <div className="flex gap-2">
                    <button type="button" onClick={sendReviewedDrafts}
                      disabled={bulkSending || !bulkDrafts.some((d) => d.ok && d.text.trim())}
                      className="rounded-xl bg-indigo-600 px-3 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50">
                      {bulkSending ? 'Sending…' : `Send ${bulkDrafts.filter((d) => d.ok && d.text.trim()).length} reviewed email(s)`}
                    </button>
                    <button type="button" onClick={() => setBulkDrafts(null)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 hover:bg-slate-50">
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {bulkResult && (
                <div role="status" className="rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-700">
                  <p className="font-semibold text-slate-900">
                    Feedback saved for {bulkResult.succeeded} of {bulkResult.total}; {bulkResult.emailed} emailed.
                  </p>
                  {bulkResult.succeeded > bulkResult.emailed && (
                    <p className="mt-1 text-amber-700">
                      {bulkResult.succeeded - bulkResult.emailed} saved but not emailed (SMTP not configured or the send failed). Candidates can still read it in their dashboard.
                    </p>
                  )}
                  {bulkResult.failed > 0 && (
                    <ul className="mt-1 list-disc pl-5 text-rose-700">
                      {bulkResult.results.filter((r) => !r.ok).map((r) => {
                        const match = applications.find((a) => String(candidateIdOf(a)) === r.candidateId);
                        return <li key={r.candidateId}>{match?.candidateId?.name || r.candidateId}: {r.error}</li>;
                      })}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
          {applications.length === 0 ? <p className="text-sm text-slate-500">No applications for this job yet.</p> : applications.map((application) => (
            <div key={application._id} className="space-y-3 rounded-xl border border-slate-200 p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <input
                  type="checkbox"
                  aria-label={`Select ${application.candidateId?.name || 'candidate'}`}
                  className="mt-0.5 h-4 w-4"
                  checked={selectedIds.includes(candidateIdOf(application))}
                  onChange={() => toggleSelected(candidateIdOf(application))}
                />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-slate-900">{application.candidateId?.name || 'Candidate'}</p>
                  <p className="text-xs text-slate-500">
                    {application.candidateId?.email} · applied {new Date(application.createdAt).toLocaleDateString()}
                  </p>
                  <p className="mt-1 text-xs text-slate-600">
                    Screening: <span className="capitalize">{application.screening?.status || 'not started'}</span>
                    {Number.isFinite(application.screening?.weightedScore) && ` · Score ${application.screening.weightedScore}`}
                    {application.screening?.status === 'done'
                      && (application.shortlistRecommended ? ' · Shortlist recommended' : ' · Below shortlist threshold')}
                    {application.screening?.reason && ` · ${application.screening.reason.replace(/_/g, ' ')}`}
                    {application.screening?.error && ` · Error: ${application.screening.error}`}
                  </p>
                  <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                    <p className="font-semibold text-slate-700">
                      Parsed resume · <span className="capitalize">{application.parseStatus || (application.resumeSnapshot ? 'parsed' : 'not available')}</span>
                      {application.parseStatus === 'failed' && application.parseErrorCode ? ` (${application.parseErrorCode})` : ''}
                    </p>
                    {application.resumeSnapshot ? (
                      <div className="mt-1 space-y-1 text-slate-600">
                        <p><b>Skills:</b> {application.resumeSnapshot.skills?.join(', ') || 'None extracted'}</p>
                        <p><b>Education:</b> {application.resumeSnapshot.education?.map((item) => [item.degree, item.institute, item.year].filter(Boolean).join(' · ')).join('; ') || 'None listed'}</p>
                        <p><b>Experience:</b> {application.resumeSnapshot.experience?.map((item) => [item.role, item.company, item.duration].filter(Boolean).join(' · ')).join('; ') || 'None listed'}</p>
                        <p><b>Projects:</b> {application.resumeSnapshot.projects?.map((item) => item.title).filter(Boolean).join(', ') || 'None listed'}</p>
                        <p><b>GitHub:</b> {application.resumeSnapshot.githubUsername
                          ? `@${application.resumeSnapshot.githubUsername}${application.github?.confirmed ? ' · confirmed' : ' · unconfirmed'}`
                          : 'Not provided'}</p>
                      </div>
                    ) : (
                      <p className="mt-1 text-slate-500">Candidate has not completed resume parsing yet.</p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {application.appealStatus === 'requested' && (
                    <span className="rounded-full border border-amber-200 bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                      Appeal Pending Review
                    </span>
                  )}
                  {application.appealStatus === 'reviewed' && (
                    <span className="rounded-full border border-emerald-200 bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
                      Appeal Reviewed
                    </span>
                  )}
                  <select
                    aria-label={`Application status for ${application.candidateId?.name || 'candidate'}`}
                    className={field}
                    value={application.status}
                    onChange={(event) => updateApplicationStatus(application._id, event.target.value)}
                  >
                    {['applied', 'reviewing', 'interview', 'rejected', 'offered'].map((status) => (
                      <option key={status} value={status}>{status}</option>
                    ))}
                  </select>
                  {['applied', 'reviewing', 'interview'].includes(application.status) && (
                    <Link
                      to="/recruiter/interviews"
                      state={{
                        candidateEmail: application.candidateId?.email,
                        jobTitle: jobs.find((j) => j._id === jobId)?.title,
                        applicationId: application._id,
                        jobId,
                      }}
                      className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 transition whitespace-nowrap shadow-xs"
                    >
                      Schedule Interview →
                    </Link>
                  )}
                </div>
              </div>

              {application.appealStatus === 'requested' && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs space-y-2">
                  <p className="font-semibold text-amber-800">
                    Candidate Adverse Decision Appeal:
                  </p>
                  <p className="italic text-slate-700">
                    "{application.appealReason}"
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2 pt-1">
                    <input
                      type="text"
                      className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 placeholder-slate-400 outline-none focus:border-indigo-600 focus:ring-1 focus:ring-indigo-600"
                      placeholder="Add recruiter human review notes (e.g. reviewed GitHub architecture, advancing candidate)..."
                      value={reviewNotes[application._id] || ''}
                      onChange={(e) => setReviewNotes({ ...reviewNotes, [application._id]: e.target.value })}
                    />
                    <button
                      type="button"
                      disabled={reviewingAppealId === application._id}
                      onClick={() => submitAppealReview(application._id, 'approve')}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap text-xs shadow-2xs"
                    >
                      {reviewingAppealId === application._id ? 'Submitting…' : 'Approve & Advance'}
                    </button>
                    <button
                      type="button"
                      disabled={reviewingAppealId === application._id}
                      onClick={() => submitAppealReview(application._id, 'reject')}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap text-xs shadow-2xs"
                    >
                      Confirm Rejection
                    </button>
                  </div>
                </div>
              )}

              {application.appealStatus === 'reviewed' && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-2.5 text-xs text-slate-700">
                  <p className="font-semibold text-emerald-800">Human Review Completed:</p>
                  <p className="mt-0.5 text-slate-600">
                    {application.humanReviewNotes || 'Reviewed with no additional notes recorded.'}
                  </p>
                </div>
              )}
            </div>
          ))}
        </section>}

        {jobId !== 'talent-pool' && (
          <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 text-slate-700">
                <tr><th className="p-3">#</th><th>Candidate</th><th>Parse</th><th>Application</th><th>Interview</th><th>Composite</th><th>Recruiter</th><th>GitHub</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r, i) => (
                  <tr key={r.candidateId} onClick={() => openReport(r.candidateId)}
                    className="cursor-pointer hover:bg-slate-50 transition">
                    <td className="p-3 text-slate-500">{i + 1}</td>
                    <td><span className="font-medium text-slate-900">{r.name}</span><div className="text-xs text-slate-500">{r.email}</div><div className="text-[10px] text-slate-400">{r.candidateId}</div></td>
                    <td className="capitalize text-slate-600">{r.parseStatus}</td>
                    <td className="font-semibold text-indigo-600">{r.applicationScore ?? '—'}</td>
                    <td className="text-slate-600">{r.interviewScore ?? '—'}</td>
                    <td className="font-semibold text-slate-900">{r.compositeScore ?? '—'}</td>
                    <td className="text-slate-600">{r.recruiterScore ?? '—'}</td>
                    <td className="text-slate-600">
                      {r.resume?.skills?.length ? r.resume.skills.slice(0, 4).join(', ') : '—'}
                      {r.github?.username ? <div className="text-[10px]">@{r.github.username}{r.github.confirmed ? '' : ' (unconfirmed)'}</div> : null}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan="8" className="p-4 text-slate-500">No candidates for this job.</td></tr>}
              </tbody>
            </table>
          </div>
        )}

        {report && (
          <div className="space-y-6 rounded-3xl border border-slate-200 bg-white p-6 text-sm shadow-md text-slate-900">
            {/* Dossier Header & Recommendation Badge */}
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 pb-5">
              <div>
                <div className="flex items-center gap-3">
                  <h2 className="text-2xl font-bold text-slate-900">{report.candidate.name}</h2>
                  {report.score ? (
                    report.score.weightedScore >= 75 ? (
                      <span className="rounded-full border border-emerald-200 bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-800">
                        Advisory Score: High Alignment (Human Review Required)
                      </span>
                    ) : report.score.weightedScore >= 50 ? (
                      <span className="rounded-full border border-amber-200 bg-amber-100 px-3 py-1 text-xs font-bold text-amber-800">
                        Advisory Score: Moderate Alignment (Human Review Required)
                      </span>
                    ) : (
                      <span className="rounded-full border border-rose-200 bg-rose-100 px-3 py-1 text-xs font-bold text-rose-800">
                        Advisory Score: Low Alignment (Human Review Required)
                      </span>
                    )
                  ) : (
                    <span className="rounded-full border border-slate-200 bg-slate-100 px-3 py-1 text-xs font-medium text-slate-700">
                      Evaluation In Progress
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  {report.candidate.email} · Candidate Dossier
                </p>
              </div>

              <div className="grid gap-3 text-right sm:grid-cols-3">
                <div>
                  <p className="text-xs text-slate-500">Application Score</p>
                  <p className="text-xl font-bold text-slate-900">{applicationScoreFrom(report.score) === null ? '—' : `${applicationScoreFrom(report.score)}/100`}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Interview Score</p>
                  <p className="text-xl font-bold text-slate-900">{report.score?.breakdown?.interview ?? '—'}</p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-slate-500">Composite Score</p>
                  <p className="text-2xl font-bold text-indigo-600">
                    {report.score ? `${report.score.weightedScore}/100` : '—'}
                  </p>
                </div>
              </div>
            </div>

            {/* Dossier Tabs */}
            <div className="flex flex-wrap gap-2 border-b border-slate-100 pb-3">
              {[
                ['overview', 'Executive Overview'],
                ['resume', 'Resume & Skills'],
                ['github', 'GitHub Evidence (Advisory)'],
                ['interview', `Interview & Integrity (${report.interviews?.length || 0})`],
                ['feedback', 'Recruiter Decision'],
              ].map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDossierTab(key)}
                  className={`rounded-xl px-4 py-2 text-xs font-semibold transition ${
                    dossierTab === key
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Tab 1: Overview */}
            {dossierTab === 'overview' && (
              <div className="space-y-5">
                {report.score && (
                  <div>
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Scoring Breakdown</h3>
                    <div className="grid gap-3 sm:grid-cols-5">
                      {[
                        ['Skill Match', report.score.breakdown?.skillMatch ?? '—'],
                        ['Resume Quality', report.score.breakdown?.resumeQuality ?? '—'],
                        ['GitHub Verification', report.score.breakdown?.githubVerification ?? '—'],
                        ['Experience Relevance', report.score.breakdown?.experienceRelevance ?? '—'],
                        ['Interview', report.score.breakdown?.interview ?? '—'],
                      ].map(([title, val]) => (
                        <div key={title} className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                          <p className="text-xs text-slate-500">{title}</p>
                          <p className="mt-1 text-xl font-bold text-slate-900">{val}</p>
                        </div>
                      ))}
                    </div>
                    {report.score.explanation && (
                      <div className="mt-4 rounded-2xl border border-indigo-100 bg-indigo-50/70 p-4 text-xs text-indigo-900">
                        <p className="font-semibold text-indigo-950 mb-1">Evaluation Summary:</p>
                        {report.score.explanation}
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Screening Status At-A-Glance</h3>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <p className="text-xs text-slate-500">Resume Status</p>
                      <p className="mt-1 font-semibold text-slate-900">
                        {report.resume?.parseStatus || (report.resume ? 'parsed' : 'No resume uploaded')}
                      </p>
                      {report.resume?.authenticityScore !== undefined && (
                        <p className="mt-1 text-xs text-slate-500">
                          Pattern heuristic: {report.resume.authenticityScore}/100
                        </p>
                      )}
                    </div>
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <p className="text-xs text-slate-500">GitHub Binding</p>
                      <p className="mt-1 font-semibold text-slate-900">
                        {report.github?.username ? `@${report.github.username}` : 'No GitHub bound'}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        {report.github?.username && !report.github.confirmed
                          ? 'Unconfirmed — do not treat as candidate-approved evidence'
                          : report.github?.repositories?.length ? `${report.github.repositories.length} public repos analyzed` : 'Advisory evidence pending'}
                      </p>
                    </div>
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <p className="text-xs text-slate-500">Interview Status</p>
                      <p className="mt-1 font-semibold text-slate-900 capitalize">
                        {report.interviews?.length ? report.interviews[0].status.replace('_', ' ') : 'Not scheduled'}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        {report.interviews?.length ? `${report.interviews[0].questions?.length || 0} questions assigned` : 'Schedule from Interviews tab'}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            )}
            <div className="rounded-2xl border border-indigo-200 bg-indigo-50/60 p-4">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-indigo-950">Recruiter evaluation score</h3>
                  <p className="mt-1 text-xs text-indigo-700">
                    Save a human score for candidate {report.candidate._id}. This is stored separately from the automatic screening score.
                  </p>
                </div>
                <div className="flex items-end gap-2">
                  <label className="text-xs font-medium text-slate-700">
                    Score / 100
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      className={`${field} mt-1 w-28`}
                      value={manualScore}
                      onChange={(event) => setManualScore(event.target.value)}
                    />
                  </label>
                  <label className="text-xs font-medium text-slate-700">
                    Notes
                    <input
                      type="text"
                      maxLength={2000}
                      className={`${field} mt-1 w-64`}
                      value={manualNotes}
                      onChange={(event) => setManualNotes(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={savingManualScore}
                    onClick={saveManualScore}
                    className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {savingManualScore ? 'Saving…' : 'Save score'}
                  </button>
                </div>
              </div>
            </div>

            {/* Tab 2: Resume & Verified Skills */}
            {dossierTab === 'resume' && (
              <div className="space-y-5">
                {report.resume ? (
                  <>
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h3 className="font-semibold text-slate-900">Extracted Skills ({report.resume.skills?.length || 0})</h3>
                          {report.resume.fileName && (
                            <p className="mt-0.5 text-xs text-slate-500">File: {report.resume.fileName}</p>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={downloadingResume}
                            onClick={() => downloadOriginalResume(report.candidate._id, report.resume.fileName)}
                            className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
                          >
                            {downloadingResume ? 'Downloading…' : '📥 Download Original Resume'}
                          </button>
                          {report.resume.authenticityScore !== undefined && (
                            <span className="rounded-full bg-indigo-100 px-3 py-1 text-xs font-medium text-indigo-700 border border-indigo-200">
                              Pattern Heuristic: {report.resume.authenticityScore}/100
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {report.resume.skills?.map((skill) => (
                          <span key={skill} className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 shadow-xs">
                            {skill}
                          </span>
                        ))}
                      </div>
                    </div>

                    {report.resume.experience?.length > 0 && (
                      <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-3">
                        <h3 className="font-semibold text-slate-900">Work Experience</h3>
                        {report.resume.experience.map((exp, idx) => (
                          <div key={idx} className="border-l-2 border-indigo-500 pl-3">
                            <p className="font-medium text-slate-900">{exp.role} <span className="text-slate-500">at {exp.company}</span></p>
                            <p className="text-xs text-slate-500">{exp.duration}</p>
                          </div>
                        ))}
                      </div>
                    )}

                    {report.resume.education?.length > 0 && (
                      <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-2">
                        <h3 className="font-semibold text-slate-900">Education</h3>
                        {report.resume.education.map((edu, idx) => (
                          <div key={idx} className="text-xs text-slate-700">
                            <span className="font-medium text-slate-900">{edu.degree}</span> · {edu.institute} ({edu.year})
                          </div>
                        ))}
                      </div>
                    )}

                    {report.resume.projects?.length > 0 && (
                      <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-3">
                        <h3 className="font-semibold text-slate-900">Candidate Projects</h3>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {report.resume.projects.map((proj, idx) => (
                            <div key={idx} className="rounded-xl border border-slate-200 bg-white p-3 shadow-xs">
                              <p className="font-medium text-slate-900">{proj.title}</p>
                              {proj.description && <p className="mt-1 text-xs text-slate-600">{proj.description}</p>}
                              {proj.techStack?.length > 0 && (
                                <p className="mt-2 text-xs font-medium text-indigo-600">{proj.techStack.join(', ')}</p>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="text-slate-500">No parsed resume on file for this candidate.</p>
                )}
              </div>
            )}

            {/* Tab 3: GitHub Evidence */}
            {dossierTab === 'github' && (
              <div className="space-y-4">
                {report.github ? (
                  <div className="space-y-4 rounded-2xl border border-sky-200 bg-sky-50/50 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-semibold text-sky-950">
                        Public GitHub Repository Analysis (Advisory)
                      </h3>
                      <span className="text-xs text-slate-500">
                        @{report.github.username}
                        {report.github.analyzedAt && ` · Analyzed ${new Date(report.github.analyzedAt).toLocaleDateString()}`}
                      </span>
                    </div>

                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
                      {report.github.advisoryNotice || 'Advisory analysis only. Derived from public GitHub REST API data. Does not prove authorship, skills, or identity, and is never used to automatically alter hiring decisions or candidate scores.'}
                    </div>

                    {report.github.analysisLimits && (
                      <p className="text-xs text-slate-500">
                        Scope: Public repos only · Window: {report.github.analysisLimits.commitWindowDays || 90} days · Cap: {report.github.analysisLimits.commitSampleLimit || 100} commits/repo ({report.github.analysisLimits.commitActivityScope === 'repository_recent_commits' ? 'repository-level recent commits, not individual author attribution' : 'sample'})
                      </p>
                    )}

                    {report.github.skills?.length > 0 && (
                      <div>
                        <p className="mb-1 text-xs font-medium text-slate-700">Detected Languages / Technologies:</p>
                        <div className="flex flex-wrap gap-1.5">
                          {report.github.skills.map((skill) => (
                            <span key={skill} className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-xs text-slate-700 shadow-xs">
                              {skill}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {report.github.repositories?.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-slate-700">
                          Public Repositories ({report.github.repositories.length}):
                        </p>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {report.github.repositories.map((repo) => (
                            <div key={repo.name} className="rounded-xl border border-slate-200 bg-white p-3 shadow-xs">
                              <div className="flex items-center justify-between">
                                {isSafeGithubUrl(repo.repositoryUrl) ? (
                                  <a
                                    href={repo.repositoryUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="font-medium text-indigo-600 hover:text-indigo-800 hover:underline"
                                  >
                                    {repo.name}
                                  </a>
                                ) : (
                                  <span className="font-medium text-slate-900">{repo.name}</span>
                                )}
                                <span className="text-xs text-slate-500">
                                  {repo.recentCommitCount ?? 0} commits
                                  {repo.recentCommitCountCapped ? '+' : ''}
                                </span>
                              </div>
                              {repo.description && (
                                <p className="mt-1 line-clamp-2 text-xs text-slate-600">{repo.description}</p>
                              )}
                              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                                {repo.languages && Object.keys(repo.languages).length > 0 && (
                                  <span>{Object.keys(repo.languages).slice(0, 3).join(', ')}</span>
                                )}
                                <span>· {repo.activityWindowDays || 90}d window</span>
                                {repo.isFork ? (
                                  <span className="text-amber-700 font-medium">
                                    Advisory indicator: Fork
                                    {repo.forkedFrom && isSafeGithubUrl(repo.forkedFrom) && (
                                      <a
                                        href={repo.forkedFrom}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="ml-1 underline"
                                      >
                                        (upstream)
                                      </a>
                                    )}
                                  </span>
                                ) : (
                                  <span className="text-emerald-700 font-medium">Advisory indicator: Source repository</span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Resume & GitHub Skill Matching (MiniLM) */}
                    <div className="mt-4 space-y-3 rounded-2xl border border-indigo-200 bg-white p-4 shadow-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h4 className="font-semibold text-indigo-950">
                            Resume & GitHub Skill Matching (MiniLM Semantic Alignment)
                          </h4>
                          <p className="text-xs text-slate-500">
                            Claimed resume skills are compared against GitHub-verified repository languages using all-MiniLM-L6-v2 embeddings.
                          </p>
                        </div>
                        {liveSkillMatch?.score !== undefined && (
                          <span className="rounded-full bg-indigo-100 border border-indigo-200 px-3 py-1 text-xs font-bold text-indigo-700">
                            {Number(liveSkillMatch.score).toFixed(1)}% Match Score
                          </span>
                        )}
                      </div>

                      {liveSkillMatch?.matches?.length > 0 ? (
                        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-xs">
                          <table className="w-full text-left text-xs text-slate-700">
                            <thead className="border-b border-slate-200 bg-slate-50 text-slate-700">
                              <tr>
                                <th className="p-2.5">Claimed Resume Skill</th>
                                <th className="p-2.5">Verified GitHub Language</th>
                                <th className="p-2.5">MiniLM Text Similarity</th>
                                <th className="p-2.5">Repository Evidence</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {liveSkillMatch.matches.map((m, idx) => {
                                const evidenceRepos = (report.github?.repositories || []).filter(
                                  (r) => Object.hasOwn(r.languages || {}, m.githubSkill) && isSafeGithubUrl(r.repositoryUrl)
                                );
                                return (
                                  <tr key={idx} className="hover:bg-slate-50">
                                    <td className="p-2.5 font-medium text-slate-900">{m.resumeSkill}</td>
                                    <td className="p-2.5 text-emerald-700 font-medium">{m.githubSkill}</td>
                                    <td className="p-2.5">
                                      <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                                        m.similarity >= 80 ? 'bg-emerald-100 text-emerald-800' :
                                        m.similarity >= 50 ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-700'
                                      }`}>
                                        {Number(m.similarity).toFixed(1)}%
                                      </span>
                                    </td>
                                    <td className="p-2.5">
                                      {evidenceRepos.length > 0 ? (
                                        <div className="flex flex-wrap gap-1">
                                          {evidenceRepos.map((r) => (
                                            <a
                                              key={r.name}
                                              href={r.repositoryUrl}
                                              target="_blank"
                                              rel="noreferrer"
                                              className="rounded bg-sky-50 border border-sky-200 px-1.5 py-0.5 text-[10px] text-sky-700 hover:underline"
                                            >
                                              {r.name} ({r.languages[m.githubSkill]}%) ↗
                                            </a>
                                          ))}
                                        </div>
                                      ) : (
                                        <span className="text-slate-500 italic">No direct language bytes</span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
                          <p className="text-xs text-slate-500">
                            {report.resume?.skills?.length && report.github?.skills?.length
                              ? 'MiniLM semantic skill matching is ready to run.'
                              : 'Requires both parsed resume skills and public GitHub repository languages.'}
                          </p>
                          {report.resume?.skills?.length && report.github?.skills?.length ? (
                            <button
                              onClick={runSkillMatch}
                              disabled={matchingSkills}
                              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 shadow-xs"
                            >
                              {matchingSkills ? 'Calculating…' : 'Run MiniLM Skill Match'}
                            </button>
                          ) : null}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="text-slate-500">No GitHub profile linked to this candidate. Analyze a username in the GitHub Analysis tab to attach public evidence.</p>
                )}
              </div>
            )}

            {/* Tab 4: AI Technical Interview & Proctoring Audit */}
            {dossierTab === 'interview' && (
              <div className="space-y-4">
                {report.interviews.length === 0 ? (
                  <p className="text-slate-500">No interviews conducted yet for this candidate.</p>
                ) : (
                  report.interviews.map((iv) => (
                    <div key={iv._id} className="rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                        <div>
                          <p className="font-bold text-slate-900">{iv.jobTitle}</p>
                          <p className="text-xs text-slate-500 capitalize">
                            Status: <span className="text-indigo-600 font-semibold">{iv.status.replace('_', ' ')}</span>
                            {iv.completedAt && ` · Completed ${new Date(iv.completedAt).toLocaleString()}`}
                          </p>
                        </div>
                        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${
                          iv.status === 'completed'
                            ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                            : iv.status === 'in_progress'
                              ? 'bg-amber-100 text-amber-800 border border-amber-200'
                              : 'bg-indigo-100 text-indigo-700 border border-indigo-200'
                        }`}>
                          {iv.status === 'completed'
                            ? 'Completed & Sealed'
                            : iv.status === 'in_progress'
                              ? 'In Progress'
                              : 'Scheduled'}
                        </span>
                      </div>

                      {/* Q&A Breakdown */}
                      {iv.questions?.length > 0 && (
                        <div className="space-y-3">
                          <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">Questions & Responses</h4>
                          {iv.questions.map((q, qIdx) => {
                            const answerObj = iv.responses?.find((r) => r.questionIndex === qIdx);
                            return (
                              <div key={qIdx} className="rounded-xl border border-slate-200 bg-white p-3 space-y-1.5 shadow-xs">
                                <p className="text-xs font-medium text-indigo-600 uppercase tracking-wider">
                                  Q{qIdx + 1} · {q.type}
                                </p>
                                <p className="font-medium text-slate-900">{q.question}</p>
                                {q.expectedFocus && (
                                  <p className="text-xs text-slate-500 italic">Expected focus: {q.expectedFocus}</p>
                                )}
                                <div className="mt-2 rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-xs text-slate-800">
                                  <p className="text-[10px] uppercase font-semibold text-slate-500 mb-1">Candidate Answer:</p>
                                  {answerObj?.answer ? answerObj.answer : <span className="text-slate-500">No response recorded</span>}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Proctoring & Integrity Audit */}
                      <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-xs">
                        <div className="flex items-center justify-between mb-2">
                          <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-700">
                            Proctoring Presence Audit (Advisory)
                          </h4>
                          <span className="text-xs text-slate-500">
                            {iv.status === 'completed' ? `${iv.integrityLog?.length || 0} event(s)` : 'Available after completion'}
                          </span>
                        </div>
                        {iv.status !== 'completed' ? (
                          <p className="text-xs text-slate-500">Presence logs are withheld during the active interview and disclosed only upon completion.</p>
                        ) : iv.integritySummary?.level === 'not_collected' || (iv.framesAnalyzed === 0 && iv.integrityLog?.length === 0) ? (
                          <p className="text-xs text-slate-500 italic">Monitoring data was not collected or camera was unavailable during this interview.</p>
                        ) : iv.integrityLog?.length === 0 ? (
                          <p className="text-xs text-emerald-700 font-medium">No presence or attention anomalies recorded during this session ({iv.framesAnalyzed ?? 0} frames analyzed).</p>
                        ) : (
                          <div className="space-y-2">
                            <p className="text-[11px] text-slate-500">
                              Advisory context for human review only (technical signals may reflect lighting, posture, or benign interruptions; not factored into scores):
                            </p>
                            <ul className="space-y-1 text-xs text-slate-700 max-h-48 overflow-y-auto">
                              {iv.integrityLog.map((e, idx) => (
                                <li key={idx} className="flex items-center justify-between rounded bg-slate-50 border border-slate-100 px-2 py-1">
                                  <span>
                                    {LABELS[e.event] || e.event}
                                    {e.event === 'gaze_away' && Number.isFinite(e.durationMs) && ` · ${Math.round(e.durationMs / 1000)}s`}
                                  </span>
                                  <span className="text-slate-500"> {new Date(e.timestamp).toLocaleTimeString()}({evidenceLabel(e)})</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Tab 5: Recruiter Decision & AI Feedback */}
            {dossierTab === 'feedback' && (() => {
              const hasCompletedInterview = report.interviews?.some((iv) => iv.status === 'completed');
              return (
                <div className="space-y-4 rounded-2xl border border-slate-200 bg-slate-50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold text-slate-900">Recruiter Decision & Feedback Generation</h3>
                    <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      hasCompletedInterview ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' : 'bg-amber-100 text-amber-800 border border-amber-200'
                    }`}>
                      {hasCompletedInterview ? '✓ Completed Interview on Record' : 'Application Screening Stage'}
                    </span>
                  </div>

                  {!hasCompletedInterview && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
                      Application Screening Stage: Candidate has not completed a technical interview. Feedback generated will reflect resume/portfolio screening only.
                    </div>
                  )}

                  <div className="flex gap-3">
                    <select className={field} value={fb.decision} onChange={(e) => setFb({ ...fb, decision: e.target.value })}>
                      <option value="rejected">Rejected</option>
                      <option value="selected">Selected</option>
                    </select>
                  </div>
                  <textarea
                    rows={3}
                    className={`${field} w-full`}
                    placeholder={hasCompletedInterview ? "Interview notes (technical strengths, communication, architecture)" : "Screening evaluation notes (resume credentials, project alignment)"}
                    value={fb.notes}
                    onChange={(e) => setFb({ ...fb, notes: e.target.value })}
                  />
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-slate-700" htmlFor="fb-draft">
                      Feedback to send {fbDraft ? '(review and edit before publishing)' : '(generate a draft, or write your own)'}
                    </label>
                    <textarea
                      id="fb-draft"
                      rows={6}
                      maxLength={4000}
                      className={`${field} w-full`}
                      placeholder="Click “Generate draft”, then edit it here. Nothing is sent until you publish."
                      value={fbDraft}
                      onChange={(e) => setFbDraft(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" onClick={previewFeedback} disabled={previewingFb || busy}
                      className="rounded-xl border border-indigo-300 bg-white px-4 py-2 font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-60">
                      {previewingFb ? 'Generating…' : fbDraft ? 'Regenerate draft' : 'Generate draft'}
                    </button>
                    <button type="button" onClick={sendFeedback} disabled={busy || previewingFb || !fbDraft.trim()}
                      className="rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white disabled:opacity-60 hover:bg-indigo-700 shadow-xs">
                      {busy ? 'Publishing…' : fbText ? 'Publish update & email' : 'Publish & email'}
                    </button>
                  </div>
                  {fbText && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
                      <p className="font-bold text-emerald-800 mb-1">Published Feedback:</p>
                      {fbText}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </div>
  );
}
