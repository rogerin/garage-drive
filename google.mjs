/**
 * Garage Drive — Cliente Google (zero dependências, usa fetch nativo do Node 18+)
 * - OAuth 2.0 / OpenID Connect com PKCE (login pelo Gmail e conexão com o Google Drive)
 * - Google Drive API v3: navegação de pastas e download/exportação de arquivos
 * - Cifra AES-256-GCM para guardar refresh tokens em disco
 * - YouTube Data API v3 (upload resumable), Gemini API (resumo de arquivos) e Firebase Cloud Messaging (push)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const VALID_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export const SCOPE_LOGIN = ['openid', 'email', 'profile'];
export const SCOPE_DRIVE_READ = 'https://www.googleapis.com/auth/drive.readonly';
export const SCOPE_YOUTUBE_UPLOAD = 'https://www.googleapis.com/auth/youtube.upload';
const SCOPE_FCM = 'https://www.googleapis.com/auth/firebase.messaging';

const FOLDER_MIME = 'application/vnd.google-apps.folder';

// Arquivos nativos do Google (Docs, Planilhas...) não têm bytes: são exportados para formatos Office/PDF
const WORKSPACE_EXPORTS = {
  'application/vnd.google-apps.document': {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: '.docx',
  },
  'application/vnd.google-apps.spreadsheet': {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ext: '.pptx',
  },
  'application/vnd.google-apps.drawing': { mime: 'image/png', ext: '.png' },
  'application/vnd.google-apps.script': { mime: 'application/vnd.google-apps.script+json', ext: '.json' },
};

export class GoogleApiError extends Error {
  constructor(message, status = 500, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// OAuth 2.0 + PKCE
// ---------------------------------------------------------------------------
export function createPkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthUrl({ clientId, redirectUri, scopes, state, codeChallenge, loginHint = '', offline = false }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    include_granted_scopes: 'true',
  });
  if (offline) {
    // prompt=consent garante que o Google devolva o refresh_token mesmo em reconexões
    params.set('access_type', 'offline');
    params.set('prompt', 'consent');
  } else {
    params.set('prompt', 'select_account');
  }
  if (loginHint) params.set('login_hint', loginHint);
  return `${AUTH_URL}?${params.toString()}`;
}

async function postForm(url, fields) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new GoogleApiError(data.error_description || data.error || `Google respondeu HTTP ${res.status}`, res.status, data.error || '');
  }
  return data;
}

export function exchangeCode({ clientId, clientSecret, redirectUri, code, codeVerifier }) {
  return postForm(TOKEN_URL, {
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
  });
}

export function refreshAccessToken({ clientId, clientSecret, refreshToken }) {
  return postForm(TOKEN_URL, {
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
}

export async function revokeToken(token) {
  await fetch(`${REVOKE_URL}?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {});
}

// O id_token chega direto do endpoint de token do Google via TLS (fluxo code), então
// basta validar emissor, audiência e validade (OpenID Connect Core §3.1.3.7).
export function readIdTokenClaims(idToken, clientId) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new GoogleApiError('id_token inválido.', 400);
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new GoogleApiError('id_token ilegível.', 400);
  }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!VALID_ISSUERS.has(claims.iss)) throw new GoogleApiError('Emissor do id_token inválido.', 400);
  if (!aud.includes(clientId)) throw new GoogleApiError('id_token emitido para outro aplicativo.', 400);
  if (!claims.exp || claims.exp * 1000 < Date.now() - 60_000) throw new GoogleApiError('id_token expirado.', 400);
  if (!claims.sub) throw new GoogleApiError('id_token sem identificador da conta.', 400);
  return {
    sub: String(claims.sub),
    email: String(claims.email || '').toLowerCase(),
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    name: String(claims.name || ''),
    picture: String(claims.picture || ''),
  };
}

// ---------------------------------------------------------------------------
// Cifra dos refresh tokens em repouso
// ---------------------------------------------------------------------------
export function deriveTokenKey(secretMaterial) {
  return crypto.createHash('sha256').update(`gd-google-token:${secretMaterial}`).digest();
}

export function encryptSecret(plain, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}

export function decryptSecret(sealed, key) {
  const [version, ivB64, tagB64, dataB64] = String(sealed || '').split('.');
  if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) throw new GoogleApiError('Token guardado em formato desconhecido.', 500);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Google Drive API v3
// ---------------------------------------------------------------------------
async function driveFetch(accessToken, pathAndQuery, { raw = false } = {}) {
  const res = await fetch(`${DRIVE_API}${pathAndQuery}`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const reason = data.error?.errors?.[0]?.reason || '';
    throw new GoogleApiError(data.error?.message || `Google Drive respondeu HTTP ${res.status}`, res.status, reason);
  }
  return raw ? res : res.json();
}

function escapeQueryValue(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// Lista filhos de uma pasta (com paginação). foldersOnly restringe a subpastas.
// parent: 'root' (Meu Drive), 'shared' (Compartilhados comigo) ou ID de pasta/drive compartilhado.
export async function listDriveChildren(accessToken, parent, { foldersOnly = false } = {}) {
  const filters = ['trashed = false'];
  if (parent === 'shared') filters.push('sharedWithMe = true');
  else filters.push(`'${escapeQueryValue(parent)}' in parents`);
  if (foldersOnly) filters.push(`mimeType = '${FOLDER_MIME}'`);

  const items = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q: filters.join(' and '),
      fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, md5Checksum)',
      pageSize: '1000',
      orderBy: 'folder,name_natural',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await driveFetch(accessToken, `/files?${params.toString()}`);
    items.push(...(data.files || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

export async function listSharedDrives(accessToken) {
  const data = await driveFetch(accessToken, '/drives?pageSize=100&fields=drives(id,name)');
  return data.drives || [];
}

export async function getDriveFile(accessToken, fileId) {
  return driveFetch(accessToken, `/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,modifiedTime&supportsAllDrives=true`);
}

export function isDriveFolder(file) {
  return file.mimeType === FOLDER_MIME;
}

// Como o arquivo é baixado: bytes originais, exportação (Docs/Planilhas/...) ou ignorado (Forms, atalhos...)
export function describeDriveDownload(file) {
  if (!String(file.mimeType || '').startsWith('application/vnd.google-apps.')) {
    return { kind: 'binary', ext: '', contentType: file.mimeType || 'application/octet-stream' };
  }
  const exp = WORKSPACE_EXPORTS[file.mimeType];
  if (exp) return { kind: 'export', ext: exp.ext, contentType: exp.mime };
  return { kind: 'skip' };
}

// Retorna o Response do fetch (body é um ReadableStream web)
export function openDriveDownload(accessToken, file) {
  const how = describeDriveDownload(file);
  const id = encodeURIComponent(file.id);
  if (how.kind === 'export') {
    return driveFetch(accessToken, `/files/${id}/export?mimeType=${encodeURIComponent(how.contentType)}`, { raw: true });
  }
  return driveFetch(accessToken, `/files/${id}?alt=media&supportsAllDrives=true&acknowledgeAbuse=false`, { raw: true });
}

// ---------------------------------------------------------------------------
// YouTube Data API v3: upload resumable (metadados primeiro, depois o vídeo em stream)
// ---------------------------------------------------------------------------
export async function startYouTubeUpload(accessToken, { title, description, tags, privacyStatus, contentType, size }) {
  const res = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(size),
      'X-Upload-Content-Type': contentType,
    },
    body: JSON.stringify({
      snippet: { title, description, tags, categoryId: '22' },
      status: { privacyStatus, selfDeclaredMadeForKids: false },
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const reason = data.error?.errors?.[0]?.reason || '';
    throw new GoogleApiError(data.error?.message || `YouTube respondeu HTTP ${res.status}`, res.status, reason);
  }
  const location = res.headers.get('location');
  if (!location) throw new GoogleApiError('O YouTube não devolveu o endereço de upload.', 502);
  return location;
}

// Envia o vídeo (stream Node) com Content-Length exato; onProgress recebe os bytes enviados
export function putYouTubeVideo(uploadUrl, nodeStream, { size, contentType, onProgress }) {
  return new Promise((resolve, reject) => {
    const target = new URL(uploadUrl);
    const req = https.request(
      { hostname: target.hostname, path: `${target.pathname}${target.search}`, method: 'PUT', headers: { 'Content-Length': String(size), 'Content-Type': contentType }, timeout: 600_000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let data = {};
          try {
            data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            // resposta sem JSON
          }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
          else reject(new GoogleApiError(data.error?.message || `YouTube respondeu HTTP ${res.statusCode}`, res.statusCode));
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Tempo limite excedido enviando o vídeo ao YouTube.')));
    let sent = 0;
    nodeStream.on('data', (chunk) => {
      sent += chunk.length;
      onProgress?.(sent);
    });
    nodeStream.on('error', (err) => req.destroy(err));
    nodeStream.pipe(req);
  });
}

// ---------------------------------------------------------------------------
// Gemini API: gera JSON estruturado a partir de um arquivo (inline) + instrução
// ---------------------------------------------------------------------------
export async function geminiGenerateJson({ apiKey, model, mimeType, data, prompt, schema }) {
  const parts = [];
  if (data) parts.push({ inline_data: { mime_type: mimeType, data: Buffer.from(data).toString('base64') } });
  parts.push({ text: prompt });
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.3 },
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new GoogleApiError(body.error?.message || `Gemini respondeu HTTP ${res.status}`, res.status === 429 ? 429 : 502, body.error?.status || '');
  const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  try {
    return JSON.parse(text);
  } catch {
    throw new GoogleApiError('O Gemini não devolveu uma resposta válida para este arquivo.', 502);
  }
}

// ---------------------------------------------------------------------------
// Firebase Cloud Messaging (HTTP v1) com conta de serviço (JWT RS256, sem SDK)
// ---------------------------------------------------------------------------
export function loadServiceAccount(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const sa = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!sa.client_email || !sa.private_key || !sa.project_id) throw new Error('Conta de serviço do Firebase incompleta.');
  return sa;
}

const serviceTokenCache = new Map();
const serviceTokenInflight = new Map();
function getServiceAccountToken(sa, scope) {
  const cached = serviceTokenCache.get(scope);
  if (cached && cached.exp - 60_000 > Date.now()) return Promise.resolve(cached.token);
  // Envios simultâneos compartilham a mesma troca de JWT
  if (!serviceTokenInflight.has(scope)) {
    serviceTokenInflight.set(scope, fetchServiceAccountToken(sa, scope).finally(() => serviceTokenInflight.delete(scope)));
  }
  return serviceTokenInflight.get(scope);
}

async function fetchServiceAccountToken(sa, scope) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
    JSON.stringify({ iss: sa.client_email, scope, aud: TOKEN_URL, iat: now, exp: now + 3600 })
  ).toString('base64url')}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url');
  const data = await postForm(TOKEN_URL, { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` });
  serviceTokenCache.set(scope, { token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 });
  return data.access_token;
}

// Retorna { ok } ou { ok: false, unregistered } (token do navegador inválido -> pode ser apagado)
export async function sendFcmNotification(sa, { token, title, body, link }) {
  const accessToken = await getServiceAccountToken(sa, SCOPE_FCM);
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token,
        webpush: {
          notification: { title, body, icon: '/assets/logo-dark' },
          ...(link && link.startsWith('https://') ? { fcm_options: { link } } : {}),
        },
      },
    }),
  });
  if (res.ok) return { ok: true };
  const data = await res.json().catch(() => ({}));
  const code = data.error?.details?.find((d) => d.errorCode)?.errorCode || data.error?.status || '';
  return { ok: false, unregistered: res.status === 404 || code === 'UNREGISTERED', error: data.error?.message || '' };
}
