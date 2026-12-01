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

// Duração de um vídeo (arquivo ou URL) com o ffprobe, se existir nesta máquina. 0 = não deu para medir.
import { execFile } from 'child_process';
const FFPROBES = [process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\Microsoft\WinGet\Links\ffprobe.exe` : '', 'ffprobe'].filter(Boolean);
export function durationOf(src) {
  return new Promise((ok) => {
    const tryAt = (i) => {
      if (i >= FFPROBES.length) return ok(0);
      execFile(FFPROBES[i], ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', src], { timeout: 60000 }, (err, out) => {
        if (err) return tryAt(i + 1);
        ok(Number(String(out).trim()) || 0);
      });
    };
    tryAt(0);
  });
}
export const sameText = (a, b) => String(a || '').replace(/\s+/g, ' ').trim() === String(b || '').replace(/\s+/g, ' ').trim();
export function summarize(checks) {
  return { ok: checks.every((c) => c.ok !== false), at: Date.now(), checks };
}
