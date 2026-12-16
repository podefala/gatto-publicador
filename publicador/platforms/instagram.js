// Instagram API com Login do Instagram (contas Profissionais: Criador ou Empresa).
// Não precisa de Página do Facebook. Publica Reels via container + media_publish.
import fs from 'fs';
import path from 'path';
import { request, form, qs, sleep, durationOf, sameText, summarize } from './http.js';

const SCOPES = ['instagram_business_basic', 'instagram_business_content_publish'];
// acc.api = 'fb' → token do login unificado (graph.facebook.com); senão graph.instagram.com
const G = (c, acc) => `https://graph.${acc?.api === 'fb' ? 'facebook' : 'instagram'}.com/${c.graphVersion || 'v23.0'}`;

export const label = 'Instagram';

// Conectar colando um token (gerado no painel da Meta) não precisa de chaves nem de URL https.
export function isConfigured() {
  return true;
}
export function hasOAuthKeys(c) {
  return !!(c.instagram.appId && c.instagram.appSecret);
}

// Aceita token do Instagram (IGAA…, graph.instagram.com) ou do login unificado/Facebook (EAA…).
export async function connectWithToken(c, raw) {
  const token = String(raw || '').trim().replace(/^Bearers+/i, '');
  if (token.length < 20) throw new Error('Token inválido — copie o token inteiro do painel da Meta.');
  try {
    const { body: me } = await request(`${G(c)}/me?` + qs({ fields: 'user_id,username,profile_picture_url', access_token: token }));
    let expiresAt = Date.now() + 60 * 864e5;
    try {
      const { body: r } = await request('https://graph.instagram.com/refresh_access_token?' + qs({ grant_type: 'ig_refresh_token', access_token: token }));
      if (r.access_token) return acct(me, r.access_token, Date.now() + r.expires_in * 1000, 'ig');
    } catch {}
    return acct(me, token, expiresAt, 'ig');
  } catch (eIg) {
    const F = G(c, { api: 'fb' });
    let ig;
    const tries = [];
    // 1) Token do login unificado: o debug_token lista os IDs das contas do Instagram autorizadas
    if (c.instagram.appId && c.instagram.appSecret) {
      try {
        const { body } = await request(`${F}/debug_token?` + qs({ input_token: token, access_token: `${c.instagram.appId}|${c.instagram.appSecret}` }));
        const ids = [...new Set((body.data?.granular_scopes || [])
          .filter((g) => /^instagram_/.test(g.scope))
          .flatMap((g) => g.target_ids || []))];
        for (const id of ids) {
          try {
            const { body: u } = await request(`${F}/${id}?` + qs({ fields: 'id,username,profile_picture_url', access_token: token }));
            if (u.username) { ig = u; break; }
          } catch (e) { tries.push('conta ' + id + ': ' + e.message); }
        }
        if (!ids.length) tries.push('debug_token sem contas do Instagram: ' + JSON.stringify(body.data?.granular_scopes || []));
      } catch (e) { tries.push('debug_token: ' + e.message); }
    }
    // 2) Token de usuário do Facebook com Página ligada ao Instagram
    if (!ig) {
      try {
        const { body } = await request(`${F}/me/accounts?` + qs({ fields: 'instagram_business_account{id,username,profile_picture_url}', access_token: token }));
        ig = (body.data || []).map((p) => p.instagram_business_account).find(Boolean);
      } catch (e) { tries.push('me/accounts: ' + e.message); }
    }
    // 3) Token de usuário do sistema (login unificado): contas do Instagram atribuídas pelo portfólio
    if (!ig) {
      const F2 = F;
      const pick = (arr) => (arr || []).find((x) => x && x.username);
      const probes = [
        `${F2}/me/instagram_accounts?` + qs({ fields: 'id,username,profile_pic', access_token: token }),
        `${F2}/me/assigned_instagram_accounts?` + qs({ fields: 'id,username,profile_picture_url', access_token: token }),
      ];
      for (const u of probes) {
        if (ig) break;
        try { const { body } = await request(u); const x = pick(body.data); if (x) ig = { ...x, profile_picture_url: x.profile_picture_url || x.profile_pic }; } catch (e) { tries.push(u.split('?')[0].split('/').slice(-2).join('/') + ': ' + e.message); }
      }
      if (!ig) {
        try {
          const { body } = await request(`${F2}/me/businesses?` + qs({ fields: 'id', access_token: token }));
          for (const b of body.data || []) {
            for (const edge of ['owned_instagram_accounts', 'instagram_accounts', 'client_instagram_assets']) {
              if (ig) break;
              try {
                const { body: r } = await request(`${F2}/${b.id}/${edge}?` + qs({ fields: 'id,username,profile_pic', access_token: token }));
                const x = pick(r.data); if (x) ig = { ...x, profile_picture_url: x.profile_pic };
              } catch (e) { tries.push(edge + ': ' + e.message); }
            }
          }
        } catch (e) { tries.push('me/businesses: ' + e.message); }
      }
    }
    // 4) Token que já é da própria conta do Instagram
    if (!ig) {
      try {
        const { body } = await request(`${F}/me?` + qs({ fields: 'id,username', access_token: token }));
        if (body.username) ig = body;
      } catch (e) { tries.push('me: ' + e.message); }
    }
    if (!ig) {
      console.error('[instagram] não achei a conta:', eIg.message, tries);
      // guarda o acesso por 1h só neste PC para diagnóstico (data/tmp, apagado depois)
      try { fs.mkdirSync('data/tmp', { recursive: true }); fs.writeFileSync('data/tmp/ig-last-token.txt', token); } catch {}
      throw new Error('Não achei nenhuma conta do Instagram com esse acesso. Detalhes no terminal do Gatto.');
    }
    return acct({ user_id: ig.id, username: ig.username, profile_picture_url: ig.profile_picture_url }, token, 0, 'fb');
  }
}
function acct(me, token, expiresAt, api) {
  return {
    id: String(me.user_id || me.id),
    name: '@' + me.username,
    avatar: me.profile_picture_url || '',
    accessToken: token,
    api,
    expiresAt, // 0 = não expira (token de usuário do sistema)
    refreshedAt: Date.now(),
    settings: { shareToFeed: true },
  };
}

