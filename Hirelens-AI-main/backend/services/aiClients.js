'use strict';

/** Minimal client for the Python AI service (same auth as routes/AI_routes.js). */
async function requestAiService(path, options = {}) {
  const configured = (process.env.AI_SERVICE_URL || 'http://localhost:8000').replace(/\/+$/, '');
  const base = configured.endsWith('/ai') ? configured : `${configured}/ai`;
  const timeoutMs = Number(process.env.AI_REQUEST_TIMEOUT_MS) || 60000;

  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'X-Internal-Secret': process.env.INTERNAL_SERVICE_KEY || 'hirelens-internal-shared-secret-dev',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`AI service returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

const aiGet = (path) => requestAiService(path);
const aiPost = (path, body) => requestAiService(path, { method: 'POST', body: JSON.stringify(body) });

module.exports = { requestAiService, aiGet, aiPost };