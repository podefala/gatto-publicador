// YouTube Data API v3 — OAuth do Google + upload resumable + thumbnail.
import fs from 'fs';
import { request, form, qs, sleep, durationOf, sameText, summarize } from './http.js';

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  // apagar vídeo agendado que deixou de valer (evita 2 vídeos no mesmo horário) e trocar capa
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

export const label = 'YouTube';

export function isConfigured(c) {
  return !!(c.youtube.clientId && c.youtube.clientSecret);
}

export function authUrl(c, redirectUri, state) {
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + qs({
    client_id: c.youtube.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
}

export async function handleCallback(c, code, redirectUri) {
  const { body: tok } = await request('https://oauth2.googleapis.com/token', form({
    code,
    client_id: c.youtube.clientId,
    client_secret: c.youtube.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  }));
  const { body: ch } = await request('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
    headers: { Authorization: `Bearer ${tok.access_token}` },
  });
  const channel = ch.items?.[0];
  if (!channel) throw new Error('Essa conta Google não tem canal no YouTube.');
  return {
    id: channel.id,
    name: channel.snippet.title,
    avatar: channel.snippet.thumbnails?.default?.url || '',
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    expiresAt: Date.now() + (tok.expires_in - 60) * 1000,
    settings: { privacy: 'public' },
  };
}

export async function ensureToken(c, acc) {
  if (acc.expiresAt > Date.now()) return acc;
  if (!acc.refreshToken) throw new Error('Token do YouTube expirou — reconecte a conta.');
  const { body } = await request('https://oauth2.googleapis.com/token', form({
    client_id: c.youtube.clientId,
    client_secret: c.youtube.clientSecret,
    refresh_token: acc.refreshToken,
    grant_type: 'refresh_token',
  }));
  acc.accessToken = body.access_token;
  acc.expiresAt = Date.now() + (body.expires_in - 60) * 1000;
  return acc;
}

// trava anti-duplicado: procura nos últimos envios do canal um vídeo com o mesmo título (inclui agendados/privados)
async function findDuplicate(acc, title) {
  const H = { headers: { Authorization: `Bearer ${acc.accessToken}` } };
  const { body: ch } = await request('https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true', H);
  const up = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!up) return null;
  const { body: pl } = await request(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=15&playlistId=${up}`, H);
  const hit = (pl.items || []).find((i) => sameText(i.snippet?.title, title) && Date.now() - Date.parse(i.snippet.publishedAt) < 3 * 864e5);
  return hit ? hit.snippet.resourceId.videoId : null;
}

export async function publish(c, acc, post, log) {
  await ensureToken(c, acc);
  try {
    const dupId = await findDuplicate(acc, post.headline.slice(0, 100));
    if (dupId) { log('Já estava no YouTube — não enviei de novo.'); return { remoteId: dupId, url: `https://youtube.com/shorts/${dupId}`, warnings: ['Esse vídeo já estava no canal: não enviei de novo (evita duplicado).'], duplicate: true }; }
  } catch (e) { log('Não consegui checar duplicado no YouTube: ' + e.message); }
  const video = fs.readFileSync(post.videoPath);
  const title = post.headline.slice(0, 100);
  const tags = post.hashtags.map((h) => h.replace(/^#/, ''));
  const description = [post.description, [...post.hashtags, '#Shorts'].join(' ')].filter(Boolean).join('\n\n');

  log('Enviando vídeo para o YouTube…');
  const meta = {
    snippet: { title, description, tags, categoryId: '22' },
    status: { privacyStatus: acc.settings?.privacy || 'public', selfDeclaredMadeForKids: false },
  };
  // Agendamento nativo: o vídeo sobe agora como privado e o próprio YouTube publica no horário.
  if (post.publishAt) {
    meta.status.privacyStatus = 'private';
    meta.status.publishAt = new Date(post.publishAt).toISOString();
    log(`Enviando e agendando no YouTube para ${new Date(post.publishAt).toLocaleString('pt-BR')}…`);
  }
  const init = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${acc.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(video.length),
        'X-Upload-Content-Type': 'video/*',
      },
      body: JSON.stringify(meta),
    }
  );
  if (!init.ok) {
    const t = await init.text();
    let msg = t.slice(0, 300);
    try { msg = JSON.parse(t).error.message; } catch {}
    if (init.status === 401) msg = 'login expirado ou inválido — reconecte o YouTube nesta sessão.';
    if (/quota/i.test(msg)) msg = 'cota diária da API do YouTube acabou (renova à meia-noite do Pacífico).';
    throw new Error(`YouTube recusou o upload: ${msg}`);
  }
  const location = init.headers.get('location');
  const { body: uploaded } = await request(location, {
    method: 'PUT',
    headers: { 'Content-Type': 'video/*' },
    body: video,
  });

  const warnings = [];
  if (post.coverPath && fs.existsSync(post.coverPath)) {
    try {
      log('Aplicando a thumbnail…');
      await request(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${uploaded.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acc.accessToken}`, 'Content-Type': 'image/jpeg' },
        body: fs.readFileSync(post.coverPath),
      });
    } catch (e) {
      warnings.push('Thumbnail não aplicada (o canal precisa estar verificado no YouTube): ' + e.message);
    }
  }
  if (post.publishAt && uploaded.status?.privacyStatus === 'private' && !uploaded.status?.publishAt) {
    warnings.push('O YouTube não aceitou o agendamento (app ainda não auditado pelo Google): o vídeo ficou privado. Peça a auditoria da API para publicar público.');
  }
  return { remoteId: uploaded.id, url: `https://youtube.com/shorts/${uploaded.id}`, warnings };
}

// Confere no próprio YouTube: título, descrição, vídeo completo processado e capa
export async function verify(c, acc, post, result) {
  await ensureToken(c, acc);
  let v;
  for (let i = 0; i < 12; i++) {
    const { body } = await request(`https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status,processingDetails&id=${result.remoteId}`, { headers: { Authorization: `Bearer ${acc.accessToken}` } });
    v = body.items?.[0];
    if (!v || v.processingDetails?.processingStatus !== 'processing') break;
    await sleep(15000);
  }
  if (!v) return summarize([{ what: 'Vídeo encontrado no canal', ok: false }]);
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(v.contentDetails?.duration || '') || [];
  const dur = (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
  const local = post.durationSec || (post.videoPath ? await durationOf(post.videoPath) : 0);
  const desc = [post.description, [...post.hashtags, '#Shorts'].join(' ')].filter(Boolean).join('\n\n');
  const failed = ['failed', 'rejected', 'deleted'].includes(v.status?.uploadStatus);
  return summarize([
    { what: 'Vídeo processado', ok: !failed, note: v.status?.uploadStatus },
    { what: 'Título', ok: sameText(v.snippet?.title, post.headline.slice(0, 100)) },
    { what: 'Descrição com hashtags', ok: sameText(v.snippet?.description, desc) },
    ...(local && dur ? [{ what: 'Vídeo completo (duração)', ok: Math.abs(local - dur) <= 1.6, note: `${dur}s de ${Math.round(local)}s` }] : []),
    { what: 'Capa', ok: !!v.snippet?.thumbnails, note: (result.warnings || []).some((w) => /Thumbnail/.test(w)) ? 'capa personalizada recusada (canal não verificado)' : 'ok' },
    { what: 'Visibilidade', ok: true, note: v.status?.publishAt ? `agendado ${new Date(v.status.publishAt).toLocaleString('pt-BR')}` : v.status?.privacyStatus },
  ]);
}

// Troca a thumbnail de um vídeo já enviado (ex.: capa corrigida depois do agendamento)
export async function setThumbnail(c, acc, videoId, file) {
  await ensureToken(c, acc);
  await request(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${videoId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${acc.accessToken}`, 'Content-Type': 'image/jpeg' },
    body: fs.readFileSync(file),
  });
}

// Apaga um vídeo do canal (ex.: agendamento que deixou de valer). Precisa da permissão youtube.force-ssl.
export async function deleteVideo(c, acc, videoId) {
  await ensureToken(c, acc);
  const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?id=${videoId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${acc.accessToken}` } });
  if (r.status === 204 || r.status === 404) return true;
  const t = await r.text();
  if (r.status === 403 && /insufficient|scope|permission/i.test(t)) throw Object.assign(new Error('Falta a permissão de apagar no YouTube — reconecte o YouTube nesta sessão.'), { needsScope: true });
  throw new Error(`YouTube não apagou (${r.status}): ${t.slice(0, 200)}`);
}
