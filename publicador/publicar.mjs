// Gatto — robô publicador (roda no GitHub Actions, sem depender do PC).
// Lê agenda.json, publica os posts que venceram e grava o resultado em resultados/<id>.json.
// Tokens ficam criptografados (AES-256-GCM) em contas.enc / contas-nuvem.enc; a chave é o secret GATTO_KEY.
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { spawn, execFileSync } from 'child_process';
import * as instagram from './platforms/instagram.js';
import * as tiktok from './platforms/tiktok.js';
import * as youtube from './platforms/youtube.js';

const PLATFORMS = { instagram, tiktok, youtube };
const ROOT = process.cwd();
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GITHUB_TOKEN;
const KEY = Buffer.from(process.env.GATTO_KEY || '', 'hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- cripto ----------
function decrypt(txt) {
  const { iv, tag, data } = JSON.parse(txt);
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8'));
}
function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
}
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); } catch { return def; } };

// ---------- contas: junta a versão do PC com a renovada aqui (vale a mais nova) ----------
function loadState() {
  const base = fs.existsSync('contas.enc') ? decrypt(fs.readFileSync('contas.enc', 'utf8')) : { config: {}, accounts: {} };
  const nuvem = fs.existsSync('contas-nuvem.enc') ? decrypt(fs.readFileSync('contas-nuvem.enc', 'utf8')) : { accounts: {} };
  for (const [sid, accs] of Object.entries(nuvem.accounts || {})) {
    for (const [pl, a] of Object.entries(accs || {})) {
      const b = base.accounts?.[sid]?.[pl];
      if (b && (a.refreshedAt || 0) > (b.refreshedAt || 0)) base.accounts[sid][pl] = { ...b, ...a, settings: b.settings };
    }
  }
  return base;
}

// ---------- GitHub ----------
async function gh(p, opts = {}) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/${p}`, { ...opts, headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', ...(opts.headers || {}) } });
  if (!r.ok && r.status !== 404) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r;
}
async function download(asset, dest) {
  const r = await gh(`releases/assets/${asset.id}`, { headers: { Accept: 'application/octet-stream' } });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
}

// ---------- túnel https temporário (para o Instagram baixar vídeo e capa) ----------
async function startTunnel(mediaDir) {
  const srv = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url || '').split('?')[0]);
    const f = path.join(mediaDir, p.replace(/^\/media\//, ''));
    if (!p.startsWith('/media/') || !f.startsWith(mediaDir) || !fs.existsSync(f)) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': f.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4', 'Content-Length': fs.statSync(f).size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(f).pipe(res);
  }).listen(8099, '127.0.0.1');
  const bin = path.join(ROOT, 'cloudflared');
  if (!fs.existsSync(bin)) {
    execFileSync('curl', ['-sSL', '-o', bin, 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64']);
    fs.chmodSync(bin, 0o755);
  }
  const cf = spawn(bin, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8099']);
  let out = '';
  cf.on('error', (e) => log('cloudflared erro:', e.message));
  const url = await new Promise((ok) => {
    const t = setTimeout(() => { log('cloudflared não deu endereço. Saída:\n' + out.slice(-2500)); ok(''); }, 90e3);
    const on = (b) => { out += String(b); const m = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(String(b)); if (m) { clearTimeout(t); ok(m[0]); } };
    cf.stdout.on('data', on); cf.stderr.on('data', on);
  });
  if (url) await sleep(8000); // dá tempo do endereço propagar
  return { url, stop: () => { try { cf.kill(); } catch {} srv.close(); } };
}

// ---------- principal ----------

// 15/12: toda rodada termina chamando a rodada de espera do próximo post (revezamento sem PC)
let chamou = false;
async function chamarProxima() {
  if (chamou || !process.env.GITHUB_REPOSITORY || !process.env.GITHUB_TOKEN) return;
  const ag = readJson('agenda.json', { posts: [] });
  const jaFoi = (p) => { const r = readJson(path.join('resultados', `${p.id}.json`), null); return p.targets.filter((t) => t.status === 'pending').every((t) => r?.targets?.[t.platform]?.status === 'done'); };
  const prox = ag.posts.some((p) => p.scheduledAt > Date.now() + 10 * 60e3 && p.scheduledAt - Date.now() < 3 * 864e5 && p.targets.some((t) => t.status === 'pending') && !jaFoi(p));
  if (!prox) { log('nenhum post pendente nos próximos dias: revezamento parado'); return; }
  chamou = true;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/gatto.yml/dispatches`, {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: 'main', inputs: { esperar: '1' } }) });
      if (r.ok) { log('próxima rodada de espera chamada'); return; }
      log('não consegui chamar a próxima rodada', r.status, await r.text());
    } catch (e) { log('erro ao chamar a próxima rodada', e.message); }
    await sleep(30e3);
  }
}