export function authUrl(c, redirectUri, state) {
  // App novo da Meta: login unificado (Login do Facebook para Empresas com config_id)
  if (c.instagram.configId) {
    return `https://www.facebook.com/${c.graphVersion || 'v23.0'}/dialog/oauth?` + qs({
      client_id: c.instagram.appId,
      config_id: c.instagram.configId,
      redirect_uri: redirectUri,
      response_type: 'code',
      override_default_response_type: 'true',
      state,
    });
  }
  return 'https://www.instagram.com/oauth/authorize?' + qs({
    client_id: c.instagram.appId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(','),
    enable_fb_login: '0',
    state,
  });
}

export async function handleCallback(c, code, redirectUri) {
  if (c.instagram.configId) {
    const { body } = await request(`https://graph.facebook.com/${c.graphVersion || 'v23.0'}/oauth/access_token?` + qs({
      client_id: c.instagram.appId,
      client_secret: c.instagram.appSecret,
      redirect_uri: redirectUri,
      code: code.replace(/#_$/, ''),
    }));
    return connectWithToken(c, body.access_token);
  }
  const { body: short } = await request('https://api.instagram.com/oauth/access_token', form({
    client_id: c.instagram.appId,
    client_secret: c.instagram.appSecret,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    code: code.replace(/#_$/, ''),
  }));
  const shortTok = short.access_token || short.data?.[0]?.access_token;
  const { body: long } = await request('https://graph.instagram.com/access_token?' + qs({
    grant_type: 'ig_exchange_token',
    client_secret: c.instagram.appSecret,
    access_token: shortTok,
  }));
  const { body: me } = await request(`${G(c)}/me?` + qs({
    fields: 'user_id,username,profile_picture_url',
    access_token: long.access_token,
  }));
  return {
    id: String(me.user_id || me.id),
    name: '@' + me.username,
    avatar: me.profile_picture_url || '',
    accessToken: long.access_token,
    expiresAt: Date.now() + (long.expires_in || 5184000) * 1000,
    refreshedAt: Date.now(),
    settings: { shareToFeed: true },
  };
}

// Tokens longos duram 60 dias; renovamos quando faltam < 15 dias.
async function ensureToken(c, acc) {
  if (acc.api === 'fb' || !acc.expiresAt) return acc;
  const left = acc.expiresAt - Date.now();
  if (left > 15 * 864e5) return acc;
  if (left < 0) throw new Error('Token do Instagram expirou — reconecte a conta.');
  const { body } = await request('https://graph.instagram.com/refresh_access_token?' + qs({
    grant_type: 'ig_refresh_token',
    access_token: acc.accessToken,
  }));
  acc.accessToken = body.access_token;
  acc.expiresAt = Date.now() + body.expires_in * 1000;
  acc.refreshedAt = Date.now();
  return acc;
}

export async function publish(c, acc, post, log) {
  await ensureToken(c, acc);
  const caption = igCaption(post);
  const warnings = [];
  // trava anti-duplicado: se esse mesmo post já está no perfil (mesmo texto, últimos 3 dias), não publica de novo
  try {
    const { body } = await request(`${G(c, acc)}/${acc.id}/media?` + qs({ fields: 'id,caption,permalink,timestamp', limit: 15, access_token: acc.accessToken }));
    const dup = (body.data || []).find((m) => sameText(m.caption, caption) && Date.now() - Date.parse(m.timestamp) < 3 * 864e5);
    if (dup) { log('Já estava publicado no Instagram — não publiquei de novo.'); return { remoteId: dup.id, url: dup.permalink, warnings: ['Esse post já estava no Instagram: não publiquei de novo (evita duplicado).'], duplicate: true }; }
  } catch (e) { log('Não consegui checar duplicado no Instagram: ' + e.message); }
  let publicBase = c.publicBaseUrl.startsWith('https://') ? c.publicBaseUrl : '';
  if (publicBase) {
    // Túnel temporário pode ter mudado/caído: se não responder, envia o vídeo direto.
    try {
      const r = await fetch(`${publicBase}/media/__ping`, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
      if (r.status >= 500 || r.status === 530) publicBase = '';
    } catch { publicBase = ''; }
    if (!publicBase) warnings.push('Endereço https fora do ar — vídeo enviado direto (sem capa personalizada).');
  }
  const mediaUrl = (p) => `${publicBase}/media/${path.relative(post.uploadsRoot, p).split(path.sep).join('/')}`;

  let containerId;
  // 16/12: o envio direto (rupload) passou a dar ProcessingFailedError — na nuvem o vídeo vai por link público do GitHub (repo público)
  if (post.publicVideoUrl && !post.noPublicLink) {
    log('Criando Reel no Instagram (via link do GitHub)…');
    const params = { media_type: 'REELS', video_url: post.publicVideoUrl, caption, share_to_feed: String(acc.settings?.shareToFeed !== false), access_token: acc.accessToken };
    if (post.igThumbMs != null) params.thumb_offset = String(Math.round(post.igThumbMs));
    else if (post.publicCoverUrl) params.cover_url = post.publicCoverUrl;
    const { body } = await request(`${G(c, acc)}/${acc.id}/media`, form(params));
    containerId = body.id;
  } else if (publicBase) {
    // Caminho com URL pública: o Instagram baixa o vídeo e a capa direto do Gatto.
    log('Criando Reel no Instagram (via URL pública)…');
    const params = {
      media_type: 'REELS',
      video_url: mediaUrl(post.videoPath),
      caption,
      share_to_feed: String(acc.settings?.shareToFeed !== false),
      access_token: acc.accessToken,
    };
    // Instagram: sem capa feita — usa um momento do próprio vídeo com palavras chamativas na tela
    if (post.igThumbMs != null) params.thumb_offset = String(Math.round(post.igThumbMs));
    else if (post.coverPath) params.cover_url = mediaUrl(post.coverPath);
    const { body } = await request(`${G(c, acc)}/${acc.id}/media`, form(params));
    containerId = body.id;
  } else {
    // Upload direto (resumable) — funciona sem URL pública, mas sem capa personalizada.
    log('Enviando vídeo para o Instagram…');
    const { body } = await request(`${G(c, acc)}/${acc.id}/media`, form({
      media_type: 'REELS',
      upload_type: 'resumable',
      caption,
      ...(post.igThumbMs != null ? { thumb_offset: String(Math.round(post.igThumbMs)) } : {}),
      share_to_feed: String(acc.settings?.shareToFeed !== false),
      access_token: acc.accessToken,
    }));
    containerId = body.id;
    const video = fs.readFileSync(post.videoPath);
    await request(body.uri || `https://rupload.facebook.com/ig-api-upload/${c.graphVersion || 'v23.0'}/${containerId}`, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${acc.accessToken}`,
        offset: '0',
        file_size: String(video.length),
      },
      body: video,
    });
    if (post.coverPath && post.igThumbMs == null) warnings.push('Capa personalizada no Instagram exige uma URL pública https (veja Configurações). Usamos o 1º frame.');
  }

  log('Instagram processando o vídeo…');
  for (let i = 0; i < 120; i++) {
    await sleep(5000);
    const { body } = await request(`${G(c, acc)}/${containerId}?` + qs({ fields: 'status_code,status', access_token: acc.accessToken }));
    if (body.status_code === 'FINISHED') break;
    if (body.status_code === 'ERROR' || body.status_code === 'EXPIRED') {
      throw new Error('Instagram não conseguiu processar o vídeo: ' + (body.status || body.status_code));
    }
    if (i === 119) throw new Error('Instagram demorou demais para processar o vídeo.');
  }

  // 2ª trava anti-duplicado, logo antes de publicar: uma tentativa anterior (nuvem) pode ter dado "erro" e mesmo assim ter saído
  try {
    const { body } = await request(`${G(c, acc)}/${acc.id}/media?` + qs({ fields: 'id,caption,permalink,timestamp', limit: 15, access_token: acc.accessToken }));
    const dup = (body.data || []).find((m) => sameText(m.caption, caption) && Date.now() - Date.parse(m.timestamp) < 3 * 864e5);
    if (dup) { log('Já estava publicado no Instagram — não publiquei de novo.'); return { remoteId: dup.id, url: dup.permalink, warnings: ['Esse post já estava no Instagram: não publiquei de novo (evita duplicado).'], duplicate: true }; }
  } catch (e) { throw new Error('Não consegui conferir se já estava no Instagram — não publiquei para não duplicar: ' + e.message); }

  log('Publicando Reel…');
  const { body: pub } = await request(`${G(c, acc)}/${acc.id}/media_publish`, form({
    creation_id: containerId,
    access_token: acc.accessToken,
  }));
  let url = `https://www.instagram.com/${acc.name.replace('@', '')}/reels/`;
  try {
    const { body } = await request(`${G(c, acc)}/${pub.id}?` + qs({ fields: 'permalink', access_token: acc.accessToken }));
    if (body.permalink) url = body.permalink;
  } catch {}
  return { remoteId: pub.id, url, warnings };
}

// Instagram não tem título: usa a legenda própria (gancho + corpo + CTA + hashtags) quando existe
export function igCaption(post) {
  const t = String(post.igCaption || '').trim();
  if (!t) return buildCaption(post);
  const miss = (post.hashtags || []).filter((h) => !t.toLowerCase().includes(h.toLowerCase()));
  if (!miss.length) return t.slice(0, 2200);
  const lastLine = t.split('\n').pop();
  return (t + (/#\w/.test(lastLine) ? ' ' : '\n\n') + miss.join(' ')).slice(0, 2200);
}

export function buildCaption(post) {
  return [post.headline, post.description, post.hashtags.join(' ')].filter(Boolean).join('\n\n').slice(0, 2200);
}

// Confere no próprio Instagram o que subiu: vídeo completo, capa e texto com hashtags
export async function verify(c, acc, post, result) {
  const { body: m } = await request(`${G(c, acc)}/${result.remoteId}?` + qs({ fields: 'caption,media_type,media_product_type,thumbnail_url,permalink,media_url', access_token: acc.accessToken }));
  const checks = [
    { what: 'Vídeo publicado como Reel', ok: m.media_type === 'VIDEO' },
    { what: 'Texto e hashtags iguais ao enviado', ok: sameText(m.caption, igCaption(post)) },
    { what: 'Capa', ok: !!m.thumbnail_url, note: post.igThumbMs != null ? `momento do vídeo em ${(post.igThumbMs / 1000).toFixed(1)}s` : post.coverPath ? 'capa personalizada enviada' : '1º frame' },
  ];
  const local = post.durationSec || (post.videoPath ? await durationOf(post.videoPath) : 0);
  const remote = m.media_url ? await durationOf(m.media_url) : 0;
  if (local && remote) checks.push({ what: 'Vídeo completo (duração)', ok: Math.abs(local - remote) <= 1.2, note: `${remote.toFixed(1)}s de ${local.toFixed(1)}s` });
  return summarize(checks);
}
