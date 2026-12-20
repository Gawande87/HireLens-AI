import { useState } from 'react';
import api from '../api/axiosInstance';

const STATUS_STYLE = {
  verified: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  partial: 'border-amber-200 bg-amber-50 text-amber-800',
  unverified: 'border-slate-200 bg-white text-slate-600',
  not_assessable: 'border-slate-200 bg-slate-100 text-slate-400',
};
const STATUS_LABEL = {
  verified: 'Verified',
  partial: 'Mentioned only',
  unverified: 'No public evidence',
  not_assessable: 'Not assessable',
};
const SOURCE_LABEL = {
  language: 'language in',
  dependency: 'dependency in',
  config: 'config file in',
  topic: 'repo topic on',
  mention: 'mentioned in',
};

const isSafeGithubUrl = (url) => typeof url === 'string' && /^https:\/\/github\.com\//.test(url);

function evidenceText(skill) {
  if (!skill.evidence?.length) return STATUS_LABEL[skill.status];
  return skill.evidence
    .map((e) => `${SOURCE_LABEL[e.source] || e.source} ${e.repo}${e.file ? ` (${e.file})` : ''}${e.isFork ? ' [fork]' : ''}${e.via ? ` via ${e.via}` : ''}`)
    .join('; ');
}

/**
 * Recruiter view of the automatic GitHub skill verification for one applicant.
 * Advisory only: it never changes the candidate's score.
 */
export default function GithubSkillVerification({ candidateId, candidateCode, verification, githubUsername, githubConfirmed, onUpdated }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = async () => {
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`/candidates/${candidateId}/github-verify`);
      onUpdated?.(data.skillVerification);
    } catch (e) {
      setError(e.response?.data?.error || 'Could not re-verify right now.');
    } finally {
      setBusy(false);
    }
  };

  if (!githubUsername) {
    return (
      <div className="mt-2 rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-500">
        {candidateCode && <span className="mr-2 font-mono font-semibold text-slate-700">{candidateCode}</span>}
        No GitHub handle on the resume, so skills cannot be checked against public repositories.
      </div>
    );
  }

  const v = verification;
  return (
    <div className="mt-2 rounded-lg border border-slate-200 bg-white p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold text-slate-700">
          {candidateCode && <span className="mr-2 font-mono text-slate-900">{candidateCode}</span>}
          GitHub skill verification · @{githubUsername}
        </p>
        {githubConfirmed === true && v?.handleConfirmed !== false && (
          <button type="button" onClick={refresh} disabled={busy}
            className="rounded-lg border border-slate-300 px-2 py-1 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50">
            {busy ? 'Re-verifying…' : 'Re-verify'}
          </button>
        )}
      </div>

      {!v ? (
        <p className="mt-1 text-slate-500">
          {githubConfirmed ? 'GitHub analysis is pending. You can retry verification.' : 'Waiting for the candidate to confirm this GitHub handle before analysis.'}
        </p>
      ) : (
        <>
          <p className="mt-1 text-slate-700">
            {v.verifiedPercent === null || v.verifiedPercent === undefined
              ? 'No technical skills to check.'
              : <><b>{v.verifiedCount} of {v.assessableCount}</b> technical skills verified (<b>{v.verifiedPercent}%</b>)
                {v.partialCount > 0 && ` · ${v.partialCount} mentioned only (${v.coveragePercent}% incl. mentions)`}</>}
          </p>
          {!v.handleConfirmed && (
            <p className="mt-1 rounded bg-amber-50 px-2 py-1 text-amber-800">
              The candidate has not confirmed this GitHub handle yet. It was read from the resume and may not be theirs.
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {v.skills?.map((skill) => (
              <span key={skill.skill} title={evidenceText(skill)}
                className={`rounded-full border px-2 py-0.5 ${STATUS_STYLE[skill.status] || STATUS_STYLE.unverified}`}>
                {skill.skill} · {STATUS_LABEL[skill.status] || skill.status}
              </span>
            ))}
          </div>
          {v.skills?.some((s) => s.evidence?.[0] && isSafeGithubUrl(s.evidence[0].repositoryUrl)) && (
            <p className="mt-2 text-slate-500">
              Evidence repos:{' '}
              {[...new Set(v.skills.flatMap((s) => s.evidence || []).filter((e) => isSafeGithubUrl(e.repositoryUrl)).map((e) => e.repositoryUrl))]
                .slice(0, 5)
                .map((url, i) => (
                  <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="text-indigo-600 hover:underline">
                    {i > 0 ? ', ' : ''}{url.replace('https://github.com/', '')}
                  </a>
                ))}
            </p>
          )}
          <p className="mt-2 text-slate-500">
            Advisory only; it does not affect the score. “No public evidence” is not proof a skill is false (private or employer work is invisible).
            {v.evidenceTruncated && ' Some repositories were not fully scanned (API limit).'}
          </p>
        </>
      )}
      {error && <p className="mt-1 text-rose-600">{error}</p>}
    </div>
  );
}