async function main() {
  // 09/12: o cron do GitHub chegou a ficar 19 h sem rodar. O Gatto (PC ligado) dispara uma rodada "esperar"
  // até 5h45 antes; ela fica aqui até 8 min antes do post, atualiza a agenda e publica na hora — com o PC desligado.
  if (process.env.GATTO_ESPERAR) {
    const ag0 = readJson('agenda.json', { posts: [] });
    // 15/12: revezamento — post a mais de 5h45: espera até 5h30 aqui e chama a próxima rodada (PC desligado e cron do GitHub falho)
    const jaFoi = (p) => { const r = readJson(path.join('resultados', `${p.id}.json`), null); return p.targets.filter((t) => t.status === 'pending').every((t) => r?.targets?.[t.platform]?.status === 'done'); };
    const prox = ag0.posts.filter((p) => p.scheduledAt > Date.now() && p.scheduledAt - Date.now() < 3 * 864e5 && p.targets.some((t) => t.status === 'pending') && !jaFoi(p))
      .sort((a, b) => a.scheduledAt - b.scheduledAt)[0];
    if (prox && prox.scheduledAt - Date.now() >= 5.75 * 3600e3) {
      const w = Math.min(5.5 * 3600e3, prox.scheduledAt - Date.now() - 5.5 * 3600e3);
      log(`revezamento: post ${prox.id} em ${Math.round((prox.scheduledAt - Date.now()) / 60e3)} min; espero ${Math.round(w / 60e3)} min e chamo a próxima rodada`);
      await sleep(Math.max(0, w));
      await chamarProxima();
      return;
    }
    const nx = ag0.posts.filter((p) => p.scheduledAt > Date.now() && p.scheduledAt - Date.now() < 5.75 * 3600e3 && p.targets.some((t) => t.status === 'pending'))
      .sort((a, b) => a.scheduledAt - b.scheduledAt)[0];
    if (nx) {
      const w = nx.scheduledAt - 8 * 60e3 - Date.now();
      if (w > 0) { log(`rodada de espera: ${Math.round(w / 60e3)} min até o post ${nx.id}`); await sleep(w); }
      try { execFileSync('git', ['pull', '--rebase', '-q'], { stdio: 'inherit' }); } catch (e) { log('git pull falhou', e.message); }
    }
  }
  const agenda = readJson('agenda.json', { posts: [] });
  fs.mkdirSync('resultados', { recursive: true });
  // resultado anterior: rede que já saiu nunca é postada de novo; rede que falhou tenta de novo (até 4 vezes)
  const prevOf = (id) => readJson(path.join('resultados', `${id}.json`), null);
  const now = Date.now();
  const due = [];
  for (const p0 of agenda.posts) {
    if (!(p0.scheduledAt <= now + 12 * 60e3 && p0.scheduledAt > now - 2 * 864e5)) continue;
    const prev = prevOf(p0.id);
    const targets = p0.targets.filter((t) => t.status === 'pending').filter((t) => {
      const r = prev?.targets?.[t.platform];
      return !r || (r.status === 'error' && (r.attempts || 1) < 4);
    });
    if (targets.length) due.push({ ...p0, targets, prev });
  }
  due.sort((a, b) => a.scheduledAt - b.scheduledAt);
  log(`${agenda.posts.length} na agenda · ${due.length} para publicar agora`);
  if (!due.length) {
    // rodada manual (botão "Testar a nuvem"): confere chave, contas e túnel sem publicar nada
    if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
      const st = loadState();
      for (const [sid, accs] of Object.entries(st.accounts || {})) log(`sessão ${sid}: ${Object.keys(accs).join(', ') || 'nenhuma conta'}`);
      const t = await startTunnel(path.join(ROOT, 'midia-tmp'));
      log(t.url ? 'túnel https OK' : 'túnel https FALHOU');
      t.stop();
      fs.writeFileSync(path.join('resultados', '_teste.json'), JSON.stringify({ at: Date.now(), chave: true, tunel: !!t.url, contas: Object.fromEntries(Object.entries(st.accounts || {}).map(([s, a]) => [s, Object.keys(a)])) }, null, 2));
    }
    return;
  }

  const state = loadState();
  const c = { graphVersion: 'v23.0', ...state.config, publicBaseUrl: '' };
  const MEDIA = path.join(ROOT, 'midia-tmp');
  const rel = await (await gh('releases/tags/midia')).json();
  const assets = rel.assets || [];
  for (const p of due) {
    for (const [kind, file] of [['video', 'video.mp4'], ['cover', 'cover.jpg']]) {
      const a = assets.find((x) => x.name === p[kind]);
      if (a) await download(a, path.join(MEDIA, p.id, file));
    }
  }
  const needIg = due.some((p) => p.targets.some((t) => t.platform === 'instagram' && t.status === 'pending'));
  const tunnel = needIg ? await startTunnel(MEDIA) : null;
  if (tunnel?.url) { c.publicBaseUrl = tunnel.url; log('túnel', tunnel.url); }

  for (const p of due) {
    const wait = p.scheduledAt - Date.now();
    if (wait > 0) { log(`esperando ${Math.round(wait / 1000)}s até o horário do post ${p.id}`); await sleep(wait); }
    const accs = state.accounts?.[p.sessionId] || {};
    const post = {
      ...p, uploadsRoot: MEDIA,
      videoPath: path.join(MEDIA, p.id, 'video.mp4'),
      coverPath: fs.existsSync(path.join(MEDIA, p.id, 'cover.jpg')) ? path.join(MEDIA, p.id, 'cover.jpg') : '',
      publicVideoUrl: assets.find((x) => x.name === p.video)?.browser_download_url || '',
      publicCoverUrl: assets.find((x) => x.name === p.cover)?.browser_download_url || '',
    };
    const result = { id: p.id, finishedAt: 0, targets: { ...(p.prev?.targets || {}) } };
    await Promise.all(p.targets.filter((t) => t.status === 'pending').map(async (t) => {
      const acc = accs[t.platform];
      try {
        if (!acc) throw new Error('conta não conectada');
        if (!fs.existsSync(post.videoPath)) throw new Error('vídeo não encontrado na nuvem');
        log(`${p.id} → ${t.platform}…`);
        // 16/12: falhou? tenta de novo na mesma rodada (até 5x, alternando o jeito de enviar) — a trava anti-duplicado da rede protege
        let r, lastErr;
        for (let k = 1; k <= 5; k++) {
          try {
            const ck = k % 3 === 0 ? { ...c, publicBaseUrl: '' } : c;
            r = await PLATFORMS[t.platform].publish(ck, acc, k % 3 === 0 ? { ...post, noPublicLink: true } : post, (m) => log(`  [${t.platform}] ${m}`));
            break;
          } catch (e) {
            lastErr = e; log(`  ⚠️ ${t.platform} tentativa ${k}/5: ${e.message}`);
            if (k < 5) await sleep(k * 90e3);
          }
        }
        if (!r) throw lastErr;
        result.targets[t.platform] = { status: 'done', url: r.url, remoteId: r.remoteId, warnings: r.warnings || [] };
        log(`  ✅ ${t.platform}: ${r.url}`);
        if (PLATFORMS[t.platform].verify) {
          try { result.targets[t.platform].check = await PLATFORMS[t.platform].verify(c, acc, post, r); }
          catch (e) { result.targets[t.platform].check = { ok: false, at: Date.now(), checks: [{ what: 'Conferência na rede', ok: false, note: e.message }] }; }
          log(`  🔎 ${t.platform}: ${result.targets[t.platform].check.ok ? 'conferido' : 'algo não bateu'} ${JSON.stringify(result.targets[t.platform].check.checks.map((x) => [x.what, x.ok]))}`);
        }
      } catch (e) {
        result.targets[t.platform] = { status: 'error', error: e.message, attempts: (p.prev?.targets?.[t.platform]?.attempts || 0) + 1 };
        log(`  ⚠️ ${t.platform}: ${e.message}`);
      }
    }));
    result.finishedAt = Date.now();
    fs.writeFileSync(path.join('resultados', `${p.id}.json`), JSON.stringify(result, null, 2));
    // libera espaço: apaga a mídia desse post da nuvem — só quando não há mais nova tentativa a fazer
    const retry = Object.values(result.targets).some((x) => x.status === 'error' && (x.attempts || 1) < 4);
    if (!retry) for (const kind of ['video', 'cover']) {
      const a = assets.find((x) => x.name === p[kind]);
      if (a) await gh(`releases/assets/${a.id}`, { method: 'DELETE' }).catch(() => {});
    }
  }
  tunnel?.stop();
  // guarda os tokens renovados aqui (o PC junta depois)
  const out = { accounts: {} };
  for (const [sid, accs] of Object.entries(state.accounts || {})) {
    out.accounts[sid] = {};
    for (const [pl, a] of Object.entries(accs)) out.accounts[sid][pl] = { ...a, refreshedAt: a.refreshedAt || 0 };
  }
  fs.writeFileSync('contas-nuvem.enc', encrypt(out));
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => chamarProxima().catch((e) => console.error(e)));
