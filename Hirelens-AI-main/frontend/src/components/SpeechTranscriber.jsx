import { useCallback, useEffect, useRef, useState } from 'react';

// Optional dictation helper built on the browser Web Speech API. Audio is handled entirely by the
// browser's speech engine; nothing is recorded or uploaded by HireLens. The button hides itself
// when the browser has no support, so typing always remains available.
export default function SpeechTranscriber({ onTranscript, lang = 'en-US', disabled = false }) {
  const SpeechRecognition =
    typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
  const recognitionRef = useRef(null);
  const onTranscriptRef = useRef(onTranscript);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  }, [onTranscript]);

  const stop = useCallback(() => {
    try { recognitionRef.current?.stop(); } catch { /* already stopped */ }
    setListening(false);
  }, []);

  useEffect(() => () => {
    try { recognitionRef.current?.abort(); } catch { /* ignore */ }
  }, []);

  const start = () => {
    if (!SpeechRecognition || disabled) return;
    setError('');
    const recognition = new SpeechRecognition();
    recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        if (event.results[i].isFinal) {
          const text = event.results[i][0].transcript.trim();
          if (text) onTranscriptRef.current?.(text);
        }
      }
    };
    recognition.onerror = (event) => {
      setListening(false);
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setError('Microphone permission was denied.');
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        setError('Dictation stopped unexpectedly.');
      }
    };
    recognition.onend = () => setListening(false);
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setListening(true);
    } catch {
      setError('Could not start dictation.');
    }
  };

  if (!SpeechRecognition) return null;

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={listening ? stop : start}
        disabled={disabled}
        aria-pressed={listening}
        className={`rounded-lg border px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${
          listening
            ? 'border-rose-300 bg-rose-50 text-rose-700'
            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
        }`}
      >
        {listening ? '■ Stop dictation' : '🎤 Dictate'}
      </button>
      {error && <span role="alert" className="text-xs text-rose-600">{error}</span>}
    </div>
  );
}
