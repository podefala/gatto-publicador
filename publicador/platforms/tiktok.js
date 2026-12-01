// TikTok Content Posting API — Login Kit + upload de arquivo em partes.
// Modos: "direct" (publica direto) ou "inbox" (vai como rascunho na caixa do app TikTok).
import fs from 'fs';
import { request, form, qs, sleep, durationOf, sameText, summarize } from './http.js';
import { buildCaption } from './instagram.js';

const API = 'https://open.tiktokapis.com/v2';
const SCOPES = ['user.info.basic', 'video.publish', 'video.upload'];

export const label = 'TikTok';

export function isConfigured(c) {
  return !!(c.tiktok.clientKey && c.tiktok.clientSecret);
}

export function authUrl(c, redirectUri, state) {
  return 'https://www.tiktok.com/v2/auth/authorize/?' + qs({
    client_key: c.tiktok.clientKey,
    scope: SCOPES.join(','),
    response_type: 'code',
    redirect_uri: redirectUri,
    state,
  });
}

function tokenSave(tok) {
  return {
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    expiresAt: Date.now() + (tok.expires_in - 60) * 1000,
    refreshExpiresAt: Date.now() + (tok.refresh_expires_in || 31536000) * 1000,
  };
}

export async function handleCallback(c, code, redirectUri) {
  const { body: tok } = await request(`${API}/oauth/token/`, form({
    client_key: c.tiktok.clientKey,
    client_secret: c.tiktok.clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
  }));
  if (tok.error) throw new Error(tok.error_description || tok.error);
  const { body: info } = await request(`${API}/user/info/?fields=open_id,display_name,avatar_url`, {
    headers: { Authorization: `Bearer ${tok.access_token}` },
  });
  const u = info.data?.user || {};
  const acc = {
    id: tok.open_id || u.open_id,
    name: u.display_name || 'TikTok',
    avatar: u.avatar_url || '',
    ...tokenSave(tok),
    settings: { mode: 'direct', privacy: '' },
  };
  try {
    const ci = await creatorInfo(acc);
    acc.privacyOptions = ci.privacy_level_options || [];
    acc.settings.privacy = acc.privacyOptions.includes('PUBLIC_TO_EVERYONE') ? 'PUBLIC_TO_EVERYONE' : acc.privacyOptions[0] || 'SELF_ONLY';
    if (ci.creator_username) acc.username = ci.creator_username;
  } catch {}
  return acc;
}

async function ensureToken(c, acc) {
  if (acc.expiresAt > Date.now()) return acc;
  const { body } = await request(`${API}/oauth/token/`, form({
    client_key: c.tiktok.clientKey,
    client_secret: c.tiktok.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: acc.refreshToken,
  }));
  if (body.error) throw new Error('Token do TikTok expirou — reconecte a conta.');
  Object.assign(acc, tokenSave(body));
  return acc;
}

