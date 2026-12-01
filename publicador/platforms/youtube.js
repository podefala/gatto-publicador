// YouTube Data API v3 — OAuth do Google + upload resumable + thumbnail.
import fs from 'fs';
import { request, form, qs } from './http.js';

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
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

async function ensureToken(c, acc) {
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

export async function publish(c, acc, post, log) {
  await ensureToken(c, acc);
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
