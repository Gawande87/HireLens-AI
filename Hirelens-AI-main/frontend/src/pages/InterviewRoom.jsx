import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import Editor from '@monaco-editor/react';
import api from '../api/axiosInstance';
import SpeechTranscriber from '../components/SpeechTranscriber';

const FRAME_INTERVAL_MS = 3000;
const FLUSH_INTERVAL_MS = 10000;
const TAB_DEBOUNCE_MS = 2000;

export default function InterviewRoom() {
  const { id } = useParams();
  const [room, setRoom] = useState(null);
  const [phase, setPhase] = useState('consent'); // consent | resume_ready | live | done
  const [agreed, setAgreed] = useState(false);
  const [error, setError] = useState('');
  const [cvNotice, setCvNotice] = useState('');
  const [presenceChip, setPresenceChip] = useState('Face centered');
  const [cameraInterrupted, setCameraInterrupted] = useState(false);
  const [current, setCurrent] = useState(0);

  // Response state per question
  const [answers, setAnswers] = useState({});
  const [codes, setCodes] = useState({});
  const [languages, setLanguages] = useState({});
  const [testResults, setTestResults] = useState({});

  const [saving, setSaving] = useState(false);
  const [runningTests, setRunningTests] = useState(false);
  const [saveStatus, setSaveStatus] = useState('saved'); // saved | saving | unsaved | error
  const [busy, setBusy] = useState(false);
  const [secondsRemaining, setSecondsRemaining] = useState(null);

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const canvasRef = useRef(null);
  const buffer = useRef([]);
  const lastTabLogged = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => {
    api.get(`/interviews/${id}/room`).then((r) => {
      setRoom(r.data);
      const ans = {};
      const cds = {};
      const langs = {};
      const trs = {};
      (r.data.responses || []).forEach((resp) => {
        ans[resp.questionIndex] = resp.answer || '';
        cds[resp.questionIndex] = resp.code || '';
        langs[resp.questionIndex] = resp.language || 'javascript';
        trs[resp.questionIndex] = resp.testResults || [];
      });
      setAnswers(ans);
      setCodes(cds);
      setLanguages(langs);
      setTestResults(trs);

      if (r.data.status === 'completed') {
        setPhase('done');
      } else if (r.data.status === 'in_progress' && r.data.consentGiven) {
        setAgreed(true);
        setPhase('resume_ready');
        const answeredIndices = new Set(
          (r.data.responses || [])
            .filter((res) => (res.answer && res.answer.trim().length > 0) || (res.code && res.code.trim().length > 0))
            .map((res) => res.questionIndex)
        );
        const questionsCount = r.data.questions?.length || 0;
        let nextUnanswered = 0;
        while (nextUnanswered < questionsCount && answeredIndices.has(nextUnanswered)) {
          nextUnanswered++;
        }
        setCurrent(Math.min(nextUnanswered, Math.max(0, questionsCount - 1)));
      }
    }).catch(() => setError('Interview not found.'));
  }, [id]);

  // Initialize starter code when navigating to a coding question if not already set
  useEffect(() => {
    if (!room) return;
    const q = room.questions?.[current];
    if (q?.type === 'coding') {
      let chosenLang = languages[current];
      if (!chosenLang) {
        const candidateSkills = (room.candidateSkills || []).map((s) => (typeof s === 'string' ? s.toLowerCase() : ''));
        if (candidateSkills.some((s) => /python|django|fastapi|pytorch|numpy/.test(s)) && (q.allowedLanguages || []).includes('python')) {
          chosenLang = 'python';
        } else if (candidateSkills.some((s) => /typescript|ts|next|angular/.test(s)) && (q.allowedLanguages || []).includes('typescript')) {
          chosenLang = 'typescript';
        } else if ((q.allowedLanguages || []).includes('javascript')) {
          chosenLang = 'javascript';
        } else {
          chosenLang = q.allowedLanguages?.[0] || 'javascript';
        }
        setLanguages((prev) => ({ ...prev, [current]: chosenLang }));
      }

      if (!codes[current]) {
        if (chosenLang === 'python') {
          setCodes((prev) => ({
            ...prev,
            [current]: (q.starterCode && q.starterCode.includes('def solution'))
              ? q.starterCode
              : `# Implement solution in Python\ndef solution(data):\n    # Return solution\n    return []\n`,
          }));
        } else if (chosenLang === 'typescript') {
          setCodes((prev) => ({
            ...prev,
            [current]: `// Implement solution in TypeScript\nfunction solution(data: any): any {\n  // Return solution\n  return [];\n}\n`,
          }));
        } else {
          setCodes((prev) => ({
            ...prev,
            [current]: q.starterCode || `// Implement solution in JavaScript\nfunction solution(data) {\n  return [];\n}\n`,
          }));
        }
      }
    }
  }, [current, room, codes, languages]);

  const autoSubmitting = useRef(false);
  const isDirty = useRef(false);

  useEffect(() => {
    if (saveStatus === 'unsaved') {
      isDirty.current = true;
    }
  }, [saveStatus]);

  // 15-second background autosave engine
  useEffect(() => {
    if (phase !== 'live' || !room) return;
    const interval = setInterval(async () => {
      if (!isDirty.current || saving || busy || autoSubmitting.current) return;
      try {
        setSaving(true);
        setSaveStatus('saving');
        await api.post(`/interviews/${id}/answers`, { responses: compileResponsesPayload() });
        isDirty.current = false;
        setSaveStatus('saved');
      } catch {
        setSaveStatus('error');
      } finally {
        setSaving(false);
      }
    }, 15000);
    return () => clearInterval(interval);
  }, [phase, room, id, answers, codes, languages, testResults, saving, busy]);

  const recordTabSwitch = useCallback((confidence = 1) => {
    const now = Date.now();
    if (now - lastTabLogged.current < TAB_DEBOUNCE_MS) return;
    lastTabLogged.current = now;
    buffer.current.push({ event: 'tab_switch', confidence, timestamp: new Date(now).toISOString() });
  }, []);

  const flush = useCallback(async () => {
    if (!buffer.current.length) return;
    const events = buffer.current.splice(0);
    try {
      await api.post(`/interviews/${id}/integrity-log`, { events });
    } catch {
      buffer.current.unshift(...events);
    }
  }, [id]);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const setupTrackListeners = useCallback((stream) => {
    const track = stream?.getVideoTracks()?.[0];
    if (track) {
      track.onended = () => {
        setCameraInterrupted(true);
        setPresenceChip('Camera disconnected');
        setCvNotice('Camera stream was disconnected. Automated checks are paused.');
      };
    }
  }, []);

  useEffect(() => {
    window.addEventListener('pagehide', stopCamera);
    return () => {
      window.removeEventListener('pagehide', stopCamera);
      stopCamera();
    };
  }, [stopCamera]);

  const start = async () => {
    setError('');
    setBusy(true);
    try {
      await api.post(`/interviews/${id}/consent`);
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 480 },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setupTrackListeners(stream);
      setCameraInterrupted(false);
      setPhase('live');
    } catch (e) {
      stopCamera();
      if (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError') {
        setError('Camera permission was denied. Please allow camera access in your browser settings to proceed.');
      } else if (e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError') {
        setError('No camera device was detected. Please connect a webcam to proceed.');
      } else {
        setError(e.response?.data?.error || e.message || 'Could not start the interview.');
      }
    } finally {
      setBusy(false);
    }
  };

  const resumeInterview = async () => {
    setError('');
    setBusy(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 480 },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setupTrackListeners(stream);
      setCameraInterrupted(false);
      setPhase('live');
    } catch (e) {
      stopCamera();
      if (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError') {
        setError('Camera permission was denied. Please allow camera access in your browser to resume.');
      } else if (e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError') {
        setError('No camera device was detected. Please connect a webcam.');
      } else {
        setError('Could not resume camera access.');
      }
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (phase === 'live' && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
    }
  }, [phase]);

  // Monitoring loops
  useEffect(() => {
    if (phase !== 'live') return undefined;

    const onVisibility = () => document.hidden && recordTabSwitch(1);
    const onBlur = () => recordTabSwitch(0.6);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);

    if (!canvasRef.current) {
      canvasRef.current = document.createElement('canvas');
    }
    const canvas = canvasRef.current;
    const sample = async () => {
      const video = videoRef.current;
      if (!video || video.videoWidth === 0 || inFlight.current || cameraInterrupted) return;
      inFlight.current = true;
      try {
        canvas.width = 640;
        canvas.height = Math.round((video.videoHeight / video.videoWidth) * 640);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        }
        const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.7));
        if (!blob) return;

        const form = new FormData();
        form.append('file', blob, 'frame.jpg');
        const { data } = await api.post(`/interviews/${id}/frame`, form);
        setCvNotice('');

        if (data.faceCount === 0) {
          setPresenceChip('Camera alignment: Face not in frame');
        } else if (data.lookingAway) {
          setPresenceChip('Camera alignment: Facing away from screen');
        } else if (data.faceCount > 1) {
          setPresenceChip('Camera alignment: Multiple faces in frame');
        } else {
          setPresenceChip('Face centered');
        }
      } catch (e) {
        setPresenceChip('Advisory checks paused');
        if (e.response?.status === 503 || e.response?.status === 502) {
          setCvNotice('Advisory presence checks are temporarily paused (service unavailable). Your interview is proceeding normally.');
        } else {
          setCvNotice('Advisory presence checks are temporarily paused due to a network interruption.');
        }
      } finally {
        inFlight.current = false;
      }
    };

    const frameTimer = setInterval(sample, FRAME_INTERVAL_MS);
    const flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
    return () => {
      clearInterval(frameTimer);
      clearInterval(flushTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
    };
  }, [phase, id, recordTabSwitch, flush, cameraInterrupted]);

  const compileResponsesPayload = useCallback(() => {
    if (!room?.questions) return [];
    return room.questions.map((_, idx) => ({
      questionIndex: idx,
      answer: answers[idx] || '',
      code: codes[idx] || '',
      language: languages[idx] || 'javascript',
      testResults: testResults[idx] || [],
    }));
  }, [room, answers, codes, languages, testResults]);

  const handleTimerExpired = useCallback(async () => {
    if (autoSubmitting.current) return;
    autoSubmitting.current = true;
    setSaving(true);
    setSaveStatus('saving');
    setError('');
    try {
      await api.post(`/interviews/${id}/answers`, { responses: compileResponsesPayload() }).catch(() => {});
      await flush().catch(() => {});
      await api.post(`/interviews/${id}/complete`, { autoSubmitted: true });
    } catch (e) {
      console.warn('[Timer Expired] Fallback completion triggered:', e.message);
    } finally {
      stopCamera();
      setPhase('done');
      setSaving(false);
      setSaveStatus('saved');
    }
  }, [id, compileResponsesPayload, flush, stopCamera]);

  useEffect(() => {
    if (phase !== 'live' || !room) return;
    const durationMinutes = room.durationMinutes || 45;
    const startMs = room.startedAt ? new Date(room.startedAt).getTime() : Date.now();
    const totalDurationSec = durationMinutes * 60;

    const updateTimer = () => {
      const elapsedSec = Math.floor((Date.now() - startMs) / 1000);
      const remaining = Math.max(0, totalDurationSec - elapsedSec);
      setSecondsRemaining(remaining);
      if (remaining === 0 && !autoSubmitting.current) {
        handleTimerExpired();
      }
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [phase, room, handleTimerExpired]);

  const persistCurrentAnswers = async () => {
    setSaving(true);
    setSaveStatus('saving');
    setError('');
    try {
      await api.post(`/interviews/${id}/answers`, { responses: compileResponsesPayload() });
      setSaveStatus('saved');
    } catch (e) {
      setSaveStatus('error');
      setError(e.response?.data?.error || 'Could not save your response. Please try again.');
      throw e;
    } finally {
      setSaving(false);
    }
  };

  const handleRunTests = async () => {
    const q = room?.questions?.[current];
    if (!q || q.type !== 'coding') return;
    const currentCode = codes[current] || '';
    const currentLang = languages[current] || 'javascript';
    setRunningTests(true);

    try {
      // First attempt execution via sandboxed runner endpoint
      const { data } = await api.post(`/interviews/${id}/execute-test`, {
        language: currentLang,
        code: currentCode,
        sampleTests: q.sampleTests || [],
      }, { timeout: 8000 });
      if (Array.isArray(data?.results) && data.results.length > 0) {
        setTestResults((prev) => ({ ...prev, [current]: data.results }));
        return;
      }
      setTestResults((prev) => ({
        ...prev,
        [current]: [{
          testIndex: 0,
          passed: false,
          input: 'N/A',
          expectedOutput: 'N/A',
          actualOutput: 'Sandbox runner returned no test results. Please verify code structure.',
          executionTimeMs: 0,
        }],
      }));
    } catch {
      // Never evaluate untrusted candidate code in the browser runtime (SEC-01 compliance)
      setTestResults((prev) => ({
        ...prev,
        [current]: [{
          testIndex: 0,
          passed: false,
          input: 'N/A',
          expectedOutput: 'N/A',
          actualOutput: 'Sandbox runner unreachable. Please verify network connectivity or submit code for server-side evaluation.',
          executionTimeMs: 0,
        }],
      }));
    } finally {
      setRunningTests(false);
    }
  };

  const saveAndNext = async () => {
    try {
      await persistCurrentAnswers();
      setCurrent((index) => index + 1);
    } catch {
      // Error is set in persistCurrentAnswers
    }
  };

  const finish = async () => {
    const hasUnanswered = room.questions.some((q, index) => {
      if (q.type === 'coding') {
        return !codes[index]?.trim();
      }
      return !answers[index]?.trim();
    });

    if (hasUnanswered) {
      setError('Please provide an answer or coding solution for every question before completing the interview.');
      return;
    }

    setSaving(true);
    setSaveStatus('saving');
    setError('');
    try {
      await api.post(`/interviews/${id}/answers`, { responses: compileResponsesPayload() });
      await flush();
      await api.post(`/interviews/${id}/complete`);
      stopCamera();
      setPhase('done');
    } catch (e) {
      setSaveStatus('error');
      setError(e.response?.data?.error || 'Could not complete the interview. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const formatTimer = (sec) => {
    if (sec === null || sec === undefined) return '--:--';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
  };

  if (error && !room) return <Shell><p role="alert" className="text-sm font-medium text-rose-600">{error}</p></Shell>;
  if (!room) return <Shell><p className="text-sm text-slate-500">Loading interview session…</p></Shell>;

  if (phase === 'done') {
    return (
      <Shell>
        <div className="rounded-3xl border border-emerald-200 bg-white p-8 text-center space-y-4 shadow-xl">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-100 text-3xl text-emerald-700">
            ✓
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Interview Complete & Sealed</h1>
          <p className="text-slate-600 max-w-md mx-auto text-sm leading-relaxed">
            Your answers and code submissions have been saved and sealed. Camera monitoring has stopped and video feeds have been released. The recruiter will evaluate your responses alongside your verified profile.
          </p>
          <div className="pt-3 flex flex-wrap justify-center gap-3">
            <Link to="/feedback" className="rounded-xl bg-indigo-600 px-5 py-2.5 font-semibold text-white shadow-xs hover:bg-indigo-700">
              View Recruiter Feedback
            </Link>
            <Link to="/dashboard" className="rounded-xl border border-slate-300 bg-white px-5 py-2.5 font-medium text-slate-700 hover:bg-slate-100">
              Return to Dashboard
            </Link>
          </div>
        </div>
      </Shell>
    );
  }

  if (phase === 'resume_ready') {
    return (
      <Shell>
        <div className="rounded-3xl border border-slate-200 bg-white p-8 text-center space-y-4 shadow-xl">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-100 text-2xl text-indigo-700">
            ▶
          </div>
          <h1 className="text-2xl font-bold text-slate-900">{room.jobTitle} — Resume Interview</h1>
          <p className="text-slate-600 max-w-md mx-auto text-sm leading-relaxed">
            You have an interview session in progress. Your monitoring consent is recorded. Re-enable camera access to resume your interview at Question {current + 1} of {room.questions?.length || 6}.
          </p>
          {error && <p role="alert" className="mt-3 text-rose-600 font-medium text-sm">{error}</p>}
          <div className="pt-2">
            <button
              type="button"
              disabled={busy}
              onClick={resumeInterview}
              className="rounded-xl bg-indigo-600 px-6 py-3 font-semibold text-white shadow-md transition hover:bg-indigo-700 disabled:opacity-50"
            >
              {busy ? 'Connecting camera…' : 'Resume Interview Session →'}
            </button>
          </div>
        </div>
      </Shell>
    );
  }

  if (phase === 'consent') {
    return (
      <Shell>
        <h1 className="text-2xl font-bold text-slate-900">{room.jobTitle} — Interview Room</h1>
        <div className="mt-4 space-y-4 rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-700 shadow-sm">
          <div>
            <h2 className="font-bold text-slate-900 text-base">Informed Consent & Privacy Notice</h2>
            <p className="mt-1 text-xs text-slate-500">
              Before your technical interview begins, please review how camera presence monitoring works and how your data is handled.
            </p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-2 text-xs leading-relaxed text-slate-700">
            <p className="font-semibold text-slate-900">What signals are collected and why?</p>
            <ul className="list-disc pl-5 space-y-1 text-slate-600">
              <li><b>Presence & camera alignment:</b> Checks whether a face is in camera view roughly every 3 seconds.</li>
              <li><b>Attention focus:</b> Coarse head-pose proxy estimating whether you are facing the screen.</li>
              <li><b>Environment observations:</b> Flags if phone-like objects or multiple faces are observed in view.</li>
              <li><b>Window / tab focus:</b> Logs browser tab switching or window blur events.</li>
            </ul>
          </div>

          <div className="rounded-xl border border-indigo-100 bg-indigo-50/70 p-4 space-y-2 text-xs leading-relaxed text-indigo-950">
            <p className="font-semibold text-indigo-900">Privacy & Fairness Protections:</p>
            <ul className="list-disc pl-5 space-y-1 text-indigo-900">
              <li><b>In-Memory Frame Processing:</b> Camera frames are analyzed in-memory and immediately discarded. <b>No video or audio is ever recorded or stored to disk or cloud storage.</b></li>
              <li><b>Non-Punitive Scoring Separation:</b> Presence signals are strictly advisory context for recruiters to review post-interview. They are <b>never</b> fed into scoring engines, hiring algorithms, or automated rejection decisions.</li>
              <li><b>Who has access:</b> Only the authorized recruiter can review the advisory summary, and only after the interview is completed and sealed.</li>
            </ul>
          </div>

          <label className="mt-4 flex items-start gap-2.5 text-slate-900 font-medium cursor-pointer pt-3 border-t border-slate-100">
            <input
              type="checkbox"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
            />
            <span className="text-xs text-slate-800">
              I have read and understand the privacy notice above. I explicitly consent to in-memory camera presence monitoring for this interview session.
            </span>
          </label>
        </div>

        {error && <p role="alert" className="mt-3 text-rose-600 font-medium text-sm">{error}</p>}

        <button
          onClick={start}
          disabled={!agreed || busy}
          className="mt-4 rounded-xl bg-indigo-600 px-5 py-3 font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
        >
          {busy ? 'Registering consent & connecting…' : 'Agree, Enable Camera & Start'}
        </button>
      </Shell>
    );
  }

  const q = room.questions[current];
  const isCoding = q?.type === 'coding';
  const qTestResults = testResults[current] || [];
  const testsPassedCount = qTestResults.filter((r) => r.passed).length;

  return (
    <Shell wide>
      <div className="grid gap-6 md:grid-cols-[1fr_320px]">
        <div className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm space-y-5">
          {/* Header Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-indigo-50 border border-indigo-200 px-2.5 py-0.5 text-xs font-semibold text-indigo-700 uppercase tracking-wider">
                Q{current + 1} of {room.questions.length} · {q?.type}
              </span>
              {isCoding && (
                <span className="rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-xs font-medium text-amber-700">
                  Practical Task
                </span>
              )}
            </div>

            {/* Timer and Autosave Status */}
            <div className="flex items-center gap-2">
              <span className={`text-xs px-2.5 py-1 rounded-full font-medium ${
                saveStatus === 'saving'
                  ? 'bg-amber-100 text-amber-800'
                  : saveStatus === 'saved'
                  ? 'bg-emerald-100 text-emerald-800'
                  : 'bg-slate-100 text-slate-700'
              }`}>
                {saveStatus === 'saving' ? 'Saving…' : saveStatus === 'saved' ? '✓ Saved' : 'Unsaved changes'}
              </span>

              {secondsRemaining !== null && (
                <span className={`flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full border ${
                  secondsRemaining <= 180
                    ? 'bg-rose-100 text-rose-800 border-rose-300 animate-pulse'
                    : secondsRemaining <= 600
                    ? 'bg-amber-100 text-amber-800 border-amber-300'
                    : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                }`}>
                  ⏱ {formatTimer(secondsRemaining)}
                </span>
              )}
            </div>
          </div>

          {/* Question Title & Description */}
          <div>
            <h2 className="text-xl font-bold text-slate-900">{isCoding && q?.title ? q.title : q?.question}</h2>
            {isCoding && q?.codingPrompt && (
              <p className="mt-2 text-sm text-slate-700 leading-relaxed bg-slate-50 p-4 rounded-xl border border-slate-200">
                {q.codingPrompt}
              </p>
            )}
          </div>

          {/* Coding Constraints & Sample Tests */}
          {isCoding && (
            <div className="space-y-4">
              {Array.isArray(q.constraints) && q.constraints.length > 0 && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                  <p className="font-semibold text-slate-900 mb-1">Constraints:</p>
                  <ul className="list-disc pl-5 space-y-0.5">
                    {q.constraints.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Language Selector Toolbar */}
              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="flex items-center gap-2">
                  <label htmlFor="lang-select" className="text-xs font-semibold text-slate-700">Language:</label>
                  <select
                    id="lang-select"
                    value={languages[current] || 'javascript'}
                    onChange={(e) => {
                      const newLang = e.target.value;
                      setLanguages((prev) => ({ ...prev, [current]: newLang }));
                      // Switch starter template if user hasn't edited code or switches language
                      if (q && q.starterCode) {
                        const currentCode = codes[current] || '';
                        const isStarter = !currentCode || currentCode.includes('function solution') || currentCode.includes('def solution');
                        if (isStarter) {
                          if (newLang === 'python') {
                            setCodes((prev) => ({ ...prev, [current]: `# Implement solution in Python\ndef solution(data):\n    # Return solution\n    return []\n` }));
                          } else if (newLang === 'typescript') {
                            setCodes((prev) => ({ ...prev, [current]: `// Implement solution in TypeScript\nfunction solution(data: any): any {\n  // Return solution\n  return [];\n}\n` }));
                          } else {
                            setCodes((prev) => ({ ...prev, [current]: q.starterCode || `function solution(data) {\n  return [];\n}\n` }));
                          }
                        }
                      }
                      setSaveStatus('unsaved');
                    }}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-800 outline-none focus:border-indigo-600 focus:ring-1 focus:ring-indigo-600"
                  >
                    {(q.allowedLanguages || ['javascript', 'python', 'typescript']).map((lang) => (
                      <option key={lang} value={lang}>{lang.toUpperCase()}</option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  disabled={runningTests}
                  onClick={handleRunTests}
                  className="rounded-lg bg-indigo-50 border border-indigo-200 px-3 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 transition shadow-xs"
                >
                  {runningTests ? 'Running Sandbox…' : '▶ Run Sample Tests'}
                </button>
              </div>

              {/* Code Editor */}
              <div className="relative rounded-xl overflow-hidden border border-slate-300 shadow-xs">
                <Editor
                  height="380px"
                  theme="light"
                  language={languages[current] === 'typescript' ? 'typescript' : languages[current] === 'python' ? 'python' : 'javascript'}
                  value={codes[current] || ''}
                  onChange={(val) => {
                    setCodes((prev) => ({ ...prev, [current]: val || '' }));
                    setSaveStatus('unsaved');
                  }}
                  options={{
                    minimap: { enabled: false },
                    fontSize: 13,
                    lineNumbers: 'on',
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                    tabSize: 2,
                    wordWrap: 'on',
                  }}
                />
                <textarea
                  className="sr-only"
                  value={codes[current] || ''}
                  onChange={(e) => {
                    setCodes((prev) => ({ ...prev, [current]: e.target.value }));
                    setSaveStatus('unsaved');
                  }}
                  placeholder="Implement your solution"
                />
              </div>

              {/* Sample Test Results Tray */}
              {Array.isArray(q.sampleTests) && q.sampleTests.length > 0 && (
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-bold text-slate-900">Sample Test Cases</p>
                    {qTestResults.length > 0 && (
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${
                        testsPassedCount === qTestResults.length
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                          : 'bg-amber-100 text-amber-800 border border-amber-200'
                      }`}>
                        {testsPassedCount} / {qTestResults.length} Tests Passed
                      </span>
                    )}
                  </div>

                  <div className="space-y-2">
                    {q.sampleTests.map((st, idx) => {
                      const res = qTestResults[idx];
                      return (
                        <div key={idx} className="rounded-lg border border-slate-100 bg-slate-50 p-2.5 text-xs space-y-1">
                          <div className="flex items-center justify-between font-mono">
                            <span className="text-slate-600">Input: <code className="text-slate-900">{st.input}</code></span>
                            <span className="text-slate-600">Expected: <code className="text-indigo-600">{st.expectedOutput}</code></span>
                            {res && (
                              <span className={`font-semibold ${res.passed ? 'text-emerald-700' : 'text-rose-600'}`}>
                                {res.passed ? '✓ Pass' : '✗ Fail'}
                              </span>
                            )}
                          </div>
                          {res && !res.passed && (
                            <p className="text-rose-600 text-[11px] font-mono">Actual: {res.actualOutput}</p>
                          )}
                          {st.explanation && (
                            <p className="text-slate-500 text-[11px]">{st.explanation}</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Standard Text Question Response */}
          {!isCoding && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block text-sm font-medium text-slate-700">
                  Your written response
                </label>
                <SpeechTranscriber
                  onTranscript={(text) => {
                    setAnswers((prev) => ({
                      ...prev,
                      [current]: prev[current] ? `${prev[current]} ${text}` : text,
                    }));
                    setSaveStatus('unsaved');
                  }}
                />
              </div>
              <textarea
                value={answers[current] || ''}
                onChange={(e) => {
                  setAnswers((prev) => ({ ...prev, [current]: e.target.value }));
                  setSaveStatus('unsaved');
                }}
                maxLength={10000}
                rows={8}
                className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-900 text-sm outline-none focus:border-indigo-600 focus:ring-1 focus:ring-indigo-600"
                placeholder="Structure your thoughts clearly. Highlight architectural decisions, trade-offs, and practical edge cases..."
              />
            </div>
          )}

          {error && <p role="alert" className="text-rose-600 font-medium text-sm">{error}</p>}

          {/* Navigation Controls */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
            <button
              disabled={current === 0}
              onClick={() => setCurrent((c) => c - 1)}
              className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
            >
              ← Previous
            </button>

            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={saving}
                onClick={persistCurrentAnswers}
                className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                Save Draft
              </button>

              {current < room.questions.length - 1 ? (
                <button
                  disabled={saving}
                  onClick={saveAndNext}
                  className="rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 shadow-xs"
                >
                  {saving ? 'Saving…' : 'Save & Next →'}
                </button>
              ) : (
                <button
                  disabled={saving}
                  onClick={finish}
                  className="rounded-xl bg-emerald-600 px-5 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 shadow-xs"
                >
                  {saving ? 'Saving…' : 'Finish & Seal Interview ✓'}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Video & Presence Sidebar */}
        <div className="space-y-3">
          <div className="relative overflow-hidden rounded-2xl border border-slate-300 bg-slate-950 shadow-sm aspect-4/3">
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              className={`h-full w-full object-cover ${cameraInterrupted ? 'opacity-20' : ''}`}
            />
            {cameraInterrupted && (
              <div className="absolute inset-0 flex flex-col items-center justify-center p-4 text-center bg-slate-950/80">
                <p className="text-xs font-semibold text-amber-300">Camera Interrupted</p>
                <p className="text-[11px] text-slate-300 mt-1">Camera connection was lost or revoked.</p>
                <button
                  type="button"
                  onClick={resumeInterview}
                  className="mt-3 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  Reconnect Camera
                </button>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-xs space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs text-slate-600 font-medium">
                <span className={`h-2 w-2 rounded-full ${cameraInterrupted ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                {cameraInterrupted ? 'Camera interrupted' : 'Monitoring active'}
              </span>
              <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                {presenceChip}
              </span>
            </div>

            <p className="text-[11px] text-slate-500 leading-tight">
              In-memory frame checks · Zero disk persistence · Non-punitive invariant
            </p>
          </div>

          {cvNotice && (
            <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
              <p className="font-medium">{cvNotice}</p>
            </div>
          )}
        </div>
      </div>
    </Shell>
  );
}

function Shell({ children, wide }) {
  return (
    <div className="min-h-screen bg-slate-50 p-6 text-slate-900">
      <div className={`mx-auto ${wide ? 'max-w-5xl' : 'max-w-2xl'}`}>{children}</div>
    </div>
  );
}