async function creatorInfo(acc) {
  const { body } = await request(`${API}/post/publish/creator_info/query/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${acc.accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: '{}',
  });
  return body.data || {};
}

function chunkPlan(size) {
  const MB = 1024 * 1024;
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 10 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) }; // último chunk absorve o resto
}

// TikTok não aceita capa em imagem pela API: a capa do canal entra como o 1º quadro (1/30 s, invisível) e vira a capa
import { execFile } from 'child_process';
import os from 'os';
import path from 'path';
const FFMPEGS = [process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\Microsoft\WinGet\Links\ffmpeg.exe` : '', 'ffmpeg'].filter(Boolean);
function ff(args) {
  return new Promise((ok, fail) => {
    const tryAt = (i) => {
      if (i >= FFMPEGS.length) return fail(new Error('ffmpeg não encontrado'));
      execFile(FFMPEGS[i], args, { timeout: 15 * 60e3, maxBuffer: 1 << 24 }, (err) => (err ? (err.code === 'ENOENT' ? tryAt(i + 1) : fail(err)) : ok()));
    };
    tryAt(0);
  });
}
async function videoWithCover(post, log) {
  if (!post.coverPath || !fs.existsSync(post.coverPath)) return null;
  const out = path.join(os.tmpdir(), `gatto-tt-${post.id}.mp4`);
  if (fs.existsSync(out)) return out;
  log?.('Colocando a capa do canal no TikTok…');
  await ff(['-y', '-loglevel', 'error', '-loop', '1', '-framerate', '30', '-t', '0.0334', '-i', post.coverPath,
    '-f', 'lavfi', '-t', '0.0334', '-i', 'anullsrc=r=44100:cl=stereo', '-i', post.videoPath,
    '-filter_complex', '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30,format=yuv420p[c];[2:v]scale=1080:1920,setsar=1,fps=30,format=yuv420p[v];[2:a]aresample=44100,aformat=channel_layouts=stereo[a];[c][1:a][v][a]concat=n=2:v=1:a=1[ov][oa]',
    '-map', '[ov]', '-map', '[oa]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]);
  return out;
}

export async function publish(c, acc, post, log) {
  await ensureToken(c, acc);
  let withCover = null;
  try { withCover = await videoWithCover(post, log); } catch (e) { log?.('Capa no TikTok não aplicada: ' + e.message); }
  const video = fs.readFileSync(withCover || post.videoPath);
  const { chunkSize, count } = chunkPlan(video.length);
  let inbox = acc.settings?.mode === 'inbox';
  const extraWarnings = [];
  const headers = { Authorization: `Bearer ${acc.accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' };
  const source_info = { source: 'FILE_UPLOAD', video_size: video.length, chunk_size: chunkSize, total_chunk_count: count };

  let privacy = acc.settings?.privacy;
  if (!inbox) {
    const ci = await creatorInfo(acc);
    const opts = ci.privacy_level_options || [];
    acc.privacyOptions = opts;
    if (!opts.includes(privacy)) privacy = opts.includes('PUBLIC_TO_EVERYONE') ? 'PUBLIC_TO_EVERYONE' : opts[0] || 'SELF_ONLY';
  }

  log(inbox ? 'Enviando rascunho para o TikTok…' : 'Preparando post no TikTok…');
  const body = inbox
    ? { source_info }
    : {
        post_info: {
          title: buildCaption(post),
          privacy_level: privacy,
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
          video_cover_timestamp_ms: withCover ? 0 : post.coverTimestampMs || 1000,
        },
        source_info,
      };
  let init;
  try {
    ({ body: init } = await request(`${API}/post/publish/${inbox ? 'inbox/' : ''}video/init/`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }));
  } catch (e) {
    // App ainda não auditado + conta pública: o TikTok bloqueia post direto. Manda como rascunho.
    if (inbox || e.body?.error?.code !== 'unaudited_client_can_only_post_to_private_accounts') throw e;
    inbox = true;
    extraWarnings.push('App do TikTok ainda não auditado e a conta é pública: enviado como RASCUNHO. Abra o app do TikTok (notificações) para publicar.');
    log('Enviando rascunho para o TikTok…');
    ({ body: init } = await request(`${API}/post/publish/inbox/video/init/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source_info }),
    }));
  }
  if (init.error?.code && init.error.code !== 'ok') throw new Error(init.error.message || init.error.code);
  const { publish_id, upload_url } = init.data;

  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const end = i === count - 1 ? video.length : start + chunkSize;
    log(`Enviando vídeo para o TikTok… ${Math.round((end / video.length) * 100)}%`);
    const res = await fetch(upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end - 1}/${video.length}` },
      body: video.subarray(start, end),
    });
    if (!res.ok && res.status !== 206) throw new Error(`TikTok recusou o upload (${res.status}): ${await res.text()}`);
  }

  log('TikTok processando…');
  for (let i = 0; i < 120; i++) {
    await sleep(5000);
    const { body: st } = await request(`${API}/post/publish/status/fetch/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ publish_id }),
    });
    const s = st.data?.status;
    if (s === 'FAILED') throw new Error('TikTok falhou: ' + (st.data?.fail_reason || 'motivo desconhecido'));
    if (s === 'SEND_TO_USER_INBOX') {
      return { remoteId: publish_id, url: 'https://www.tiktok.com/', warnings: extraWarnings.length ? extraWarnings : ['Enviado como rascunho: abra o app do TikTok (notificações) para finalizar. Legenda copiada no Gatto.'] };
    }
    if (s === 'PUBLISH_COMPLETE') {
      const vid = st.data?.publicaly_available_post_id?.[0];
      const user = acc.username ? `@${acc.username}` : '';
      const warnings = privacy === 'SELF_ONLY'
        ? ['Publicado como PRIVADO: apps do TikTok não auditados só podem postar em modo privado. Peça a auditoria do app para postar público.']
        : [];
      return { remoteId: vid || publish_id, url: vid && user ? `https://www.tiktok.com/${user}/video/${vid}` : 'https://www.tiktok.com/', warnings };
    }
  }
  throw new Error('TikTok demorou demais para processar.');
}

// TikTok: a API só confirma o status do envio (não deixa ler o post). Rascunho = conferir no app.
export async function verify(c, acc, post, result) {
  const draft = (result.warnings || []).some((w) => /rascunho/i.test(w));
  return summarize([{ what: draft ? 'Rascunho chegou no app do TikTok (falta tocar em publicar lá)' : 'TikTok confirmou a publicação', ok: true, note: draft ? 'legenda no Gatto para copiar' : '' }]);
}
