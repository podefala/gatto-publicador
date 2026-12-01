// Helpers HTTP compartilhados pelos adaptadores das redes.
export async function request(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) {
    const msg =
      body?.error?.message ||
      body?.error_description ||
      body?.error?.code ||
      body?.message ||
      (typeof body?.error === 'string' ? body.error : '') ||
      text.slice(0, 300);
    const code = typeof body?.error?.code === 'string' && body.error.code !== msg ? ` [${body.error.code}]` : '';
    const err = new Error(`HTTP ${res.status}: ${msg}${code}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return { body, res };
}

export const form = (data) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

export const qs = (o) => new URLSearchParams(o).toString();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
