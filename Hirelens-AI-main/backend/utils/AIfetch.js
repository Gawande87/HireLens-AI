module.exports = async (url, options = {}, ms = 20000) => {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
  const data = await res.json().catch(() => ({}));
  return { res, data };
};