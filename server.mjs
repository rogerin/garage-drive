#!/usr/bin/env node
/**
 * Garage Drive — Self-hosted Google Drive UI & Zero-Dependency S3 Bridge for Garage
 *
 * Recursos principais:
 * - Zero dependências npm externas (apenas módulos nativos do Node.js)
 * - AWS Signature V4 nativo (path-style), HTTP Range video streaming e capas FFmpeg
 * - Upload multipart em blocos de 20 MB (compatível com Cloudflare Free 100 MB/req)
 * - Streaming ZIP on-the-fly (pastas, seleções em lote e coleções compartilhadas, zero disco)
 * - Links curtos de entrega e recebimento (/s/:code) com validade configurável
 * - Inspetor de backups (.zip via HTTP Range e .tar.zst/.tar.gz/.tar via stream) com extração avulsa
 */

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  GoogleApiError,
  SCOPE_DRIVE_READ,
  SCOPE_LOGIN,
  SCOPE_YOUTUBE_UPLOAD,
  buildAuthUrl,
  createPkcePair,
  decryptSecret,
  deriveTokenKey,
  describeDriveDownload,
  encryptSecret,
  exchangeCode,
  geminiGenerateJson,
  getDriveFile,
  isDriveFolder,
  listDriveChildren,
  listSharedDrives,
  loadServiceAccount,
  openDriveDownload,
  putYouTubeVideo,
  readIdTokenClaims,
  refreshAccessToken,
  revokeToken,
  sendFcmNotification,
  startYouTubeUpload,
} from './google.mjs';
import { isValidEmail, sendMail } from './mailer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// 1. Configuração segura (lê env vars e .env local/sistema sem segredos no código)
// ---------------------------------------------------------------------------
function loadEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const out = {};
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cleaned = trimmed.replace(/^export\s+/, '');
    const eq = cleaned.indexOf('=');
    if (eq === -1) continue;
    const k = cleaned.slice(0, eq).trim();
    let v = cleaned.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

const envSources = [
  '/etc/garage-drive/garage-drive.env',
  path.join(os.homedir(), '.config', 'garage-drive', 'garage-drive.env'),
  path.join(__dirname, '.env'),
];

const fileEnv = {};
for (const src of envSources) {
  try {
    Object.assign(fileEnv, loadEnvFile(src));
  } catch {
    // ignora se sem permissão de leitura em /etc
  }
}

function getEnv(name, fallback = '') {
  if (process.env[name] !== undefined && process.env[name] !== '') return process.env[name];
  if (fileEnv[name] !== undefined && fileEnv[name] !== '') return fileEnv[name];
  return fallback;
}

function parseJsonEnv(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

const internalEndpoint = getEnv('GARAGE_ENDPOINT', 'http://127.0.0.1:3900').replace(/\/+$/, '');
const publicEndpoint = getEnv('GARAGE_PUBLIC_ENDPOINT', internalEndpoint).replace(/\/+$/, '');
const thumbCacheDir = getEnv('DRIVE_THUMB_CACHE_DIR', path.join(os.tmpdir(), 'garage-drive-thumbs'));

function resolveWritableDataDir() {
  const candidates = [
    getEnv('DRIVE_DATA_DIR', ''),
    '/var/lib/garage-drive',
    path.join(os.homedir(), '.config', 'garage-drive'),
    thumbCacheDir,
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.write-test-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return dir;
    } catch {
      // tenta próximo diretório gravável
    }
  }
  return thumbCacheDir;
}

fs.mkdirSync(thumbCacheDir, { recursive: true });
const dataDir = resolveWritableDataDir();

const config = {
  host: getEnv('DRIVE_HOST', '127.0.0.1'),
  port: Number(getEnv('DRIVE_PORT', getEnv('PORT', '4390'))),
  publicDriveUrl: getEnv('DRIVE_PUBLIC_URL', '').replace(/\/+$/, ''),
  endpoint: internalEndpoint,
  publicEndpoint,
  webUi: getEnv('GARAGE_WEBUI', '').replace(/\/+$/, ''),
  region: getEnv('GARAGE_REGION', getEnv('AWS_DEFAULT_REGION', 'garage')),
  accessKeyId: getEnv('GARAGE_ACCESS_KEY_ID', getEnv('AWS_ACCESS_KEY_ID', '')),
  secretAccessKey: getEnv('GARAGE_SECRET_ACCESS_KEY', getEnv('AWS_SECRET_ACCESS_KEY', '')),
  capacityBytes: Number(getEnv('GARAGE_CAPACITY_BYTES', '536870912000')),
  publicBucketUrls: parseJsonEnv(getEnv('PUBLIC_BUCKET_URLS', '{}'), {}),
  appName: getEnv('DRIVE_APP_NAME', 'Garage Drive'),
  brandSubtitle: getEnv('DRIVE_BRAND_SUBTITLE', 'S3 • GARAGE'),
  logoDarkPath: getEnv('DRIVE_LOGO_DARK_PATH', ''),
  projectsConfigPath: getEnv('PROJECTS_CONFIG_PATH', path.join(__dirname, 'projects.json')),
  thumbCacheDir,
  dataDir,
  sharesFilePath: path.join(dataDir, 'shares.json'),
  reviewsFilePath: path.join(dataDir, 'reviews.json'),
  usersFilePath: path.join(dataDir, 'users.json'),
  sessionsFilePath: path.join(dataDir, 'sessions.json'),
  grantsFilePath: path.join(dataDir, 'grants.json'),
  // Admin inicial (criado só no 1º boot; DRIVE_AUTH_* mantido como fallback de migração do Basic Auth)
  adminUser: getEnv('DRIVE_ADMIN_USER', getEnv('DRIVE_AUTH_USER', '')),
  adminPass: getEnv('DRIVE_ADMIN_PASS', getEnv('DRIVE_AUTH_PASS', '')),
  adminName: getEnv('DRIVE_ADMIN_NAME', ''),
  adminEmail: getEnv('DRIVE_ADMIN_EMAIL', ''),
  usersBucket: getEnv('DRIVE_USERS_BUCKET', 'drive-users'),
  signupMode: getEnv('DRIVE_SIGNUP_MODE', 'approval'), // approval | open | closed
  sessionDays: Number(getEnv('DRIVE_SESSION_DAYS', '30')),
  // Google: login pelo Gmail + sincronização com o Google Drive (cliente OAuth do tipo "Aplicativo da Web")
  googleClientId: getEnv('GOOGLE_CLIENT_ID', ''),
  googleClientSecret: getEnv('GOOGLE_CLIENT_SECRET', ''),
  googleRedirectUri: getEnv('GOOGLE_REDIRECT_URI', ''),
  googleTokenKey: getEnv('GOOGLE_TOKEN_KEY', ''),
  googleSyncMinutes: Number(getEnv('GOOGLE_SYNC_MINUTES', '60')),
  googleFilePath: path.join(dataDir, 'google.json'),
  googleSyncsFilePath: path.join(dataDir, 'google-syncs.json'),
  googleSyncsDir: path.join(dataDir, 'google-syncs'),
  // Google Picker (chave de API do navegador, restrita ao domínio do Drive)
  googlePickerApiKey: getEnv('GOOGLE_PICKER_API_KEY', ''),
  googleAppId: getEnv('GOOGLE_APP_ID', ''),
  // YouTube: privacidade padrão dos envios (private | unlisted | public)
  youtubeDefaultPrivacy: getEnv('YOUTUBE_DEFAULT_PRIVACY', 'private'),
  youtubeFilePath: path.join(dataDir, 'youtube.json'),
  // Gemini API (resumo e etiquetas de arquivos)
  geminiApiKey: getEnv('GEMINI_API_KEY', ''),
  geminiModel: getEnv('GEMINI_MODEL', 'gemini-2.5-flash'),
  geminiMaxBytes: Number(getEnv('GEMINI_MAX_BYTES', String(18 * 1024 * 1024))),
  aiFilePath: path.join(dataDir, 'ai.json'),
  // Firebase Cloud Messaging (notificações push no navegador)
  firebaseWebConfig: parseJsonEnv(getEnv('FIREBASE_WEB_CONFIG', ''), null),
  firebaseVapidKey: getEnv('FIREBASE_VAPID_KEY', ''),
  firebaseServiceAccountPath: getEnv('FIREBASE_SERVICE_ACCOUNT', ''),
  pushFilePath: path.join(dataDir, 'push.json'),
  // E-mail (SMTP). Pode ser trocado depois pelo painel do admin (fica cifrado em settings.json)
  smtpHost: getEnv('SMTP_HOST', ''),
  smtpPort: Number(getEnv('SMTP_PORT', '465')),
  smtpUser: getEnv('SMTP_USER', ''),
  smtpPass: getEnv('SMTP_PASS', ''),
  smtpFrom: getEnv('SMTP_FROM', ''),
  smtpFromName: getEnv('SMTP_FROM_NAME', ''),
  settingsFilePath: path.join(dataDir, 'settings.json'),
  agentTokensFilePath: path.join(dataDir, 'api-tokens.json'),
};

const MULTIPART_PART_SIZE = 20 * 1024 * 1024; // 20 MB (seguro atrás do Cloudflare Free 100 MB)
const OVERVIEW_CACHE_TTL_MS = 20_000;
let overviewCache = { ts: 0, data: null };

let customProjectRules = [];
try {
  if (config.projectsConfigPath && fs.existsSync(config.projectsConfigPath)) {
    const parsed = JSON.parse(fs.readFileSync(config.projectsConfigPath, 'utf8'));
    if (Array.isArray(parsed.rules)) customProjectRules = parsed.rules;
  }
} catch (err) {
  console.warn('[Garage Drive] Falha ao ler PROJECTS_CONFIG_PATH:', err.message);
}

const FFMPEG_BIN =
  ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => fs.existsSync(p)) || 'ffmpeg';
const TAR_BIN = ['/usr/bin/tar', '/bin/tar', '/opt/homebrew/bin/gtar'].find((p) => fs.existsSync(p)) || 'tar';
const MAX_CONCURRENT_THUMBS = 4;
let activeThumbJobs = 0;
const thumbWaitQueue = [];
const inFlightThumbs = new Map();

function runWithThumbSlot(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeThumbJobs += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          activeThumbJobs -= 1;
          const next = thumbWaitQueue.shift();
          if (next) next();
        });
    };
    if (activeThumbJobs < MAX_CONCURRENT_THUMBS) {
      start();
    } else {
      thumbWaitQueue.push(start);
    }
  });
}

function runFfmpeg(args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(FFMPEG_BIN, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err) => {
      resolve(!err);
    });
  });
}

// ---------------------------------------------------------------------------
// 2. Contas, Sessões e Permissões (login próprio, sem Basic Auth)
// ---------------------------------------------------------------------------
const SESSION_COOKIE = 'gd_session';
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const LOGIN_MAX_FAILS = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function readJsonStore(filePath, field) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed[field])) return parsed[field];
    }
  } catch (err) {
    console.warn(`[Garage Drive] Erro ao ler ${path.basename(filePath)}:`, err.message);
  }
  return [];
}

function writeJsonStore(filePath, field, list) {
  try {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ [field]: list }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    console.error(`[Garage Drive] Falha ao persistir ${path.basename(filePath)}:`, err.message);
  }
}

let usersMemory = readJsonStore(config.usersFilePath, 'users');
let sessionsMemory = readJsonStore(config.sessionsFilePath, 'sessions').filter((s) => Date.parse(s.expiresAt) > Date.now());
let grantsMemory = readJsonStore(config.grantsFilePath, 'grants');
const saveUsersStore = () => writeJsonStore(config.usersFilePath, 'users', usersMemory);
const saveSessionsStore = () => writeJsonStore(config.sessionsFilePath, 'sessions', sessionsMemory);
const saveGrantsStore = () => writeJsonStore(config.grantsFilePath, 'grants', grantsMemory);
const loginFailures = new Map(); // ip|username -> { count, firstAt }

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [algo, saltHex, hashHex] = String(stored || '').split('$');
  if (algo !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

function validatePasswordStrength(password) {
  const p = String(password || '');
  if (p.length < 8) return 'A senha precisa ter pelo menos 8 caracteres.';
  if (p.length > 200) return 'A senha é longa demais.';
  return null;
}

function findUser(username) {
  const u = String(username || '').trim().toLowerCase();
  return usersMemory.find((x) => x.username === u) || null;
}

// Login aceita usuário ou e-mail
function findUserByLogin(login) {
  const v = String(login || '').trim().toLowerCase();
  if (!v.includes('@')) return findUser(v);
  return usersMemory.find((x) => String(x.email || '').toLowerCase() === v) || null;
}

function isEmailTaken(email, exceptUsername = '') {
  const e = String(email || '').trim().toLowerCase();
  return Boolean(e) && usersMemory.some((x) => x.username !== exceptUsername && String(x.email || '').toLowerCase() === e);
}

function publicUserView(user) {
  if (!user) return null;
  return {
    username: user.username,
    name: user.name || user.username,
    email: user.email || '',
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt || null,
    home: getUserHome(user),
    hasPassword: Boolean(user.passwordHash),
    emailNotifications: user.emailNotifications !== false,
    googleLinked: Boolean(user.googleSub),
  };
}

function getUserHome(user) {
  return { bucket: config.usersBucket, prefix: `${user.username}/` };
}

async function ensureUserHome(user) {
  await s3Request({
    method: 'PUT',
    bucket: config.usersBucket,
    key: `${user.username}/.keep`,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    body: '',
  }).catch(() => {});
  overviewCache.ts = 0;
}

async function bootstrapAccounts() {
  if (!config.accessKeyId || !config.secretAccessKey) return;
  // Garante o bucket dos espaços pessoais (ignora erro se já existir)
  await s3Request({ method: 'PUT', bucket: config.usersBucket }).catch(() => {});

  if (!usersMemory.some((u) => u.role === 'admin')) {
    const username = String(config.adminUser || '').trim().toLowerCase();
    if (!USERNAME_RE.test(username) || !config.adminPass) {
      console.warn('[Garage Drive] Nenhum administrador cadastrado. Defina DRIVE_ADMIN_USER e DRIVE_ADMIN_PASS e reinicie.');
      return;
    }
    const admin = {
      username,
      name: config.adminName || username,
      email: String(config.adminEmail || '').trim().toLowerCase(),
      role: 'admin',
      status: 'active',
      passwordHash: hashPassword(config.adminPass),
      createdAt: new Date().toISOString(),
    };
    usersMemory = usersMemory.filter((u) => u.username !== username);
    usersMemory.push(admin);
    saveUsersStore();
    console.log(`[Garage Drive] Administrador "${username}" criado. Já pode remover DRIVE_ADMIN_PASS do arquivo .env.`);
  }

  // O e-mail do admin inicial veio do .env do servidor: é confiável para vincular o login pelo Google
  const adminEmail = String(config.adminEmail || '').trim().toLowerCase();
  const bootstrapAdmin = adminEmail && usersMemory.find((u) => u.role === 'admin' && String(u.email || '').toLowerCase() === adminEmail);
  if (bootstrapAdmin && !bootstrapAdmin.emailVerified) {
    bootstrapAdmin.emailVerified = true;
    saveUsersStore();
  }

  for (const u of usersMemory.filter((x) => x.status === 'active')) {
    await ensureUserHome(u);
  }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https' || config.publicDriveUrl.startsWith('https://');
}

function sessionTokenHash(token) {
  return sha256Hex(`gd-session:${token}`);
}

function createSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  const maxAgeSec = Math.max(1, config.sessionDays) * 86400;
  sessionsMemory.push({
    id: sessionTokenHash(token),
    username: user.username,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + maxAgeSec * 1000).toISOString(),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 160),
  });
  saveSessionsStore();
  const secure = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}

function destroySession(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) {
    const id = sessionTokenHash(token);
    sessionsMemory = sessionsMemory.filter((s) => s.id !== id);
    saveSessionsStore();
  }
  const secure = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

function getSessionUser(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const id = sessionTokenHash(token);
  const session = sessionsMemory.find((s) => s.id === id);
  if (!session) return null;
  if (Date.parse(session.expiresAt) <= Date.now()) {
    sessionsMemory = sessionsMemory.filter((s) => s.id !== id);
    saveSessionsStore();
    return null;
  }
  const user = findUser(session.username);
  if (!user || user.status !== 'active') return null;
  return user;
}

function clientIp(req) {
  // Atrás do Cloudflare Tunnel o IP real do visitante vem em CF-Connecting-IP
  return String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0]
    .trim();
}

function isLoginThrottled(req, username) {
  const k = `${clientIp(req)}|${username}`;
  const entry = loginFailures.get(k);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.delete(k);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILS;
}

function registerLoginFailure(req, username) {
  const k = `${clientIp(req)}|${username}`;
  const entry = loginFailures.get(k);
  if (!entry || Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.set(k, { count: 1, firstAt: Date.now() });
  } else {
    entry.count += 1;
  }
}

// Bloqueia requisições de escrita vindas de outra origem (CSRF), além do SameSite=Lax do cookie
function isSameOriginWrite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host;
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return originHost === reqHost;
  } catch {
    return false;
  }
}

function isSafeKey(key) {
  return !String(key || '')
    .split('/')
    .some((seg) => seg === '..' || seg === '.');
}

// Raízes acessíveis: admin vê tudo; usuário vê o próprio espaço + pastas compartilhadas com ele
function getAccessRoots(user) {
  // Chave de API: só a pasta para a qual foi criada, mesmo que a dona seja admin
  if (user?.apiRoot) return [{ ...user.apiRoot, permission: 'write', source: 'api' }];
  if (!user || user.role === 'admin') return null;
  const roots = [{ ...getUserHome(user), permission: 'write', source: 'home' }];
  for (const g of grantsMemory) {
    if (g.grantee === user.username) {
      roots.push({ bucket: g.bucket, prefix: g.prefix, permission: g.permission, source: 'grant', grantId: g.id, kind: grantKind(g) });
    }
  }
  return roots;
}

// Compartilhamento interno: 'file' (só aquele arquivo), 'folder' (pasta e subpastas) ou 'bucket' (bucket inteiro)
function grantKind(g) {
  return g.kind || (g.prefix ? 'folder' : 'bucket');
}

function canAccess(user, bucket, key, need = 'read') {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (!bucket || !isSafeKey(key)) return false;
  const k = String(key || '');
  return getAccessRoots(user).some(
    (r) => r.bucket === bucket && (r.kind === 'file' ? k === r.prefix : k.startsWith(r.prefix)) && (need === 'read' || r.permission === 'write')
  );
}

// Para listagens de pasta: o prefixo inteiro precisa estar dentro de uma raiz acessível
function canAccessPrefix(user, bucket, prefix, need = 'read') {
  const p = String(prefix || '');
  if (user?.role === 'admin') return true;
  if (!p) {
    // raiz do bucket: só quem recebeu o bucket inteiro
    return (getAccessRoots(user) || []).some((r) => r.bucket === bucket && r.prefix === '' && r.kind !== 'file' && (need === 'read' || r.permission === 'write'));
  }
  return canAccess(user, bucket, p.endsWith('/') ? p : `${p}/`, need);
}

function requireAdmin(user, res) {
  if (user?.role === 'admin') return true;
  sendJson(res, 403, { error: 'Apenas administradores podem fazer isso.' });
  return false;
}

function denyAccess(res) {
  sendJson(res, 403, { error: 'Você não tem permissão para acessar este local.' });
}

// Filtra o overview global para o que o usuário pode ver e recalcula totais
function filterOverviewForUser(overview, user) {
  const roots = getAccessRoots(user);
  const homeInfo = getUserHome(user);
  const sharedWithMe = grantsMemory
    .filter((g) => g.grantee === user.username)
    .map((g) => ({ ...g, ownerName: findUser(g.owner)?.name || g.owner }));
  const sharedByMe = grantsMemory
    .filter((g) => g.owner === user.username)
    .map((g) => ({ ...g, granteeName: findUser(g.grantee)?.name || g.grantee }));
  const workspace = { home: homeInfo, sharedWithMe, sharedByMe };

  if (!roots) {
    return { ...overview, me: publicUserView(user), workspace };
  }

  const objects = overview.objects.filter((o) => canAccess(user, o.bucket, o.key, 'read'));
  const folderMarkers = (overview.folderMarkers || []).filter((m) => canAccess(user, m.bucket, m.prefix, 'read'));
  const bucketNames = new Set(roots.map((r) => r.bucket));
  const categories = { video: 0, image: 0, audio: 0, document: 0, backup: 0, code: 0, other: 0 };
  let bytes = 0;
  for (const o of objects) {
    bytes += o.size;
    categories[o.category] = (categories[o.category] || 0) + 1;
  }

  const buckets = overview.buckets
    .filter((b) => bucketNames.has(b.name))
    .map((b) => {
      const mine = objects.filter((o) => o.bucket === b.name);
      return {
        ...b,
        objectCount: mine.length,
        totalBytes: mine.reduce((a, o) => a + o.size, 0),
        latestModified: mine.reduce((acc, o) => (o.lastModified && (!acc || o.lastModified > acc) ? o.lastModified : acc), null),
      };
    });

  const projectMap = new Map();
  for (const o of objects) {
    const base = overview.projects.find((p) => p.id === o.projectId);
    if (!base) continue;
    if (!projectMap.has(base.id)) {
      projectMap.set(base.id, { ...base, buckets: new Set(), objectCount: 0, totalBytes: 0, latestModified: null, categories: {} });
    }
    const e = projectMap.get(base.id);
    e.buckets.add(o.bucket);
    e.objectCount += 1;
    e.totalBytes += o.size;
    e.categories[o.category] = (e.categories[o.category] || 0) + 1;
    if (o.lastModified && (!e.latestModified || o.lastModified > e.latestModified)) e.latestModified = o.lastModified;
  }
  const projects = Array.from(projectMap.values()).map((p) => ({ ...p, buckets: Array.from(p.buckets) }));

  return {
    ...overview,
    server: { ...overview.server, webUi: '', capacityBytes: overview.server.capacityBytes },
    totals: { buckets: buckets.length, projects: projects.length, objects: objects.length, bytes, categories },
    sharesCount: sharesMemory.filter((s) => s.owner === user.username && !isShareExpired(s)).length,
    buckets,
    projects,
    objects,
    folderMarkers,
    me: publicUserView(user),
    workspace,
  };
}

// ---------------------------------------------------------------------------
// 2b. Google: login pelo Gmail e sincronização Google Drive -> Garage
// ---------------------------------------------------------------------------
const GOOGLE_STATE_COOKIE = 'gd_oauth';
const GOOGLE_STATE_TTL_MS = 10 * 60 * 1000;
const GOOGLE_SYNC_CONCURRENCY = 3;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{5,128}$/;
const googleEnabled = Boolean(config.googleClientId && config.googleClientSecret);
const googleTokenKey = googleEnabled ? deriveTokenKey(config.googleTokenKey || config.googleClientSecret) : null;

let googleConnections = readJsonStore(config.googleFilePath, 'connections');
let googleSyncs = readJsonStore(config.googleSyncsFilePath, 'syncs');
const saveGoogleConnections = () => writeJsonStore(config.googleFilePath, 'connections', googleConnections);
const saveGoogleSyncs = () => writeJsonStore(config.googleSyncsFilePath, 'syncs', googleSyncs);
const googleOAuthStates = new Map(); // state -> { mode, username, next, verifier, exp }
const googleAccessTokens = new Map(); // username -> { token, exp }
const googleSyncProgress = new Map(); // syncId -> progresso da execução em andamento
let googleSyncChain = Promise.resolve();

const GOOGLE_MODE_SCOPES = {
  login: SCOPE_LOGIN,
  drive: [...SCOPE_LOGIN, SCOPE_DRIVE_READ],
  youtube: [...SCOPE_LOGIN, SCOPE_YOUTUBE_UPLOAD],
};

function googleRedirectUri(req) {
  return config.googleRedirectUri || `${getBaseOrigin(req)}/api/auth/google/callback`;
}

function findGoogleConnection(username) {
  return googleConnections.find((c) => c.username === username) || null;
}

function forgetGoogleDataForUser(username) {
  googleConnections = googleConnections.filter((c) => c.username !== username);
  googleSyncs = googleSyncs.filter((s) => s.username !== username);
  googleAccessTokens.delete(username);
  saveGoogleConnections();
  saveGoogleSyncs();
}

// Gera um usuário válido a partir do e-mail do Google (ex.: maria.silva@gmail.com -> maria.silva)
function usernameFromEmail(email) {
  let base = String(email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '.').replace(/^[._-]+/, '').slice(0, 26);
  if (base.length < 3) base = `user${base}`;
  let candidate = base;
  for (let i = 2; findUser(candidate); i += 1) candidate = `${base}${i}`;
  return candidate;
}

function startGoogleOAuth(req, res, { mode, user, next }) {
  const state = crypto.randomBytes(24).toString('base64url');
  const { verifier, challenge } = createPkcePair();
  for (const [k, v] of googleOAuthStates) if (v.exp < Date.now()) googleOAuthStates.delete(k);
  googleOAuthStates.set(state, { mode, username: user?.username || '', next, verifier, exp: Date.now() + GOOGLE_STATE_TTL_MS });
  const secure = isHttpsRequest(req) ? '; Secure' : '';
  const url = buildAuthUrl({
    clientId: config.googleClientId,
    redirectUri: googleRedirectUri(req),
    scopes: GOOGLE_MODE_SCOPES[mode],
    state,
    codeChallenge: challenge,
    loginHint: user?.email || '',
    offline: mode !== 'login',
  });
  res.writeHead(302, {
    Location: url,
    'Set-Cookie': `${GOOGLE_STATE_COOKIE}=${state}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
    'Cache-Control': 'no-store',
  });
  res.end();
}

function redirectTo(res, location, clearStateCookie = true) {
  const headers = { Location: location, 'Cache-Control': 'no-store' };
  if (clearStateCookie) headers['Set-Cookie'] = `${GOOGLE_STATE_COOKIE}=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0`;
  res.writeHead(302, headers);
  res.end();
}

// Login pelo Gmail: acha a conta pelo ID do Google; senão, por e-mail confiável; senão, cadastra.
async function completeGoogleLogin(req, res, claims, next) {
  if (!claims.email || !claims.emailVerified) return redirectTo(res, '/login?gerr=unverified');

  let found = usersMemory.find((u) => u.googleSub === claims.sub) || null;
  if (!found) {
    const byEmail = usersMemory.find((u) => String(u.email || '').toLowerCase() === claims.email) || null;
    if (byEmail) {
      // Só vincula sozinho se o e-mail da conta foi confirmado (admin cadastrou ou já veio do Google).
      // Cadastro com e-mail digitado não comprova posse: a pessoa entra com senha e conecta o Google.
      if (!byEmail.emailVerified) return redirectTo(res, '/login?gerr=link-required');
      byEmail.googleSub = claims.sub;
      found = byEmail;
    }
  }

  if (!found) {
    if (config.signupMode === 'closed') return redirectTo(res, '/login?gerr=no-account');
    found = {
      username: usernameFromEmail(claims.email),
      name: claims.name.slice(0, 80) || claims.email.split('@')[0],
      email: claims.email,
      emailVerified: true,
      googleSub: claims.sub,
      role: 'user',
      status: config.signupMode === 'open' ? 'active' : 'pending',
      passwordHash: '',
      createdAt: new Date().toISOString(),
    };
    usersMemory.push(found);
    saveUsersStore();
    if (found.status === 'active') await ensureUserHome(found);
    else notifyAdmins({ title: 'Novo cadastro pelo Google aguardando aprovação', body: `${found.name} (${found.email})` });
  }

  if (found.status === 'pending') return redirectTo(res, '/login?gerr=pending');
  if (found.status !== 'active') return redirectTo(res, '/login?gerr=disabled');

  found.lastLoginAt = new Date().toISOString();
  saveUsersStore();
  createSession(req, res, found);
  const cookies = [res.getHeader('Set-Cookie'), `${GOOGLE_STATE_COOKIE}=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0`];
  res.writeHead(302, { Location: sanitizeNextPath(next), 'Set-Cookie': cookies, 'Cache-Control': 'no-store' });
  res.end();
}

// Conexão com o Google (Drive e/ou YouTube): guarda o refresh token cifrado e vincula o login pelo Google à conta.
// Com include_granted_scopes, o token novo carrega também as permissões concedidas antes.
function completeGoogleConnect(res, user, claims, tokens, mode) {
  const previous = findGoogleConnection(user.username);
  const refreshToken = tokens.refresh_token || (previous ? decryptSecret(previous.refreshToken, googleTokenKey) : '');
  const needed = mode === 'youtube' ? SCOPE_YOUTUBE_UPLOAD : SCOPE_DRIVE_READ;
  if (!refreshToken) return redirectTo(res, '/?google=no-refresh');
  if (!String(tokens.scope || '').includes(needed)) return redirectTo(res, `/?google=${mode === 'youtube' ? 'no-youtube-scope' : 'no-scope'}`);

  googleConnections = googleConnections.filter((c) => c.username !== user.username);
  googleConnections.push({
    username: user.username,
    sub: claims.sub,
    email: claims.email,
    refreshToken: encryptSecret(refreshToken, googleTokenKey),
    scopes: String(tokens.scope || ''),
    connectedAt: new Date().toISOString(),
    status: 'ok',
  });
  saveGoogleConnections();
  googleAccessTokens.set(user.username, { token: tokens.access_token, exp: Date.now() + (Number(tokens.expires_in) || 3000) * 1000 });

  if (!user.googleSub && !usersMemory.some((u) => u.googleSub === claims.sub)) user.googleSub = claims.sub;
  if (claims.emailVerified && String(user.email || '').toLowerCase() === claims.email) user.emailVerified = true;
  saveUsersStore();
  return redirectTo(res, mode === 'youtube' ? '/?google=youtube' : '/?google=connected');
}

// Conexões antigas (antes do YouTube) não guardavam os escopos: eram só do Drive
function connectionHasScope(conn, scope) {
  if (!conn || conn.status !== 'ok') return false;
  return conn.scopes ? conn.scopes.split(' ').includes(scope) : scope === SCOPE_DRIVE_READ;
}

// Responde (sempre com redirect) às rotas /api/auth/google/start e /api/auth/google/callback
async function handleGoogleOAuthRoutes(req, res, pathname, user, urlObj) {
  if (req.method !== 'GET') return;

  if (pathname === '/api/auth/google/start') {
    const requested = urlObj.searchParams.get('mode');
    const mode = GOOGLE_MODE_SCOPES[requested] ? requested : 'login';
    if (!googleEnabled) return redirectTo(res, mode === 'login' ? '/login?gerr=disabled-google' : '/?google=disabled', false);
    if (mode !== 'login' && !user) return redirectTo(res, '/login?next=%2F', false);
    return startGoogleOAuth(req, res, { mode, user: mode === 'login' ? null : user, next: urlObj.searchParams.get('next') || '/' });
  }

  if (pathname === '/api/auth/google/callback') {
    const stateParam = urlObj.searchParams.get('state') || '';
    const pending = googleOAuthStates.get(stateParam);
    googleOAuthStates.delete(stateParam);
    const cookieState = parseCookies(req)[GOOGLE_STATE_COOKIE] || '';
    const errorBase = pending && pending.mode !== 'login' ? '/?google=' : '/login?gerr=';
    if (!pending || pending.exp < Date.now() || cookieState !== stateParam) return redirectTo(res, `${errorBase}expired`);
    if (urlObj.searchParams.get('error')) return redirectTo(res, `${errorBase}cancelled`);

    let claims;
    let tokens;
    try {
      tokens = await exchangeCode({
        clientId: config.googleClientId,
        clientSecret: config.googleClientSecret,
        redirectUri: googleRedirectUri(req),
        code: urlObj.searchParams.get('code') || '',
        codeVerifier: pending.verifier,
      });
      claims = readIdTokenClaims(tokens.id_token, config.googleClientId);
    } catch (err) {
      console.warn('[Garage Drive] Falha no retorno do Google:', err.message);
      return redirectTo(res, `${errorBase}failed`);
    }

    if (pending.mode === 'login') return completeGoogleLogin(req, res, claims, pending.next);
    if (!user || user.username !== pending.username) return redirectTo(res, '/login?gerr=expired');
    return completeGoogleConnect(res, user, claims, tokens, pending.mode);
  }
}

async function getGoogleAccessToken(username) {
  const cached = googleAccessTokens.get(username);
  if (cached && cached.exp - 60_000 > Date.now()) return cached.token;
  const conn = findGoogleConnection(username);
  if (!conn) throw new GoogleApiError('Google Drive não conectado.', 409, 'not_connected');
  try {
    const tokens = await refreshAccessToken({
      clientId: config.googleClientId,
      clientSecret: config.googleClientSecret,
      refreshToken: decryptSecret(conn.refreshToken, googleTokenKey),
    });
    googleAccessTokens.set(username, { token: tokens.access_token, exp: Date.now() + (Number(tokens.expires_in) || 3000) * 1000 });
    if (conn.status !== 'ok') {
      conn.status = 'ok';
      saveGoogleConnections();
    }
    return tokens.access_token;
  } catch (err) {
    if (err.code === 'invalid_grant') {
      conn.status = 'expired';
      saveGoogleConnections();
      throw new GoogleApiError('O acesso ao Google Drive expirou ou foi revogado. Conecte de novo.', 409, 'reconnect');
    }
    throw err;
  }
}

function manifestPath(syncId) {
  return path.join(config.googleSyncsDir, `${syncId}.json`);
}

function loadManifest(syncId) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(syncId), 'utf8')).files || {};
  } catch {
    return {};
  }
}

function saveManifest(syncId, files) {
  fs.mkdirSync(config.googleSyncsDir, { recursive: true });
  const tmp = `${manifestPath(syncId)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ files }), { mode: 0o600 });
  fs.renameSync(tmp, manifestPath(syncId));
}

function cleanDriveName(name) {
  const cleaned = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]/g, '-')
    .trim()
    .slice(0, 200);
  return !cleaned || cleaned === '.' || cleaned === '..' ? '_' : cleaned;
}

// Envia um stream para o S3 em blocos de 20 MB (PUT simples se couber em um bloco)
async function uploadStreamToS3(bucket, key, nodeStream, contentType) {
  let buffered = [];
  let bufferedBytes = 0;
  let uploadId = '';
  const parts = [];
  let total = 0;

  const flushPart = async () => {
    const body = Buffer.concat(buffered, bufferedBytes);
    buffered = [];
    bufferedBytes = 0;
    if (!uploadId) {
      const initRes = await s3Request({ method: 'POST', bucket, key, queryParams: { uploads: '' }, headers: { 'content-type': contentType } });
      if (initRes.status >= 400) throw parseS3Error(initRes);
      uploadId = xmlTag(initRes.text, 'UploadId');
    }
    const partNumber = parts.length + 1;
    const partRes = await s3Request({ method: 'PUT', bucket, key, queryParams: { partNumber: String(partNumber), uploadId }, body });
    if (partRes.status >= 400) throw parseS3Error(partRes);
    parts.push({ partNumber, etag: String(partRes.headers.etag || '').replace(/"/g, '') });
  };

  try {
    for await (const chunk of nodeStream) {
      buffered.push(chunk);
      bufferedBytes += chunk.length;
      total += chunk.length;
      if (bufferedBytes >= MULTIPART_PART_SIZE) await flushPart();
    }
    if (!uploadId) {
      const putRes = await s3Request({ method: 'PUT', bucket, key, headers: { 'content-type': contentType }, body: Buffer.concat(buffered, bufferedBytes) });
      if (putRes.status >= 400) throw parseS3Error(putRes);
      return total;
    }
    if (bufferedBytes > 0) await flushPart();
    const completeXml =
      '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>' +
      parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag}"</ETag></Part>`).join('') +
      '</CompleteMultipartUpload>';
    const compRes = await s3Request({ method: 'POST', bucket, key, queryParams: { uploadId }, headers: { 'content-type': 'application/xml' }, body: completeXml });
    if (compRes.status >= 400) throw parseS3Error(compRes);
    return total;
  } catch (err) {
    if (uploadId) await s3Request({ method: 'DELETE', bucket, key, queryParams: { uploadId } }).catch(() => {});
    throw err;
  }
}

// Percorre a pasta do Drive e lista os arquivos com o caminho relativo de destino
async function collectDriveTree(accessToken, rootId, progress) {
  const files = [];
  const usedPaths = new Set();
  const queue = [{ id: rootId, rel: '' }];
  while (queue.length) {
    const { id, rel } = queue.shift();
    const children = await listDriveChildren(accessToken, id);
    for (const item of children) {
      if (isDriveFolder(item)) {
        queue.push({ id: item.id, rel: `${rel}${cleanDriveName(item.name)}/` });
        continue;
      }
      const how = describeDriveDownload(item);
      if (how.kind === 'skip') continue;
      let name = cleanDriveName(item.name);
      if (how.ext && !name.toLowerCase().endsWith(how.ext)) name += how.ext;
      let relPath = `${rel}${name}`;
      if (usedPaths.has(relPath.toLowerCase())) {
        // Drive aceita nomes repetidos na mesma pasta; no S3 a chave precisa ser única
        const dot = name.lastIndexOf('.');
        const suffix = ` (${item.id.slice(-6)})`;
        relPath = `${rel}${dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`}`;
      }
      usedPaths.add(relPath.toLowerCase());
      files.push({ ...item, relPath, contentType: how.contentType });
      progress.total = files.length;
    }
  }
  return files;
}

// Itens escolhidos no Google Picker: arquivos soltos e pastas (com subpastas) para uma importação única
async function collectPickedItems(accessToken, items, progress) {
  const files = [];
  for (const item of items) {
    const meta = await getDriveFile(accessToken, item.id);
    if (isDriveFolder(meta)) {
      const inner = await collectDriveTree(accessToken, meta.id, progress);
      const base = `${cleanDriveName(meta.name)}/`;
      files.push(...inner.map((f) => ({ ...f, relPath: `${base}${f.relPath}` })));
      continue;
    }
    const how = describeDriveDownload(meta);
    if (how.kind === 'skip') continue;
    let name = cleanDriveName(meta.name);
    if (how.ext && !name.toLowerCase().endsWith(how.ext)) name += how.ext;
    files.push({ ...meta, relPath: name, contentType: how.contentType });
    progress.total = files.length;
  }
  return files;
}

async function runGoogleSync(sync) {
  const progress = { running: true, startedAt: new Date().toISOString(), phase: 'scan', total: 0, done: 0, copied: 0, skipped: 0, failed: 0, bytes: 0, current: '', errors: [] };
  googleSyncProgress.set(sync.id, progress);
  let status = 'ok';
  let errorMessage = '';
  try {
    const owner = findUser(sync.username);
    if (!owner || owner.status !== 'active') throw new Error('A conta dona desta sincronização não está ativa.');
    if (!canAccessPrefix(owner, sync.bucket, sync.prefix, 'write')) throw new Error('Você não tem mais permissão de escrita na pasta de destino.');

    const token = await getGoogleAccessToken(sync.username);
    const tree = sync.items ? await collectPickedItems(token, sync.items, progress) : await collectDriveTree(token, sync.driveFolderId, progress);
    const manifest = loadManifest(sync.id);
    progress.phase = 'copy';

    let cursor = 0;
    let sinceSave = 0;
    const worker = async () => {
      while (cursor < tree.length) {
        const file = tree[cursor];
        cursor += 1;
        const key = `${sync.prefix}${file.relPath}`;
        const prev = manifest[file.id];
        if (prev && prev.modifiedTime === file.modifiedTime && prev.key === key) {
          progress.skipped += 1;
          progress.done += 1;
          continue;
        }
        progress.current = file.relPath;
        try {
          if (!isSafeKey(key)) throw new Error('Nome de arquivo inválido.');
          const accessToken = await getGoogleAccessToken(sync.username);
          const download = await openDriveDownload(accessToken, file);
          const size = await uploadStreamToS3(sync.bucket, key, Readable.fromWeb(download.body), file.contentType || guessMimeType(key));
          manifest[file.id] = { key, modifiedTime: file.modifiedTime, size };
          progress.copied += 1;
          progress.bytes += size;
          sinceSave += 1;
          if (sinceSave >= 25) {
            saveManifest(sync.id, manifest);
            sinceSave = 0;
          }
        } catch (err) {
          progress.failed += 1;
          if (progress.errors.length < 20) progress.errors.push({ file: file.relPath, error: err.message });
        }
        progress.done += 1;
      }
    };
    await Promise.all(Array.from({ length: GOOGLE_SYNC_CONCURRENCY }, worker));
    saveManifest(sync.id, manifest);
    if (progress.copied > 0) overviewCache.ts = 0;
    if (progress.failed > 0) status = 'partial';
  } catch (err) {
    status = 'error';
    errorMessage = err.message;
  }

  const current = googleSyncs.find((s) => s.id === sync.id);
  if (current) {
    current.lastRun = {
      status,
      error: errorMessage,
      startedAt: progress.startedAt,
      finishedAt: new Date().toISOString(),
      total: progress.total,
      copied: progress.copied,
      skipped: progress.skipped,
      failed: progress.failed,
      bytes: progress.bytes,
      errors: progress.errors,
    };
    saveGoogleSyncs();
  }
  googleSyncProgress.delete(sync.id);
  if (status === 'error' || progress.copied > 0 || progress.failed > 0) {
    notifyUser(sync.username, {
      title: status === 'error' ? 'Sincronização com o Google Drive falhou' : `Google Drive: ${sync.driveFolderName}`,
      body:
        status === 'error'
          ? errorMessage
          : `${progress.copied} arquivo(s) copiado(s)${progress.failed ? `, ${progress.failed} com erro` : ''}.`,
      path: `/#bucket=${encodeURIComponent(sync.bucket)}&prefix=${encodeURIComponent(sync.prefix)}`,
      email: status === 'error',
    });
  }
}

// Uma sincronização por vez no servidor (protege banda e a cota da API do Google)
function queueGoogleSync(sync) {
  if (googleSyncProgress.has(sync.id)) return false;
  googleSyncProgress.set(sync.id, { running: true, phase: 'queued', total: 0, done: 0, copied: 0, skipped: 0, failed: 0, bytes: 0, current: '', errors: [] });
  googleSyncChain = googleSyncChain.then(() => runGoogleSync(sync)).catch((err) => console.error('[Garage Drive] Sincronização Google falhou:', err));
  return true;
}

function startGoogleAutoSync() {
  if (!googleEnabled || config.googleSyncMinutes <= 0) return;
  const intervalMs = config.googleSyncMinutes * 60 * 1000;
  setInterval(() => {
    for (const sync of googleSyncs) {
      if (!sync.autoSync || sync.items) continue;
      const last = Date.parse(sync.lastRun?.startedAt || sync.createdAt || 0);
      if (Date.now() - last >= intervalMs) queueGoogleSync(sync);
    }
  }, Math.min(intervalMs, 5 * 60 * 1000)).unref();
}

function publicSyncView(sync) {
  return {
    id: sync.id,
    username: sync.username,
    driveFolderId: sync.driveFolderId,
    driveFolderName: sync.driveFolderName,
    oneShot: Boolean(sync.items),
    bucket: sync.bucket,
    prefix: sync.prefix,
    autoSync: Boolean(sync.autoSync),
    createdAt: sync.createdAt,
    lastRun: sync.lastRun || null,
    progress: googleSyncProgress.get(sync.id) || null,
  };
}

function sendGoogleError(res, err) {
  const status = err instanceof GoogleApiError && err.status === 409 ? 409 : err.status === 404 ? 404 : 502;
  sendJson(res, status, { error: err.message, code: err.code || '' });
}

// Rotas autenticadas da integração (/api/google/*)
async function handleGoogleRoutes(req, res, pathname, user, urlObj) {
  if (req.method === 'GET' && pathname === '/api/google/status') {
    const conn = findGoogleConnection(user.username);
    const syncs = googleSyncs.filter((s) => s.username === user.username).map(publicSyncView);
    sendJson(res, 200, {
      ok: true,
      enabled: googleEnabled,
      connected: Boolean(conn),
      connection: conn
        ? {
            email: conn.email,
            connectedAt: conn.connectedAt,
            status: conn.status,
            drive: connectionHasScope(conn, SCOPE_DRIVE_READ),
            youtube: connectionHasScope(conn, SCOPE_YOUTUBE_UPLOAD),
          }
        : null,
      pickerEnabled: Boolean(config.googlePickerApiKey),
      youtubeJobs: youtubeJobs.filter((j) => j.username === user.username).slice(-10).reverse().map(publicYouTubeJob),
      loginLinked: Boolean(user.googleSub),
      autoSyncMinutes: config.googleSyncMinutes,
      syncs,
    });
    return;
  }

  if (!googleEnabled) {
    sendJson(res, 503, { error: 'A integração com o Google não está configurada neste servidor.' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/google/disconnect') {
    const conn = findGoogleConnection(user.username);
    if (conn) {
      try {
        await revokeToken(decryptSecret(conn.refreshToken, googleTokenKey));
      } catch {
        // token ilegível ou já revogado: basta apagar
      }
    }
    googleConnections = googleConnections.filter((c) => c.username !== user.username);
    googleAccessTokens.delete(user.username);
    saveGoogleConnections();
    sendJson(res, 200, { ok: true });
    return;
  }

  // Config do Google Picker: o token de acesso é da própria pessoa e vale por ~1 h
  if (req.method === 'GET' && pathname === '/api/google/picker') {
    if (!config.googlePickerApiKey) {
      sendJson(res, 503, { error: 'O Google Picker não está configurado neste servidor.' });
      return;
    }
    if (!connectionHasScope(findGoogleConnection(user.username), SCOPE_DRIVE_READ)) {
      sendJson(res, 409, { error: 'Conecte o Google Drive primeiro.', code: 'not_connected' });
      return;
    }
    try {
      const accessToken = await getGoogleAccessToken(user.username);
      sendJson(res, 200, {
        ok: true,
        apiKey: config.googlePickerApiKey,
        appId: config.googleAppId || config.googleClientId.split('-')[0],
        accessToken,
      });
    } catch (err) {
      sendGoogleError(res, err);
    }
    return;
  }

  const driveRoute = pathname === '/api/google/folders' || (req.method === 'POST' && (pathname === '/api/google/syncs' || pathname === '/api/google/imports'));
  if (driveRoute && !connectionHasScope(findGoogleConnection(user.username), SCOPE_DRIVE_READ)) {
    sendJson(res, 409, { error: 'Conecte o Google Drive primeiro.', code: 'not_connected' });
    return;
  }

  // Importação única de arquivos/pastas escolhidos no Google Picker
  if (req.method === 'POST' && pathname === '/api/google/imports') {
    const body = await readJsonBody(req);
    const items = (Array.isArray(body.items) ? body.items : [])
      .map((i) => ({ id: String(i?.id || ''), name: String(i?.name || '').slice(0, 200) }))
      .filter((i) => DRIVE_ID_RE.test(i.id))
      .slice(0, 200);
    const bucket = String(body.bucket || '');
    let prefix = String(body.prefix || '').replace(/^\/+/, '');
    if (prefix && !prefix.endsWith('/')) prefix += '/';
    if (!items.length) {
      sendJson(res, 400, { error: 'Escolha ao menos um arquivo ou pasta.' });
      return;
    }
    if (!bucket || !prefix || !isSafeKey(prefix) || !canAccessPrefix(user, bucket, prefix, 'write')) {
      sendJson(res, 403, { error: 'Você não pode gravar na pasta de destino escolhida.' });
      return;
    }
    const sync = {
      id: crypto.randomBytes(8).toString('hex'),
      username: user.username,
      driveFolderId: '',
      driveFolderName: items.length === 1 ? items[0].name || 'Importação' : `${items.length} itens do Google Drive`,
      items,
      bucket,
      prefix,
      autoSync: false,
      createdAt: new Date().toISOString(),
      lastRun: null,
    };
    googleSyncs.push(sync);
    saveGoogleSyncs();
    queueGoogleSync(sync);
    sendJson(res, 201, { ok: true, sync: publicSyncView(sync) });
    return;
  }

  // Navegador de pastas do Google Drive
  if (req.method === 'GET' && pathname === '/api/google/folders') {
    const parent = urlObj.searchParams.get('parent') || 'root';
    if (!['root', 'shared', 'drives'].includes(parent) && !DRIVE_ID_RE.test(parent)) {
      sendJson(res, 400, { error: 'Pasta inválida.' });
      return;
    }
    try {
      const token = await getGoogleAccessToken(user.username);
      const folders =
        parent === 'drives'
          ? (await listSharedDrives(token)).map((d) => ({ id: d.id, name: d.name }))
          : (await listDriveChildren(token, parent, { foldersOnly: true })).map((f) => ({ id: f.id, name: f.name }));
      sendJson(res, 200, { ok: true, parent, folders });
    } catch (err) {
      sendGoogleError(res, err);
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/google/syncs') {
    const body = await readJsonBody(req);
    const driveFolderId = String(body.driveFolderId || '');
    const bucket = String(body.bucket || '');
    let prefix = String(body.prefix || '').replace(/^\/+/, '');
    if (prefix && !prefix.endsWith('/')) prefix += '/';
    if (driveFolderId !== 'root' && (!DRIVE_ID_RE.test(driveFolderId) || ['shared', 'drives'].includes(driveFolderId))) {
      sendJson(res, 400, { error: 'Escolha uma pasta do Google Drive.' });
      return;
    }
    if (!bucket || !prefix || !isSafeKey(prefix) || !canAccessPrefix(user, bucket, prefix, 'write')) {
      sendJson(res, 403, { error: 'Você não pode gravar na pasta de destino escolhida.' });
      return;
    }
    if (googleSyncs.some((s) => s.username === user.username && s.driveFolderId === driveFolderId && s.bucket === bucket && s.prefix === prefix)) {
      sendJson(res, 409, { error: 'Esta pasta do Drive já sincroniza para esse destino.' });
      return;
    }
    let driveFolderName = 'Meu Drive';
    try {
      const token = await getGoogleAccessToken(user.username);
      if (driveFolderId !== 'root') {
        const meta = await getDriveFile(token, driveFolderId);
        if (!isDriveFolder(meta)) {
          sendJson(res, 400, { error: 'O item escolhido não é uma pasta.' });
          return;
        }
        driveFolderName = meta.name;
      }
    } catch (err) {
      sendGoogleError(res, err);
      return;
    }
    const sync = {
      id: crypto.randomBytes(8).toString('hex'),
      username: user.username,
      driveFolderId,
      driveFolderName,
      bucket,
      prefix,
      autoSync: body.autoSync !== false,
      createdAt: new Date().toISOString(),
      lastRun: null,
    };
    googleSyncs.push(sync);
    saveGoogleSyncs();
    queueGoogleSync(sync);
    sendJson(res, 201, { ok: true, sync: publicSyncView(sync) });
    return;
  }

  const syncMatch = pathname.match(/^\/api\/google\/syncs\/([a-f0-9]{16})(\/run)?$/);
  const sync = syncMatch ? googleSyncs.find((s) => s.id === syncMatch[1]) : null;
  if (!sync || (sync.username !== user.username && user.role !== 'admin')) {
    sendJson(res, 404, { error: 'Sincronização não encontrada.' });
    return;
  }

  if (req.method === 'POST' && syncMatch[2]) {
    const queued = queueGoogleSync(sync);
    sendJson(res, 202, { ok: true, queued, sync: publicSyncView(sync) });
    return;
  }

  if (req.method === 'PATCH' && !syncMatch[2]) {
    const body = await readJsonBody(req);
    if (body.autoSync !== undefined) sync.autoSync = Boolean(body.autoSync);
    saveGoogleSyncs();
    sendJson(res, 200, { ok: true, sync: publicSyncView(sync) });
    return;
  }

  if (req.method === 'DELETE' && !syncMatch[2]) {
    // Remove só a regra de sincronização; os arquivos já copiados continuam no Drive
    googleSyncs = googleSyncs.filter((s) => s.id !== sync.id);
    saveGoogleSyncs();
    fs.rmSync(manifestPath(sync.id), { force: true });
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: 'Rota não encontrada.' });
}

// ---------------------------------------------------------------------------
// 2c. YouTube (publicar vídeos), Gemini (resumo com IA) e Firebase (notificações push)
// ---------------------------------------------------------------------------
const YOUTUBE_PRIVACY = new Set(['private', 'unlisted', 'public']);
const AI_RATE_PER_HOUR = 30;
const pushServiceAccount = (() => {
  try {
    return loadServiceAccount(config.firebaseServiceAccountPath);
  } catch (err) {
    console.warn('[Garage Drive] Conta de serviço do Firebase inválida:', err.message);
    return null;
  }
})();
const pushEnabled = Boolean(config.firebaseWebConfig && config.firebaseVapidKey && pushServiceAccount);
const geminiEnabled = Boolean(config.geminiApiKey);

let youtubeJobs = readJsonStore(config.youtubeFilePath, 'jobs');
let pushTokens = readJsonStore(config.pushFilePath, 'tokens');
let aiSummaries = readJsonStore(config.aiFilePath, 'summaries');
const saveYouTubeJobs = () => writeJsonStore(config.youtubeFilePath, 'jobs', youtubeJobs.slice(-500));
const savePushTokens = () => writeJsonStore(config.pushFilePath, 'tokens', pushTokens);
const saveAiSummaries = () => writeJsonStore(config.aiFilePath, 'summaries', aiSummaries.slice(-5000));
const aiUsage = new Map(); // username -> [timestamps]

// Jobs interrompidos por um restart não continuam: marca como falha para não ficarem "enviando" para sempre
for (const job of youtubeJobs) {
  if (job.status === 'queued' || job.status === 'uploading') {
    job.status = 'error';
    job.error = 'O servidor reiniciou durante o envio. Envie de novo.';
  }
}

function getIntegrationsForUser(user) {
  const conn = user ? findGoogleConnection(user.username) : null;
  return {
    googleLogin: googleEnabled,
    googleDrive: googleEnabled && connectionHasScope(conn, SCOPE_DRIVE_READ),
    email: emailReady(),
    youtube: googleEnabled && connectionHasScope(conn, SCOPE_YOUTUBE_UPLOAD),
    picker: googleEnabled && Boolean(config.googlePickerApiKey),
    gemini: geminiEnabled,
    push: pushEnabled,
  };
}

// Avisa a pessoa por push (todos os navegadores) e por e-mail (se tiver e-mail e não tiver silenciado).
// payload.email === false manda só o push. Falhas não interrompem o fluxo principal.
function notifyUser(username, payload) {
  const { title, body, path: linkPath = '/' } = payload;
  if (payload.email !== false) emailUser(username, payload);
  if (!pushEnabled) return;
  const targets = pushTokens.filter((t) => t.username === username);
  if (!targets.length) return;
  const link = config.publicDriveUrl ? `${config.publicDriveUrl}${linkPath}` : '';
  Promise.all(
    targets.map(async (t) => {
      try {
        const out = await sendFcmNotification(pushServiceAccount, { token: t.token, title, body: String(body || '').slice(0, 240), link });
        return out.unregistered ? t.token : null;
      } catch (err) {
        console.warn('[Garage Drive] Falha ao enviar push:', err.message);
        return null;
      }
    })
  ).then((dead) => {
    const remove = new Set(dead.filter(Boolean));
    if (remove.size) {
      pushTokens = pushTokens.filter((t) => !remove.has(t.token));
      savePushTokens();
    }
  });
}

// Avisos vindos de links públicos /s/: no máximo um a cada 2 min por link (evita spam de quem tem o link)
const shareNotifyAt = new Map();
function notifyShareOwner(share, payload) {
  const last = shareNotifyAt.get(share.code) || 0;
  if (Date.now() - last < 120_000) return;
  shareNotifyAt.set(share.code, Date.now());
  if (share.owner) notifyUser(share.owner, payload);
  else notifyAdmins(payload);
}

function notifyAdmins(payload, exceptUsername = '') {
  for (const admin of usersMemory.filter((u) => u.role === 'admin' && u.status === 'active' && u.username !== exceptUsername)) {
    notifyUser(admin.username, payload);
  }
}

// Dono de um arquivo dentro de um espaço pessoal (drive-users/<usuario>/...)
function homeOwnerOf(bucket, key) {
  if (bucket !== config.usersBucket) return null;
  return findUser(String(key || '').split('/')[0]);
}

function publicYouTubeJob(job) {
  return {
    id: job.id,
    bucket: job.bucket,
    key: job.key,
    title: job.title,
    privacy: job.privacy,
    status: job.status,
    error: job.error || '',
    bytes: job.bytes || 0,
    size: job.size || 0,
    videoId: job.videoId || '',
    url: job.videoId ? `https://youtu.be/${job.videoId}` : '',
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || null,
  };
}

async function runYouTubeJob(job) {
  job.status = 'uploading';
  try {
    const head = await s3Request({ method: 'HEAD', bucket: job.bucket, key: job.key });
    if (head.status >= 400) throw new Error('O vídeo não foi encontrado no bucket.');
    job.size = Number(head.headers['content-length'] || 0);
    const contentType = String(head.headers['content-type'] || guessMimeType(job.key));
    const token = await getGoogleAccessToken(job.username);
    const uploadUrl = await startYouTubeUpload(token, {
      title: job.title,
      description: job.description,
      tags: job.tags,
      privacyStatus: job.privacy,
      contentType,
      size: job.size,
    });
    const obj = await s3Request({ method: 'GET', bucket: job.bucket, key: job.key, rawStream: true });
    if (obj.status >= 400) throw new Error('Falha ao ler o vídeo no bucket.');
    const video = await putYouTubeVideo(uploadUrl, obj.stream, {
      size: job.size,
      contentType,
      onProgress: (sent) => {
        job.bytes = sent;
      },
    });
    job.videoId = video.id || '';
    job.status = 'done';
  } catch (err) {
    job.status = 'error';
    job.error = err.code === 'quotaExceeded' || err.code === 'uploadLimitExceeded' ? 'Cota diária do YouTube esgotada. Tente amanhã.' : err.message;
  }
  job.finishedAt = new Date().toISOString();
  saveYouTubeJobs();
  notifyUser(job.username, {
    title: job.status === 'done' ? 'Vídeo publicado no YouTube' : 'Falha ao publicar no YouTube',
    body: job.status === 'done' ? `${job.title} • https://youtu.be/${job.videoId}` : `${job.title}: ${job.error}`,
    file: { bucket: job.bucket, key: job.key },
    ctaLabel: 'Ver no Drive',
  });
}

let youtubeChain = Promise.resolve();
function queueYouTubeJob(job) {
  youtubeChain = youtubeChain.then(() => runYouTubeJob(job)).catch((err) => console.error('[Garage Drive] Upload YouTube falhou:', err));
}

function aiKey(bucket, key) {
  return `${bucket}/${key}`;
}

function isAiRateLimited(username) {
  const now = Date.now();
  const recent = (aiUsage.get(username) || []).filter((t) => now - t < 3600_000);
  aiUsage.set(username, recent);
  if (recent.length >= AI_RATE_PER_HOUR) return true;
  recent.push(now);
  return false;
}

// Tipos que o Gemini lê direto do arquivo (inline)
function geminiMimeFor(key, contentType) {
  const ct = String(contentType || guessMimeType(key)).split(';')[0].trim().toLowerCase();
  if (/^(image|video|audio)\//.test(ct) || ct === 'application/pdf') return ct;
  if (ct.startsWith('text/') || /\.(md|csv|tsv|json|txt|html?|xml|ya?ml|js|ts|py|sql|log)$/i.test(key)) return 'text/plain';
  return '';
}

const AI_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING', description: 'Resumo objetivo em português do Brasil, 2 a 4 frases.' },
    tags: { type: 'ARRAY', items: { type: 'STRING' }, description: 'De 3 a 8 etiquetas curtas em português, minúsculas.' },
    suggestedName: { type: 'STRING', description: 'Nome de arquivo descritivo em kebab-case, sem extensão.' },
    youtubeTitle: { type: 'STRING', description: 'Se for vídeo: título curto para YouTube. Senão, vazio.' },
    youtubeDescription: { type: 'STRING', description: 'Se for vídeo: descrição de 2 a 3 frases para YouTube. Senão, vazio.' },
  },
  required: ['summary', 'tags', 'suggestedName'],
};

async function handleIntegrationRoutes(req, res, pathname, user, urlObj) {
  // ---------------- YouTube ----------------
  if (pathname === '/api/youtube/uploads' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const bucket = String(body.bucket || '');
    const key = String(body.key || '');
    if (!canAccess(user, bucket, key, 'read')) return denyAccess(res);
    if (!connectionHasScope(findGoogleConnection(user.username), SCOPE_YOUTUBE_UPLOAD)) {
      return sendJson(res, 409, { error: 'Conecte o YouTube no painel do Google antes de publicar.', code: 'not_connected' });
    }
    if (detectCategory(key) !== 'video') return sendJson(res, 400, { error: 'Só vídeos podem ser publicados no YouTube.' });
    const title = String(body.title || '').trim().slice(0, 100);
    if (!title) return sendJson(res, 400, { error: 'Informe o título do vídeo.' });
    const privacy = YOUTUBE_PRIVACY.has(body.privacy) ? body.privacy : config.youtubeDefaultPrivacy;
    const job = {
      id: crypto.randomBytes(8).toString('hex'),
      username: user.username,
      bucket,
      key,
      title,
      description: String(body.description || '').slice(0, 5000),
      tags: (Array.isArray(body.tags) ? body.tags : []).map((t) => String(t).slice(0, 40)).slice(0, 15),
      privacy,
      status: 'queued',
      bytes: 0,
      createdAt: new Date().toISOString(),
    };
    youtubeJobs.push(job);
    saveYouTubeJobs();
    queueYouTubeJob(job);
    return sendJson(res, 202, { ok: true, job: publicYouTubeJob(job) });
  }

  if (pathname === '/api/youtube/uploads' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, jobs: youtubeJobs.filter((j) => j.username === user.username).slice(-20).reverse().map(publicYouTubeJob) });
  }

  // ---------------- Gemini ----------------
  if (pathname === '/api/ai/summary') {
    const bucket = urlObj.searchParams.get('bucket') || '';
    const key = urlObj.searchParams.get('key') || '';
    if (!canAccess(user, bucket, key, 'read')) return denyAccess(res);
    const cached = aiSummaries.find((a) => a.id === aiKey(bucket, key)) || null;

    if (req.method === 'GET') return sendJson(res, 200, { ok: true, enabled: geminiEnabled, summary: cached });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método não permitido.' });
    if (!geminiEnabled) return sendJson(res, 503, { error: 'A IA (Gemini) não está configurada neste servidor.' });

    const head = await s3Request({ method: 'HEAD', bucket, key });
    if (head.status >= 400) return sendJson(res, 404, { error: 'Arquivo não encontrado.' });
    const etag = String(head.headers.etag || '').replace(/"/g, '');
    if (cached && cached.etag === etag) return sendJson(res, 200, { ok: true, summary: cached });

    const size = Number(head.headers['content-length'] || 0);
    const mime = geminiMimeFor(key, head.headers['content-type']);
    if (!mime) return sendJson(res, 400, { error: 'A IA ainda não lê este tipo de arquivo.' });
    if (size > config.geminiMaxBytes) {
      return sendJson(res, 400, { error: `Arquivo grande demais para o resumo com IA (máximo ${Math.round(config.geminiMaxBytes / 1048576)} MB).` });
    }
    if (isAiRateLimited(user.username)) return sendJson(res, 429, { error: 'Limite de resumos por hora atingido. Tente mais tarde.' });

    const obj = await s3Request({ method: 'GET', bucket, key });
    if (obj.status >= 400) throw parseS3Error(obj);
    try {
      const out = await geminiGenerateJson({
        apiKey: config.geminiApiKey,
        model: config.geminiModel,
        mimeType: mime,
        data: obj.body,
        prompt: `Arquivo "${key.split('/').pop()}". Descreva o conteúdo para quem organiza arquivos de uma equipe criativa: o que é, para que serve e o que se destaca. Responda em português do Brasil.`,
        schema: AI_SCHEMA,
      });
      const summary = {
        id: aiKey(bucket, key),
        etag,
        summary: String(out.summary || '').slice(0, 2000),
        tags: (Array.isArray(out.tags) ? out.tags : []).map((t) => String(t).slice(0, 40)).slice(0, 8),
        suggestedName: String(out.suggestedName || '').slice(0, 120),
        youtubeTitle: String(out.youtubeTitle || '').slice(0, 100),
        youtubeDescription: String(out.youtubeDescription || '').slice(0, 2000),
        model: config.geminiModel,
        by: user.username,
        createdAt: new Date().toISOString(),
      };
      aiSummaries = aiSummaries.filter((a) => a.id !== summary.id);
      aiSummaries.push(summary);
      saveAiSummaries();
      return sendJson(res, 200, { ok: true, summary });
    } catch (err) {
      return sendJson(res, err.status === 429 ? 429 : 502, { error: err.status === 429 ? 'Cota gratuita do Gemini esgotada por agora. Tente em alguns minutos.' : err.message });
    }
  }

  // ---------------- Notificações push (Firebase) ----------------
  if (pathname === '/api/push/config' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      enabled: pushEnabled,
      firebase: pushEnabled ? config.firebaseWebConfig : null,
      vapidKey: pushEnabled ? config.firebaseVapidKey : '',
      subscribed: pushTokens.filter((t) => t.username === user.username).length,
    });
  }

  if (pathname === '/api/push/subscribe' && (req.method === 'POST' || req.method === 'DELETE')) {
    const body = await readJsonBody(req);
    const token = String(body.token || '').trim();
    if (!token || token.length > 4096) return sendJson(res, 400, { error: 'Token inválido.' });
    pushTokens = pushTokens.filter((t) => t.token !== token);
    if (req.method === 'POST') {
      if (!pushEnabled) return sendJson(res, 503, { error: 'Notificações não configuradas neste servidor.' });
      pushTokens.push({ token, username: user.username, userAgent: String(req.headers['user-agent'] || '').slice(0, 160), createdAt: new Date().toISOString() });
      // no máximo 10 navegadores por pessoa
      const mine = pushTokens.filter((t) => t.username === user.username);
      if (mine.length > 10) pushTokens = pushTokens.filter((t) => t !== mine[0]);
    }
    savePushTokens();
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/push/test' && req.method === 'POST') {
    notifyUser(user.username, { title: 'Notificações ativadas', body: 'Você vai receber avisos do Drive neste navegador.', email: false });
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'Rota não encontrada.' });
}

// Service worker do Firebase (precisa ficar na raiz do site e com a config pública do app web)
function serveFirebaseServiceWorker(res) {
  const sdk = 'https://www.gstatic.com/firebasejs/10.12.5';
  const js = pushEnabled
    ? `importScripts('${sdk}/firebase-app-compat.js');\nimportScripts('${sdk}/firebase-messaging-compat.js');\nfirebase.initializeApp(${JSON.stringify(config.firebaseWebConfig)});\nfirebase.messaging();\n`
    : '// Notificações push desativadas neste servidor\n';
  res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
  res.end(js);
}

// ---------------------------------------------------------------------------
// 2d. E-mail (SMTP + templates), Painel do Time e notificações diretas
// ---------------------------------------------------------------------------
const TEXT_EDIT_MAX_BYTES = 5 * 1024 * 1024;

// Chave local do servidor para cifrar segredos guardados pelo painel (ex.: senha do SMTP)
const serverSecretKey = (() => {
  const file = path.join(config.dataDir, '.secret');
  try {
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    return deriveTokenKey(fs.readFileSync(file, 'utf8').trim());
  } catch (err) {
    console.warn('[Garage Drive] Sem chave local para segredos:', err.message);
    return deriveTokenKey(`${config.secretAccessKey}:fallback`);
  }
})();

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(config.settingsFilePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeSettings(settings) {
  const tmp = `${config.settingsFilePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, config.settingsFilePath);
}

// SMTP salvo pelo admin no painel tem prioridade; senão vale o .env (SMTP_*)
function getSmtpConfig() {
  const saved = readSettings().smtp;
  if (saved?.host) {
    let pass = '';
    try {
      pass = saved.passEnc ? decryptSecret(saved.passEnc, serverSecretKey) : '';
    } catch {
      pass = '';
    }
    return { source: 'painel', host: saved.host, port: Number(saved.port) || 465, user: saved.user || '', pass, fromEmail: saved.fromEmail || saved.user, fromName: saved.fromName || config.appName };
  }
  if (config.smtpHost) {
    return { source: 'env', host: config.smtpHost, port: config.smtpPort, user: config.smtpUser, pass: config.smtpPass, fromEmail: config.smtpFrom || config.smtpUser, fromName: config.smtpFromName || config.appName };
  }
  return null;
}

function emailReady() {
  const smtp = getSmtpConfig();
  return Boolean(smtp && smtp.host && smtp.fromEmail);
}

function appUrl(linkPath = '/') {
  return `${config.publicDriveUrl || ''}${linkPath}`;
}

function fileDeepLink(bucket, key) {
  const dir = key.includes('/') ? key.slice(0, key.lastIndexOf('/') + 1) : '';
  return `/#bucket=${encodeURIComponent(bucket)}&prefix=${encodeURIComponent(dir)}&file=${encodeURIComponent(key)}`;
}

function escapeMailHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function formatBytesPt(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} ${units[i]}`;
}

// Prévia do arquivo para o corpo do e-mail: imagem/vídeo viram JPEG inline (CID); texto vira trecho
async function buildEmailFilePreview(bucket, key) {
  const category = detectCategory(key);
  const name = key.split('/').pop();
  const head = await s3Request({ method: 'HEAD', bucket, key }).catch(() => null);
  if (!head || head.status >= 400) return null;
  const size = Number(head.headers['content-length'] || 0);
  const preview = { name, size, category, link: appUrl(fileDeepLink(bucket, key)), image: null, snippet: '' };
  try {
    if (category === 'video') {
      const thumbPath = await getOrCreateVideoThumbnail(bucket, key, String(head.headers.etag || '').replace(/"/g, ''));
      preview.image = fs.readFileSync(thumbPath);
    } else if (category === 'image' && size <= 25 * 1024 * 1024) {
      const src = createPresignedUrl(bucket, key, 600, false, true);
      preview.image = await new Promise((resolve) => {
        execFile(
          FFMPEG_BIN,
          ['-v', 'error', '-i', src, '-vf', "scale='min(560,iw)':-2", '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', 'pipe:1'],
          { timeout: 20_000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' },
          (err, stdout) => resolve(!err && stdout?.length > 200 ? stdout : null)
        );
      });
    } else if (category === 'code' || /\.(md|txt|csv|tsv|json|log|ya?ml|html?)$/i.test(key)) {
      const obj = await s3Request({ method: 'GET', bucket, key, headers: { range: 'bytes=0-1999' } });
      if (obj.status < 300) preview.snippet = obj.body.toString('utf8').slice(0, 700);
    }
  } catch {
    // sem prévia: o e-mail segue só com o link
  }
  return preview;
}

// Template único da marca: cabeçalho, mensagem, cartão do arquivo com prévia e botão de ação
function renderEmailTemplate({ heading, intro = '', message = '', details = [], file = null, cta = null, footer = '' }) {
  const brand = escapeMailHtml(config.appName);
  const paragraphs = String(message || '')
    .split(/\n{2,}/)
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#20133C">${escapeMailHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
  const detailRows = details
    .map(([label, value]) => `<tr><td style="padding:6px 0;font-size:13px;color:#5E6173;width:38%">${escapeMailHtml(label)}</td><td style="padding:6px 0;font-size:13px;color:#0E002A;font-weight:600">${escapeMailHtml(value)}</td></tr>`)
    .join('');
  const fileCard = file
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 20px;border:1px solid #DEE1EA;border-radius:12px;overflow:hidden">
        ${file.image ? `<tr><td style="background:#0E002A;text-align:center"><a href="${escapeMailHtml(file.link)}"><img src="cid:preview" alt="${escapeMailHtml(file.name)}" width="560" style="display:block;width:100%;max-width:560px;height:auto;border:0"></a></td></tr>` : ''}
        ${file.snippet ? `<tr><td style="padding:14px 16px;background:#F6F7FB"><pre style="margin:0;white-space:pre-wrap;word-break:break-word;font:12px/1.5 Menlo,Consolas,monospace;color:#20133C">${escapeMailHtml(file.snippet)}${file.snippet.length >= 700 ? '\n…' : ''}</pre></td></tr>` : ''}
        <tr><td style="padding:14px 16px">
          <div style="font-size:14px;font-weight:700;color:#0E002A">${escapeMailHtml(file.name)}</div>
          <div style="font-size:12px;color:#5E6173;margin-top:2px">${escapeMailHtml(formatBytesPt(file.size))}</div>
        </td></tr>
      </table>`
    : '';
  const button = cta?.url
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 8px"><tr><td style="border-radius:10px;background:#0E002A"><a href="${escapeMailHtml(cta.url)}" style="display:inline-block;padding:13px 24px;font:600 15px Arial,sans-serif;color:#FFFFFF;text-decoration:none;border-radius:10px">${escapeMailHtml(cta.label)}</a></td></tr></table>`
    : '';
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeMailHtml(heading)}</title></head>
<body style="margin:0;padding:0;background:#F6F7FB;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F7FB;padding:28px 12px"><tr><td align="center">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #DEE1EA">
    <tr><td style="height:4px;background:linear-gradient(90deg,#FE00CD 0%,#7142E8 35%,#2F88F3 65%,#00DEFE 100%);background-color:#7142E8"></td></tr>
    <tr><td style="padding:22px 28px 0;font:700 15px Arial,sans-serif;color:#0E002A">${brand}</td></tr>
    <tr><td style="padding:18px 28px 8px">
      <h1 style="margin:0 0 10px;font:700 22px/1.3 Arial,sans-serif;color:#0E002A">${escapeMailHtml(heading)}</h1>
      ${intro ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#5E6173">${escapeMailHtml(intro)}</p>` : ''}
      ${paragraphs}
      ${detailRows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border-top:1px solid #DEE1EA;border-bottom:1px solid #DEE1EA">${detailRows}</table>` : ''}
      ${fileCard}
      ${button}
    </td></tr>
    <tr><td style="padding:18px 28px 24px;font-size:12px;line-height:1.5;color:#5E6173;border-top:1px solid #F0F1F5">${escapeMailHtml(footer || `Você recebeu este aviso porque tem acesso ao ${config.appName}. Para parar de receber e-mails, desligue em: menu do avatar → Notificações por e-mail.`)}</td></tr>
  </table>
</td></tr></table></body></html>`;
  const text = [
    heading,
    '',
    intro,
    message,
    ...details.map(([l, v]) => `${l}: ${v}`),
    file ? `\nArquivo: ${file.name} (${formatBytesPt(file.size)})\n${file.snippet || ''}` : '',
    cta?.url ? `\n${cta.label}: ${cta.url}` : '',
  ]
    .filter((l) => l !== undefined)
    .join('\n');
  return { html, text };
}

let emailChain = Promise.resolve();
// Envia um template para um endereço; fila serializada para não estourar o limite do provedor
function sendTemplateEmail(to, subject, template, fileForPreview = null) {
  const job = emailChain.then(async () => {
    const smtp = getSmtpConfig();
    if (!smtp) throw new Error('SMTP não configurado.');
    const file = fileForPreview ? await buildEmailFilePreview(fileForPreview.bucket, fileForPreview.key) : null;
    const { html, text } = renderEmailTemplate({ ...template, file });
    await sendMail(smtp, {
      from: smtp.fromEmail,
      fromName: smtp.fromName,
      to: [to],
      subject,
      html,
      text,
      inline: file?.image ? [{ cid: 'preview', contentType: 'image/jpeg', content: file.image, filename: 'preview.jpg' }] : [],
    });
  });
  emailChain = job.catch(() => {});
  return job;
}

function wantsEmail(user) {
  return Boolean(user && user.status === 'active' && isValidEmail(user.email) && user.emailNotifications !== false && emailReady());
}

// Monta o e-mail padrão de uma notificação (mesmo conteúdo do push, com prévia do arquivo)
function emailForNotification(payload) {
  return {
    heading: payload.title,
    message: payload.body || '',
    intro: payload.intro || '',
    details: payload.details || [],
    cta: { label: payload.ctaLabel || (payload.file ? 'Abrir arquivo' : `Abrir o ${config.appName}`), url: appUrl(payload.file ? fileDeepLink(payload.file.bucket, payload.file.key) : payload.path || '/') },
  };
}

function emailUser(username, payload) {
  const user = findUser(username);
  if (!wantsEmail(user)) return Promise.resolve(false);
  return sendTemplateEmail(user.email, payload.subject || payload.title, emailForNotification(payload), payload.file || null)
    .then(() => true)
    .catch((err) => {
      console.warn(`[Garage Drive] Falha ao enviar e-mail para @${username}:`, err.message);
      return false;
    });
}

function publicSmtpView() {
  const smtp = getSmtpConfig();
  if (!smtp) return { configured: false, source: 'nenhum', host: '', port: 465, user: '', fromEmail: '', fromName: config.appName, hasPassword: false };
  return { configured: true, source: smtp.source, host: smtp.host, port: smtp.port, user: smtp.user, fromEmail: smtp.fromEmail, fromName: smtp.fromName, hasPassword: Boolean(smtp.pass) };
}

// Métricas por pessoa: espaço ocupado, arquivos, status de revisão e últimos envios
async function buildTeamReport() {
  const overview = await buildOverview(false);
  const homeObjects = overview.objects.filter((o) => o.bucket === config.usersBucket && !o.key.endsWith('/.keep') && !o.key.endsWith('/'));
  const byUser = new Map();
  for (const o of homeObjects) {
    const owner = o.key.split('/')[0];
    if (!byUser.has(owner)) byUser.set(owner, []);
    byUser.get(owner).push(o);
  }
  const members = usersMemory.map((u) => {
    const files = byUser.get(u.username) || [];
    const review = { none: 0, pending: 0, changes: 0, approved: 0 };
    const categories = {};
    let bytes = 0;
    let openComments = 0;
    for (const f of files) {
      bytes += f.size || 0;
      review[f.reviewStatus || 'none'] = (review[f.reviewStatus || 'none'] || 0) + 1;
      openComments += f.openCommentsCount || 0;
      categories[f.category || 'other'] = (categories[f.category || 'other'] || 0) + 1;
    }
    const recent = [...files]
      .sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified)))
      .slice(0, 5)
      .map((f) => ({ bucket: f.bucket, key: f.key, name: f.key.split('/').pop(), size: f.size, lastModified: f.lastModified, reviewStatus: f.reviewStatus || 'none', category: f.category }));
    return {
      ...publicUserView(u),
      emailNotifications: u.emailNotifications !== false,
      usage: { bytes, files: files.length, categories, lastUploadAt: recent[0]?.lastModified || null },
      review,
      openComments,
      grantsGiven: grantsMemory.filter((g) => g.owner === u.username).length,
      grantsReceived: grantsMemory.filter((g) => g.grantee === u.username).length,
      googleConnected: Boolean(findGoogleConnection(u.username)),
      pushDevices: pushTokens.filter((t) => t.username === u.username).length,
      recent,
    };
  });
  return {
    members: members.sort((a, b) => b.usage.bytes - a.usage.bytes),
    totals: { bytes: members.reduce((a, m) => a + m.usage.bytes, 0), files: members.reduce((a, m) => a + m.usage.files, 0), capacityBytes: config.capacityBytes },
    emailReady: emailReady(),
    pushReady: pushEnabled,
  };
}

async function handleTeamRoutes(req, res, pathname, user, urlObj) {
  // Preferência pessoal: receber ou não e-mails de notificação
  if (pathname === '/api/auth/preferences' && req.method === 'PATCH') {
    const body = await readJsonBody(req);
    if (body.emailNotifications !== undefined) user.emailNotifications = Boolean(body.emailNotifications);
    saveUsersStore();
    return sendJson(res, 200, { ok: true, user: publicUserView(user) });
  }

  // Salvar arquivo de texto editado no navegador (md, txt, csv, json, código)
  const textMatch = pathname.match(/^\/api\/buckets\/([^/]+)\/text$/);
  if (textMatch && req.method === 'PUT') {
    const bucket = decodeURIComponent(textMatch[1]);
    const key = urlObj.searchParams.get('key') || '';
    if (!key || !canAccess(user, bucket, key, 'write')) return denyAccess(res);
    const body = await readJsonBody(req);
    const content = String(body.content ?? '');
    if (Buffer.byteLength(content, 'utf8') > TEXT_EDIT_MAX_BYTES) return sendJson(res, 413, { error: 'Arquivo grande demais para editar no navegador (máx. 5 MB).' });
    // Controle de concorrência: só grava se ninguém mudou o arquivo desde que foi aberto
    if (body.etag) {
      const head = await s3Request({ method: 'HEAD', bucket, key });
      const current = String(head.headers?.etag || '').replace(/"/g, '');
      if (head.status < 300 && current && current !== String(body.etag).replace(/"/g, '')) {
        return sendJson(res, 409, { error: 'Alguém alterou este arquivo depois que você abriu. Recarregue para ver a versão nova.' });
      }
    }
    const putRes = await s3Request({ method: 'PUT', bucket, key, headers: { 'content-type': `${guessMimeType(key).split(';')[0]}; charset=utf-8` }, body: Buffer.from(content, 'utf8') });
    if (putRes.status >= 400) throw parseS3Error(putRes);
    overviewCache.ts = 0;
    return sendJson(res, 200, { ok: true, etag: String(putRes.headers.etag || '').replace(/"/g, ''), size: Buffer.byteLength(content, 'utf8') });
  }

  if (!requireAdmin(user, res)) return;

  if (pathname === '/api/admin/team' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...(await buildTeamReport()) });
  }

  // Notificação direta para pessoas do time (push + e-mail), com arquivo opcional
  if (pathname === '/api/admin/notify' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const title = String(body.title || '').trim().slice(0, 120);
    const message = String(body.message || '').trim().slice(0, 4000);
    if (!title) return sendJson(res, 400, { error: 'Informe o assunto.' });
    const all = body.usernames === 'all';
    const targets = usersMemory.filter((u) => u.status === 'active' && (all || (Array.isArray(body.usernames) && body.usernames.includes(u.username))));
    if (!targets.length) return sendJson(res, 400, { error: 'Escolha ao menos uma pessoa.' });
    let file = null;
    if (body.file?.bucket && body.file?.key) {
      if (!canAccess(user, body.file.bucket, body.file.key, 'read')) return denyAccess(res);
      file = { bucket: String(body.file.bucket), key: String(body.file.key) };
    }
    const channels = { push: body.channels?.push !== false, email: body.channels?.email !== false };
    const payload = {
      title,
      body: message,
      intro: `Mensagem de ${user.name || user.username}`,
      file,
      path: file ? fileDeepLink(file.bucket, file.key) : '/',
    };
    let pushed = 0;
    const emailResults = [];
    for (const t of targets) {
      if (channels.push && pushTokens.some((p) => p.username === t.username)) {
        notifyUser(t.username, { ...payload, email: false });
        pushed += 1;
      }
      if (channels.email) {
        // e-mail direto do admin ignora a preferência de silenciar avisos automáticos
        if (isValidEmail(t.email) && emailReady()) {
          emailResults.push(
            sendTemplateEmail(t.email, title, emailForNotification(payload), file)
              .then(() => ({ username: t.username, ok: true }))
              .catch((err) => ({ username: t.username, ok: false, error: err.message }))
          );
        } else {
          emailResults.push(Promise.resolve({ username: t.username, ok: false, error: isValidEmail(t.email) ? 'SMTP não configurado' : 'sem e-mail cadastrado' }));
        }
      }
    }
    const emails = await Promise.all(emailResults);
    return sendJson(res, 200, { ok: true, pushed, emailed: emails.filter((e) => e.ok).length, failures: emails.filter((e) => !e.ok) });
  }

  if (pathname === '/api/admin/settings/smtp' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, smtp: publicSmtpView() });
  }

  if (pathname === '/api/admin/settings/smtp' && req.method === 'PUT') {
    const body = await readJsonBody(req);
    const host = String(body.host || '').trim();
    const port = Number(body.port) || 465;
    const smtpUser = String(body.user || '').trim();
    const fromEmail = String(body.fromEmail || smtpUser).trim();
    if (!host || !/^[a-zA-Z0-9.-]+$/.test(host)) return sendJson(res, 400, { error: 'Servidor SMTP inválido.' });
    if (!isValidEmail(fromEmail)) return sendJson(res, 400, { error: 'E-mail do remetente inválido.' });
    const settings = readSettings();
    const previousPass = getSmtpConfig()?.pass || '';
    const pass = body.pass ? String(body.pass) : previousPass;
    settings.smtp = { host, port, user: smtpUser, passEnc: pass ? encryptSecret(pass, serverSecretKey) : '', fromEmail, fromName: String(body.fromName || config.appName).trim().slice(0, 80), updatedAt: new Date().toISOString(), updatedBy: user.username };
    writeSettings(settings);
    return sendJson(res, 200, { ok: true, smtp: publicSmtpView() });
  }

  if (pathname === '/api/admin/settings/smtp/test' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const to = String(body.to || user.email || '').trim();
    if (!isValidEmail(to)) return sendJson(res, 400, { error: 'Informe um e-mail para o teste.' });
    try {
      await sendTemplateEmail(to, `Teste de e-mail do ${config.appName}`, {
        heading: 'O envio de e-mails está funcionando',
        message: `Este é um teste enviado por ${user.name || user.username}. A partir de agora o ${config.appName} avisa por e-mail sobre pastas compartilhadas, aprovações e mensagens do time.`,
        cta: { label: `Abrir o ${config.appName}`, url: appUrl('/') },
      });
      return sendJson(res, 200, { ok: true, to });
    } catch (err) {
      return sendJson(res, 502, { error: `Falha no envio: ${err.message}` });
    }
  }

  return sendJson(res, 404, { error: 'Rota não encontrada.' });
}

// ---------------------------------------------------------------------------
// 2e. Chaves de API para agentes de IA (envio organizado e backup)
// ---------------------------------------------------------------------------
const AGENT_TOKEN_PREFIX = 'gdk_';
const AGENT_MAX_TOKENS_PER_USER = 10;
// Tudo o que uma chave pode fazer: ver quem é, listar, enviar, criar pasta e baixar. Nunca apagar, mover ou compartilhar.
const AGENT_ALLOWED_ROUTES = [
  ['GET', /^\/api\/agent\/(whoami|files)$/],
  ['POST', /^\/api\/buckets\/[^/]+\/(upload|folder)$/],
  ['POST', /^\/api\/buckets\/[^/]+\/multipart\/(init|complete|abort)$/],
  ['PUT', /^\/api\/buckets\/[^/]+\/multipart\/part$/],
  ['GET', /^\/api\/buckets\/[^/]+\/object$/],
];

let agentTokens = readJsonStore(config.agentTokensFilePath, 'tokens');
const saveAgentTokens = () => writeJsonStore(config.agentTokensFilePath, 'tokens', agentTokens);
let agentTokensDirtyAt = 0;

function agentTokenHash(token) {
  return sha256Hex(`gd-agent:${token}`);
}

function publicAgentToken(t) {
  return { id: t.id, name: t.name, bucket: t.bucket, prefix: t.prefix, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt || null, hint: t.hint };
}

// Resolve "Authorization: Bearer gdk_..." para uma cópia restrita do usuário, presa à pasta da chave
function getAgentUser(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith(`Bearer ${AGENT_TOKEN_PREFIX}`)) return null;
  const hash = agentTokenHash(auth.slice(7).trim());
  const record = agentTokens.find((t) => t.tokenHash === hash);
  if (!record) return { invalid: true };
  const owner = findUser(record.username);
  if (!owner || owner.status !== 'active') return { invalid: true };
  record.lastUsedAt = new Date().toISOString();
  if (Date.now() - agentTokensDirtyAt > 60_000) {
    agentTokensDirtyAt = Date.now();
    saveAgentTokens();
  }
  return { user: { ...owner, role: 'user', apiRoot: { bucket: record.bucket, prefix: record.prefix }, apiTokenId: record.id } };
}

function isAgentRouteAllowed(method, pathname) {
  return AGENT_ALLOWED_ROUTES.some(([m, re]) => m === method && re.test(pathname));
}

// Prompt pronto para a pessoa colar na IA e gerar a skill de envio organizado + backup
function buildAgentPrompt({ user, token, bucket, prefix, baseUrl }) {
  const app = config.appName;
  const enc = (k) => encodeURIComponent(k);
  // nome da skill e da variável derivados do nome do app (ex.: "Garage Drive" -> garage-drive / GARAGE_DRIVE_TOKEN)
  const slug = app.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'drive';
  const envVar = `${slug.toUpperCase().replace(/-/g, '_')}_TOKEN`;
  return `# Criar a skill "${app}: enviar arquivos e fazer backup"

Você é um agente com acesso ao terminal (Claude Code, Codex ou similar). Crie para mim uma **skill reutilizável** que envia arquivos de forma organizada e faz backups no **${app}**, o drive da minha equipe. Siga tudo abaixo, teste no final e me mostre o resultado.

## 1. Acesso (guarde com segurança)

- Endereço: \`${baseUrl}\`
- Bucket: \`${bucket}\`
- Pasta raiz permitida: \`${prefix}\` (a chave só enxerga e grava aqui dentro)
- Dona da chave: ${user.name || user.username} (@${user.username})
- Chave de API (Bearer): \`${token}\`

Regras da chave:
- Salve a chave **fora da skill**, em \`~/.config/${slug}/token\` com \`chmod 600\` (ou na variável de ambiente \`${envVar}\`). **Nunca** escreva a chave no SKILL.md, em scripts, em repositórios Git ou em logs.
- A chave **não apaga, não move e não compartilha** nada (o servidor responde 403). Isso é proposital: backups nunca são destruídos por engano.
- Se a chave vazar, eu revogo no ${app} (menu do avatar → Prompt para IA) e gero outra.

## 2. API do ${app}

Todas as chamadas usam o cabeçalho \`Authorization: Bearer <chave>\`. Chaves de objeto (\`key\`) vão com URL-encode e **sempre começam com \`${prefix}\`**.

| Ação | Requisição |
|---|---|
| Quem sou / limites | \`GET ${baseUrl}/api/agent/whoami\` |
| Listar arquivos | \`GET ${baseUrl}/api/agent/files?prefix=${enc(prefix)}<subpasta>\` → \`{ files: [{ key, size, lastModified, etag }] }\` |
| Criar pasta | \`POST ${baseUrl}/api/buckets/${bucket}/folder\` com JSON \`{"path": "${prefix}Projetos/exemplo"}\` |
| Enviar arquivo até 90 MB | \`POST ${baseUrl}/api/buckets/${bucket}/upload?key=<key>\` com o arquivo no corpo (\`--data-binary @arquivo\`) e \`X-File-Content-Type: <mime>\` |
| Enviar arquivo maior (multipart) | 1) \`POST .../api/buckets/${bucket}/multipart/init\` JSON \`{"key","contentType"}\` → \`{uploadId, partSize}\` · 2) para cada parte de 20 MB: \`PUT .../multipart/part?key=<key>&uploadId=<id>&partNumber=<n>\` com os bytes → \`{etag}\` · 3) \`POST .../multipart/complete\` JSON \`{"key","uploadId","parts":[{"partNumber","etag"}]}\` · em erro: \`POST .../multipart/abort\` JSON \`{"key","uploadId"}\` |
| Baixar (conferir/restaurar) | \`GET ${baseUrl}/api/buckets/${bucket}/object?key=<key>&download=1\` |

Limites: cada requisição passa por um proxy com teto de 100 MB, por isso acima de 90 MB use **sempre** o multipart em partes de 20 MB. Faça até 3 novas tentativas com espera crescente em erros 5xx ou de rede.

Exemplo (arquivo pequeno):
\`\`\`bash
curl -fsS -X POST \\
  -H "Authorization: Bearer $${envVar}" \\
  -H "X-File-Content-Type: application/pdf" \\
  --data-binary @proposta.pdf \\
  "${baseUrl}/api/buckets/${bucket}/upload?key=${enc(`${prefix}Projetos/cliente-x/2026-12/documentos/proposta.pdf`)}"
\`\`\`

## 3. Padrão de organização (obrigatório)

\`\`\`
${prefix}
├── Projetos/<cliente-ou-projeto>/<AAAA-MM>/<tipo>/<arquivo>
├── Entregas/<cliente>/<AAAA-MM-DD>_<assunto>/<arquivos>
├── Backups/<origem>/<AAAA>/<AAAA-MM-DD_HHMM>_<origem>.tar.gz   (+ .sha256 e .manifest.json)
└── _entrada/<AAAA-MM-DD>/   (quando eu não disser onde guardar)
\`\`\`

- \`<tipo>\`: \`videos\`, \`imagens\`, \`documentos\`, \`audios\`, \`planilhas\`, \`apresentacoes\`, \`codigo\`, \`outros\` (decida pela extensão).
- Nomes em **kebab-case**, minúsculos, sem acentos nem espaços (\`Relatório Final.PDF\` → \`relatorio-final.pdf\`). Preserve a extensão.
- Datas sempre no formato ISO (\`AAAA-MM-DD\`).
- **Nunca sobrescreva**: liste o destino antes; se o nome já existir com tamanho diferente, salve como \`<nome>-v2\`, \`-v3\`…; se for idêntico (mesmo tamanho), pule e avise.
- Se o projeto/cliente não estiver claro, pergunte antes de enviar.

## 4. Rotina de backup

1. Compacte a pasta de origem em \`.tar.gz\` (no Windows pode ser \`.zip\`), ignorando \`node_modules\`, \`.git\` (pergunte se devo incluir), \`.DS_Store\`, \`dist\`, \`build\`, \`.cache\`, \`__pycache__\` e arquivos \`.env\`/segredos.
2. Gere \`<arquivo>.sha256\` e um \`<arquivo>.manifest.json\` com: origem (caminho e máquina), data/hora, tamanho, quantidade de arquivos e as exclusões aplicadas.
3. Envie os três arquivos para \`${prefix}Backups/<origem>/<AAAA>/\` (multipart se passar de 90 MB).
4. **Confira**: liste a pasta e compare o tamanho enviado com o local. Se divergir, reenvie.
5. Apague só o arquivo temporário local (nunca a origem) e me mostre: o que foi salvo, o tamanho e o link \`${baseUrl}/#bucket=${bucket}&prefix=<pasta>\`.
6. Retenção: a chave não apaga nada. Se houver mais de 10 backups da mesma origem, apenas me avise para eu limpar no ${app}.

## 5. O que a skill deve ter

- \`SKILL.md\` com frontmatter (\`name: ${slug}\`, \`description\` com gatilhos como "enviar para o drive", "salvar no ${app}", "fazer backup", "subir arquivos", "guardar entrega"). Para Claude Code, crie em \`~/.claude/skills/${slug}/\`.
- Um script \`scripts/drive.sh\` (bash + curl; use \`split\` ou python3 só para o multipart) com os comandos: \`whoami\`, \`ls <subpasta>\`, \`upload <arquivo> <destino>\`, \`send <arquivos...> --projeto <nome>\` (aplica o padrão de organização) e \`backup <pasta> --origem <nome>\`.
- O script lê a chave de \`${envVar}\` ou de \`~/.config/${slug}/token\` e falha com mensagem clara se não achar.
- Mensagens em português do Brasil.

## 6. Teste final (faça agora)

1. \`whoami\` → deve mostrar @${user.username} e a pasta \`${prefix}\`.
2. Crie um arquivo de teste pequeno e envie para \`${prefix}_teste-ia/<AAAA-MM-DD>/teste.txt\`.
3. Liste \`${prefix}_teste-ia/\` e confirme o tamanho.
4. Me mostre a skill criada (caminho dos arquivos) e o resultado de cada passo.
`;
}

async function handleAgentRoutes(req, res, pathname, user, urlObj) {
  // Rotas usadas pela própria chave
  if (req.method === 'GET' && pathname === '/api/agent/whoami') {
    if (!user.apiRoot) return sendJson(res, 400, { error: 'Use uma chave de API (Authorization: Bearer gdk_...).' });
    return sendJson(res, 200, {
      ok: true,
      username: user.username,
      name: user.name || user.username,
      bucket: user.apiRoot.bucket,
      prefix: user.apiRoot.prefix,
      limits: { singleUploadMaxBytes: 90 * 1024 * 1024, multipartPartSize: MULTIPART_PART_SIZE },
      can: ['listar', 'enviar', 'criar pasta', 'baixar'],
      cannot: ['apagar', 'mover', 'compartilhar'],
    });
  }

  if (req.method === 'GET' && pathname === '/api/agent/files') {
    const root = user.apiRoot || getUserHome(user);
    const prefix = String(urlObj.searchParams.get('prefix') || root.prefix).replace(/^\/+/, '');
    const bucket = urlObj.searchParams.get('bucket') || root.bucket;
    if (!isSafeKey(prefix) || !canAccess(user, bucket, prefix.endsWith('/') || !prefix ? `${prefix}x` : prefix, 'read')) return denyAccess(res);
    const all = await listObjectsInBucket(bucket, prefix);
    const files = all.slice(0, 5000).map((o) => ({ key: o.key, size: o.size, lastModified: o.lastModified, etag: o.etag }));
    return sendJson(res, 200, { ok: true, bucket, prefix, truncated: all.length > 5000, files });
  }

  // Gestão das chaves (só com sessão no navegador, nunca com a própria chave)
  if (user.apiRoot) return sendJson(res, 403, { error: 'Chaves de API não gerenciam outras chaves.' });

  if (req.method === 'GET' && pathname === '/api/agent/tokens') {
    return sendJson(res, 200, { ok: true, tokens: agentTokens.filter((t) => t.username === user.username).map(publicAgentToken), home: getUserHome(user) });
  }

  if (req.method === 'POST' && pathname === '/api/agent/tokens') {
    const body = await readJsonBody(req);
    const home = getUserHome(user);
    const bucket = String(body.bucket || home.bucket);
    let prefix = String(body.prefix ?? home.prefix).replace(/^\/+/, '');
    if (prefix && !prefix.endsWith('/')) prefix += '/';
    if (!prefix || !isSafeKey(prefix) || !canAccessPrefix(user, bucket, prefix, 'write')) {
      return sendJson(res, 403, { error: 'Você não pode gravar na pasta escolhida para a chave.' });
    }
    if (agentTokens.filter((t) => t.username === user.username).length >= AGENT_MAX_TOKENS_PER_USER) {
      return sendJson(res, 400, { error: `Limite de ${AGENT_MAX_TOKENS_PER_USER} chaves. Revogue uma antiga antes.` });
    }
    const token = `${AGENT_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const record = {
      id: crypto.randomBytes(8).toString('hex'),
      username: user.username,
      name: String(body.name || 'IA').trim().slice(0, 60) || 'IA',
      bucket,
      prefix,
      tokenHash: agentTokenHash(token),
      hint: `${token.slice(0, 8)}…${token.slice(-4)}`,
      createdAt: new Date().toISOString(),
    };
    agentTokens.push(record);
    saveAgentTokens();
    const prompt = buildAgentPrompt({ user, token, bucket, prefix, baseUrl: getBaseOrigin(req) });
    return sendJson(res, 201, { ok: true, token, prompt, key: publicAgentToken(record) });
  }

  const delMatch = pathname.match(/^\/api\/agent\/tokens\/([a-f0-9]{16})$/);
  if (req.method === 'DELETE' && delMatch) {
    const target = agentTokens.find((t) => t.id === delMatch[1]);
    if (!target || (target.username !== user.username && user.role !== 'admin')) return sendJson(res, 404, { error: 'Chave não encontrada.' });
    agentTokens = agentTokens.filter((t) => t.id !== target.id);
    saveAgentTokens();
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'Rota não encontrada.' });
}

// ---------------------------------------------------------------------------
// 3. AWS Signature Version 4 (path-style, RFC 3986 + UTF-8)
// ---------------------------------------------------------------------------
function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function rfc3986Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeS3Path(bucket, key = '') {
  const parts = [];
  if (bucket) parts.push(rfc3986Encode(bucket));
  if (key) {
    for (const seg of key.split('/')) {
      parts.push(rfc3986Encode(seg));
    }
  }
  return '/' + parts.join('/');
}

function buildCanonicalQuery(params) {
  if (!params) return '';
  const entries = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    entries.push([rfc3986Encode(k), rfc3986Encode(String(v))]);
  }
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return entries.map(([k, v]) => `${k}=${v}`).join('&');
}

function getAmzDates(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function getSigningKey(secretKey, dateStamp, region, service = 's3') {
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function signS3Headers({ method, canonicalUri, queryParams = {}, headers = {}, payloadHash = 'UNSIGNED-PAYLOAD', endpointOverride = null }) {
  const endpointUrl = new URL(endpointOverride || config.endpoint);
  const { amzDate, dateStamp } = getAmzDates();
  const hostHeader = endpointUrl.host;

  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    lowerHeaders[k.toLowerCase()] = String(v).trim();
  }
  lowerHeaders['host'] = hostHeader;
  lowerHeaders['x-amz-date'] = amzDate;
  lowerHeaders['x-amz-content-sha256'] = payloadHash;
  delete lowerHeaders['accept-encoding'];

  const sortedKeys = Object.keys(lowerHeaders).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${lowerHeaders[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalQuery = buildCanonicalQuery(queryParams);

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const outHeaders = { ...lowerHeaders };
  outHeaders['authorization'] = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { outHeaders, canonicalQuery, endpointUrl };
}

function createPresignedUrl(bucket, key, expiresSeconds = 86400, forceDownload = false, useInternal = false) {
  const targetEndpoint = useInternal ? config.endpoint : config.publicEndpoint;
  const endpointUrl = new URL(targetEndpoint);
  const { amzDate, dateStamp } = getAmzDates();
  const canonicalUri = encodeS3Path(bucket, key);
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const queryParams = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(Math.max(60, Math.min(604800, Number(expiresSeconds) || 86400))),
    'X-Amz-SignedHeaders': 'host',
  };

  if (forceDownload) {
    const filename = path.posix.basename(key).replace(/["\\]/g, '_');
    queryParams['response-content-disposition'] = `attachment; filename="${filename}"`;
  }

  const canonicalQuery = buildCanonicalQuery(queryParams);
  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    `host:${endpointUrl.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return `${targetEndpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function s3Request({ method, bucket = '', key = '', queryParams = {}, headers = {}, body = null, rawStream = false }) {
  return new Promise((resolve, reject) => {
    const canonicalUri = bucket ? encodeS3Path(bucket, key) : '/';
    const payloadBuffer = body === null || body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const payloadHash = sha256Hex(payloadBuffer);

    const reqHeaders = { ...headers };
    if (payloadBuffer.length > 0 || method === 'PUT' || method === 'POST') {
      reqHeaders['content-length'] = String(payloadBuffer.length);
    }

    const { outHeaders, canonicalQuery, endpointUrl } = signS3Headers({
      method,
      canonicalUri,
      queryParams,
      headers: reqHeaders,
      payloadHash,
    });

    const requestPath = canonicalQuery ? `${canonicalUri}?${canonicalQuery}` : canonicalUri;
    const transport = endpointUrl.protocol === 'https:' ? https : http;

    const req = transport.request(
      {
        hostname: endpointUrl.hostname,
        port: endpointUrl.port || (endpointUrl.protocol === 'https:' ? 443 : 80),
        path: requestPath,
        method,
        headers: outHeaders,
        timeout: 300_000,
      },
      (res) => {
        if (rawStream) {
          resolve({ status: res.statusCode || 500, headers: res.headers, stream: res });
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode || 500,
            headers: res.headers,
            body: buf,
            text: buf.toString('utf8'),
          });
        });
      }
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Tempo limite excedido ao comunicar com o Garage S3.'));
    });
    if (payloadBuffer.length > 0) req.write(payloadBuffer);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 4. Parser XML mínimo
// ---------------------------------------------------------------------------
function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function xmlTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXmlEntities(m[1]) : null;
}

function xmlAllBlocks(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

function parseS3Error(res) {
  const msg = xmlTag(res.text || '', 'Message') || xmlTag(res.text || '', 'Code') || `HTTP ${res.status}`;
  return new Error(`Garage S3 (${res.status}): ${msg}`);
}

// ---------------------------------------------------------------------------
// 5. Miniaturas de vídeo (capa irmã -> attached_pic -> quadro 0 -> 1.2s)
// ---------------------------------------------------------------------------
function findSiblingCoverKey(bucket, key) {
  if (!overviewCache.data) return null;
  const dir = key.includes('/') ? key.slice(0, key.lastIndexOf('/') + 1) : '';
  const base = key.split('/').pop() || '';
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  const candidates = new Set([
    `${dir}${stem}.jpg`,
    `${dir}${stem}.jpeg`,
    `${dir}${stem}.png`,
    `${dir}${stem}.webp`,
    `${dir}capa.jpg`,
    `${dir}capa.png`,
    `${dir}capa.webp`,
    `${dir}cover.jpg`,
    `${dir}cover.png`,
    `${dir}thumbnail.jpg`,
    `${dir}thumb.jpg`,
  ]);
  for (const obj of overviewCache.data.objects) {
    if (obj.bucket === bucket && candidates.has(obj.key) && obj.size > 0 && obj.size < 15 * 1024 * 1024) {
      return obj.key;
    }
  }
  return null;
}

async function getOrCreateVideoThumbnail(bucket, key, etag = '') {
  const cacheId = sha256Hex(`${bucket}\0${key}\0${etag || 'v1'}`);
  const cachePath = path.join(config.thumbCacheDir, `${cacheId}.jpg`);

  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 200) {
    return cachePath;
  }

  if (inFlightThumbs.has(cacheId)) {
    return inFlightThumbs.get(cacheId);
  }

  const job = runWithThumbSlot(async () => {
    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 200) {
      return cachePath;
    }

    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp.jpg`;
    try {
      const siblingKey = findSiblingCoverKey(bucket, key);
      if (siblingKey) {
        const imgRes = await s3Request({ method: 'GET', bucket, key: siblingKey });
        if (imgRes.status === 200 && imgRes.body.length > 200) {
          const rawSibling = `${tmpPath}.raw`;
          fs.writeFileSync(rawSibling, imgRes.body);
          const scaled = await runFfmpeg(['-y', '-v', 'error', '-i', rawSibling, '-vf', 'scale=480:-2', '-q:v', '4', tmpPath], 10_000);
          try { fs.unlinkSync(rawSibling); } catch {}
          if (scaled && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 200) {
            fs.renameSync(tmpPath, cachePath);
            return cachePath;
          }
          if (siblingKey.toLowerCase().endsWith('.jpg') || siblingKey.toLowerCase().endsWith('.jpeg')) {
            fs.writeFileSync(cachePath, imgRes.body);
            return cachePath;
          }
        }
      }

      const presignedInternal = createPresignedUrl(bucket, key, 600, false, true);

      const gotAttached = await runFfmpeg(
        ['-y', '-v', 'error', '-user_agent', 'Mozilla/5.0', '-i', presignedInternal, '-map', '0:v:m:attached_pic', '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', tmpPath],
        12_000
      );
      if (gotAttached && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 500) {
        fs.renameSync(tmpPath, cachePath);
        return cachePath;
      }

      const gotFrame0 = await runFfmpeg(
        ['-y', '-v', 'error', '-user_agent', 'Mozilla/5.0', '-i', presignedInternal, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', tmpPath],
        20_000
      );
      if (gotFrame0 && fs.existsSync(tmpPath)) {
        const sz = fs.statSync(tmpPath).size;
        if (sz > 2500) {
          fs.renameSync(tmpPath, cachePath);
          return cachePath;
        }
        const tmpFrame1 = `${tmpPath}.1s.jpg`;
        const gotFrame1 = await runFfmpeg(
          ['-y', '-v', 'error', '-user_agent', 'Mozilla/5.0', '-ss', '00:00:01.2', '-i', presignedInternal, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', tmpFrame1],
          20_000
        );
        if (gotFrame1 && fs.existsSync(tmpFrame1) && fs.statSync(tmpFrame1).size > sz) {
          try { fs.unlinkSync(tmpPath); } catch {}
          fs.renameSync(tmpFrame1, cachePath);
          return cachePath;
        }
        try { fs.unlinkSync(tmpFrame1); } catch {}
        if (sz > 200) {
          fs.renameSync(tmpPath, cachePath);
          return cachePath;
        }
      }

      throw new Error('Não foi possível extrair miniatura deste vídeo.');
    } finally {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    }
  }).finally(() => {
    inFlightThumbs.delete(cacheId);
  });

  inFlightThumbs.set(cacheId, job);
  return job;
}

// ---------------------------------------------------------------------------
// 6. Listagem, Classificação de Projetos e Uploads
// ---------------------------------------------------------------------------
function detectCategory(key) {
  const ext = path.posix.extname(key).toLowerCase().replace('.', '');
  if (['mp4', 'mov', 'm4v', 'webm', 'avi', 'mkv'].includes(ext)) return 'video';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'heic', 'avif'].includes(ext)) return 'image';
  if (['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac'].includes(ext)) return 'audio';
  if (['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'tsv'].includes(ext)) return 'document';
  if (['zst', 'tzst', 'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'txz', '7z', 'rar', 'sqlite', 'db', 'sql', 'bundle'].includes(ext)) return 'backup';
  if (['md', 'txt', 'json', 'yaml', 'yml', 'toml', 'js', 'mjs', 'ts', 'py', 'sh', 'html', 'css', 'xml', 'log', 'env'].includes(ext)) return 'code';
  return 'other';
}

function guessMimeType(key) {
  const ext = path.posix.extname(key).toLowerCase().replace('.', '');
  const map = {
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    m4v: 'video/x-m4v',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    pdf: 'application/pdf',
    json: 'application/json; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    tsv: 'text/tab-separated-values; charset=utf-8',
    html: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'application/javascript; charset=utf-8',
    mjs: 'application/javascript; charset=utf-8',
    yaml: 'text/yaml; charset=utf-8',
    yml: 'text/yaml; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
    zip: 'application/zip',
    zst: 'application/zstd',
    gz: 'application/gzip',
  };
  return map[ext] || 'application/octet-stream';
}

const AUTO_COLORS = ['#FE00CD', '#7142E8', '#2F88F3', '#00DEFE', '#187351', '#2756B5', '#8A5200'];
function pickColorForName(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return AUTO_COLORS[h % AUTO_COLORS.length];
}

function prettyLabel(slug) {
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function matchesRule(rule, obj) {
  const { bucket, key } = obj;
  const lowerKey = key.toLowerCase();

  if (Array.isArray(rule.buckets) && rule.buckets.length > 0 && !rule.buckets.includes(bucket)) {
    if (!rule.matchAnyBucket) return false;
  }
  if (Array.isArray(rule.prefixStartsWith) && rule.prefixStartsWith.length > 0) {
    const ok = rule.prefixStartsWith.some((p) => lowerKey.startsWith(String(p).toLowerCase()));
    if (ok) return true;
    if (!rule.keyIncludes && !rule.bucketsOnlyMatch) return false;
  }
  if (Array.isArray(rule.keyIncludes) && rule.keyIncludes.length > 0) {
    const ok = rule.keyIncludes.some((p) => lowerKey.includes(String(p).toLowerCase()));
    if (ok) return true;
    return false;
  }
  if (Array.isArray(rule.buckets) && rule.buckets.includes(bucket)) {
    return true;
  }
  return false;
}

function classifyProject(obj) {
  for (const rule of customProjectRules) {
    if (matchesRule(rule, obj)) {
      return {
        id: rule.id,
        name: rule.name,
        tag: rule.tag || 'Projeto',
        description: rule.description || `Arquivos agrupados no projeto ${rule.name}.`,
        color: rule.color || pickColorForName(rule.name),
      };
    }
  }

  const { bucket, key } = obj;
  const segments = key.split('/').filter(Boolean);
  if (segments.length > 1) {
    const first = segments[0];
    const slug = first.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return {
      id: `auto-${bucket}-${slug}`,
      name: prettyLabel(first),
      tag: `Projeto • ${bucket}`,
      description: `Arquivos organizados sob ${bucket}/${first}/.`,
      color: pickColorForName(`${bucket}:${first}`),
    };
  }

  return {
    id: `bucket-${bucket}`,
    name: prettyLabel(bucket),
    tag: `Bucket • ${bucket}`,
    description: `Arquivos armazenados na raiz do bucket ${bucket}.`,
    color: pickColorForName(bucket),
  };
}

async function listBuckets() {
  const res = await s3Request({ method: 'GET' });
  if (res.status >= 400) throw parseS3Error(res);
  return xmlAllBlocks(res.text, 'Bucket').map((b) => {
    const name = xmlTag(b, 'Name') || '';
    const createdAt = xmlTag(b, 'CreationDate') || null;
    const publicBase = config.publicBucketUrls[name] ? String(config.publicBucketUrls[name]).replace(/\/+$/, '') : null;
    return {
      name,
      createdAt,
      publicUrl: publicBase,
      isPublic: Boolean(publicBase),
    };
  });
}

async function listObjectsInBucket(bucket, prefix = '') {
  const objects = [];
  let continuationToken = null;
  let pages = 0;

  while (pages < 100) {
    pages += 1;
    const queryParams = { 'list-type': '2', 'max-keys': '1000' };
    if (prefix) queryParams.prefix = prefix;
    if (continuationToken) queryParams['continuation-token'] = continuationToken;

    const res = await s3Request({ method: 'GET', bucket, queryParams });
    if (res.status >= 400) throw parseS3Error(res);

    const publicBase = config.publicBucketUrls[bucket] ? String(config.publicBucketUrls[bucket]).replace(/\/+$/, '') : null;

    for (const block of xmlAllBlocks(res.text, 'Contents')) {
      const key = xmlTag(block, 'Key');
      if (!key) continue;
      const size = Number(xmlTag(block, 'Size') || 0);
      const lastModified = xmlTag(block, 'LastModified') || null;
      const etag = (xmlTag(block, 'ETag') || '').replace(/^"|"$/g, '');
      objects.push({
        bucket,
        key,
        name: key.endsWith('/') ? key.slice(0, -1).split('/').pop() : key.split('/').pop(),
        size,
        lastModified,
        etag,
        category: detectCategory(key),
        isFolderMarker: key.endsWith('/') || key.endsWith('/.keep'),
        publicUrl: publicBase ? `${publicBase}/${key.split('/').map(encodeURIComponent).join('/')}` : null,
      });
    }

    const isTruncated = xmlTag(res.text, 'IsTruncated') === 'true';
    continuationToken = xmlTag(res.text, 'NextContinuationToken');
    if (!isTruncated || !continuationToken) break;
  }

  return objects;
}

async function listAllObjectsInBucket(bucket) {
  return listObjectsInBucket(bucket, '');
}

// ---------------------------------------------------------------------------
// 7. Streaming ZIP Nativo (Zero Dependências, Zero Disco, UTF-8 + CRC32 SIMD)
// ---------------------------------------------------------------------------
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(buf, prev = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf, prev) >>> 0;
  }
  let crc = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dateToDos(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  const year = Math.max(1980, Math.min(2107, valid.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((valid.getMonth() + 1) << 5) | valid.getDate();
  const dosTime = (valid.getHours() << 11) | (valid.getMinutes() << 5) | (valid.getSeconds() >> 1);
  return { dosDate: dosDate & 0xffff, dosTime: dosTime & 0xffff };
}

async function writeChunkSafe(res, buf) {
  if (res.writableEnded || res.destroyed) return;
  if (!res.write(buf)) {
    await once(res, 'drain');
  }
}

function deduplicateZipPaths(rawItems) {
  const used = new Set();
  return rawItems.map((item) => {
    let clean = String(item.archivePath || path.posix.basename(item.key) || 'arquivo')
      .replace(/^\/+/, '')
      .replace(/\.\.+/g, '_')
      .replace(/\\/g, '/');
    if (!clean) clean = 'arquivo';

    if (!used.has(clean)) {
      used.add(clean);
      return { ...item, archivePath: clean };
    }
    const ext = path.posix.extname(clean);
    const stem = ext ? clean.slice(0, -ext.length) : clean;
    let idx = 2;
    while (used.has(`${stem} (${idx})${ext}`)) idx += 1;
    const next = `${stem} (${idx})${ext}`;
    used.add(next);
    return { ...item, archivePath: next };
  });
}

async function streamObjectsAsZip(res, zipFilename, rawItems) {
  const items = deduplicateZipPaths(rawItems);
  const safeName = String(zipFilename || 'arquivos.zip')
    .replace(/["\\/\r\n]+/g, '_')
    .replace(/\.zip$/i, '') + '.zip';

  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });

  const centralRecords = [];
  let offset = 0;

  for (const item of items) {
    if (res.writableEnded || res.destroyed) return;

    const upstream = await s3Request({
      method: 'GET',
      bucket: item.bucket,
      key: item.key,
      rawStream: true,
    }).catch(() => null);

    if (!upstream || upstream.status >= 400) {
      if (upstream?.stream) upstream.stream.resume();
      continue;
    }

    const nameBuf = Buffer.from(item.archivePath, 'utf8');
    const { dosDate, dosTime } = dateToDos(item.lastModified || upstream.headers['last-modified']);
    const localHeaderOffset = offset;

    // Local File Header (STORE = 0, bit 3 data descriptor + bit 11 UTF-8 => 0x0808)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0808, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(0, 18);
    lfh.writeUInt32LE(0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    await writeChunkSafe(res, lfh);
    await writeChunkSafe(res, nameBuf);
    offset += lfh.length + nameBuf.length;

    let crc = 0;
    let fileBytes = 0;
    for await (const chunk of upstream.stream) {
      if (res.writableEnded || res.destroyed) {
        upstream.stream.destroy();
        return;
      }
      crc = updateCrc32(chunk, crc);
      fileBytes += chunk.length;
      offset += chunk.length;
      await writeChunkSafe(res, chunk);
    }

    const size32 = fileBytes > 0xffffffff ? 0xffffffff : fileBytes >>> 0;
    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc >>> 0, 4);
    dd.writeUInt32LE(size32, 8);
    dd.writeUInt32LE(size32, 12);
    await writeChunkSafe(res, dd);
    offset += dd.length;

    centralRecords.push({
      nameBuf,
      dosTime,
      dosDate,
      crc: crc >>> 0,
      size32,
      offset32: localHeaderOffset > 0xffffffff ? 0xffffffff : localHeaderOffset >>> 0,
    });
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;

  for (const rec of centralRecords) {
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0808, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(rec.dosTime, 12);
    cdh.writeUInt16LE(rec.dosDate, 14);
    cdh.writeUInt32LE(rec.crc, 16);
    cdh.writeUInt32LE(rec.size32, 20);
    cdh.writeUInt32LE(rec.size32, 24);
    cdh.writeUInt16LE(rec.nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(rec.offset32, 42);

    await writeChunkSafe(res, cdh);
    await writeChunkSafe(res, rec.nameBuf);
    centralDirSize += cdh.length + rec.nameBuf.length;
  }

  const count16 = Math.min(0xffff, centralRecords.length);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count16, 8);
  eocd.writeUInt16LE(count16, 10);
  eocd.writeUInt32LE(centralDirSize >>> 0, 12);
  eocd.writeUInt32LE(centralDirOffset > 0xffffffff ? 0xffffffff : centralDirOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  await writeChunkSafe(res, eocd);
  res.end();
}

// ---------------------------------------------------------------------------
// 8. Links Curtos de Entrega & Recebimento (/s/:code)
// ---------------------------------------------------------------------------
const SHARE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function generateShareCode(len = 8) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += SHARE_ALPHABET[bytes[i] % SHARE_ALPHABET.length];
  }
  return out;
}

function loadSharesStore() {
  try {
    if (fs.existsSync(config.sharesFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(config.sharesFilePath, 'utf8'));
      if (Array.isArray(parsed.shares)) return parsed.shares;
    }
  } catch (err) {
    console.warn('[Garage Drive] Erro ao ler shares.json:', err.message);
  }
  return [];
}

let sharesMemory = loadSharesStore();

function saveSharesStore() {
  try {
    const tmp = `${config.sharesFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ shares: sharesMemory }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, config.sharesFilePath);
  } catch (err) {
    console.error('[Garage Drive] Falha ao persistir shares.json:', err.message);
  }
}

function computeShareExpiresAt(expiresIn) {
  if (!expiresIn || expiresIn === 'never' || expiresIn === '0') return null;
  const presets = {
    '1h': 3600,
    '24h': 86400,
    '7d': 7 * 86400,
    '30d': 30 * 86400,
  };
  const sec = presets[String(expiresIn)] || Number(expiresIn);
  if (!sec || Number.isNaN(sec) || sec <= 0) return null;
  return new Date(Date.now() + sec * 1000).toISOString();
}

function isShareExpired(share) {
  if (!share.expiresAt) return false;
  return Date.now() > Date.parse(share.expiresAt);
}

function getBaseOrigin(req) {
  if (config.publicDriveUrl) return config.publicDriveUrl;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `${config.host}:${config.port}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function sanitizeUploadRelPath(raw) {
  const cleaned = String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..');
  return cleaned.join('/');
}

async function resolveShareObjects(share) {
  if (share.kind === 'file') {
    const list = await listObjectsInBucket(share.bucket, share.key);
    const exact = list.find((o) => o.key === share.key && !o.isFolderMarker);
    return exact ? [exact] : [];
  }
  if (share.kind === 'folder' || share.kind === 'drop') {
    const prefix = share.prefix || '';
    const list = await listObjectsInBucket(share.bucket, prefix);
    return list.filter((o) => !o.isFolderMarker && o.key.startsWith(prefix));
  }
  if (share.kind === 'collection' && Array.isArray(share.items)) {
    const byBucket = new Map();
    for (const it of share.items) {
      if (!it?.bucket || !it?.key) continue;
      if (!byBucket.has(it.bucket)) byBucket.set(it.bucket, new Set());
      byBucket.get(it.bucket).add(it.key);
    }
    const found = [];
    for (const [bName, keySet] of byBucket.entries()) {
      const bObjs = await listAllObjectsInBucket(bName).catch(() => []);
      for (const o of bObjs) {
        if (!o.isFolderMarker && keySet.has(o.key)) found.push(o);
      }
    }
    return found;
  }
  return [];
}

function isObjectAllowedByShare(share, bucket, key) {
  if (!bucket || !key || key.includes('..')) return false;
  if (share.kind === 'file') {
    return share.bucket === bucket && share.key === key;
  }
  if (share.kind === 'folder' || share.kind === 'drop') {
    const prefix = share.prefix || '';
    return share.bucket === bucket && key.startsWith(prefix);
  }
  if (share.kind === 'collection' && Array.isArray(share.items)) {
    return share.items.some((it) => it.bucket === bucket && it.key === key);
  }
  return false;
}

// ---------------------------------------------------------------------------
// 8B. Modo Review & Aprovação estilo Frame.io (Timestamps + Selos + Briefing IA)
// ---------------------------------------------------------------------------
const VALID_REVIEW_STATUSES = new Set(['none', 'pending', 'changes', 'approved']);

function reviewObjectKey(bucket, key) {
  return `${bucket}::${key}`;
}

function loadReviewsStore() {
  try {
    if (fs.existsSync(config.reviewsFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(config.reviewsFilePath, 'utf8'));
      if (parsed && typeof parsed.reviews === 'object' && parsed.reviews !== null) {
        return parsed.reviews;
      }
    }
  } catch (err) {
    console.warn('[Garage Drive] Erro ao ler reviews.json:', err.message);
  }
  return {};
}

const reviewsMemory = loadReviewsStore();

function saveReviewsStore() {
  try {
    const tmp = `${config.reviewsFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ reviews: reviewsMemory }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, config.reviewsFilePath);
  } catch (err) {
    console.error('[Garage Drive] Falha ao persistir reviews.json:', err.message);
  }
}

function getFileReview(bucket, key) {
  const rk = reviewObjectKey(bucket, key);
  const rec = reviewsMemory[rk];
  if (!rec) {
    return {
      status: 'none',
      updatedAt: null,
      updatedBy: '',
      commentsCount: 0,
      openCommentsCount: 0,
      comments: [],
    };
  }
  const comments = Array.isArray(rec.comments) ? rec.comments : [];
  return {
    status: VALID_REVIEW_STATUSES.has(rec.status) ? rec.status : 'none',
    updatedAt: rec.updatedAt || null,
    updatedBy: rec.updatedBy || '',
    commentsCount: comments.length,
    openCommentsCount: comments.filter((c) => !c.resolved).length,
    comments,
  };
}

function setFileReviewStatus(bucket, key, status, author = '') {
  const cleanStatus = VALID_REVIEW_STATUSES.has(status) ? status : 'pending';
  const rk = reviewObjectKey(bucket, key);
  const existing = reviewsMemory[rk] || { status: 'none', comments: [] };
  existing.status = cleanStatus;
  existing.updatedAt = new Date().toISOString();
  existing.updatedBy = String(author || '').trim().slice(0, 60);
  if (existing.status === 'none' && (!existing.comments || existing.comments.length === 0)) {
    delete reviewsMemory[rk];
  } else {
    reviewsMemory[rk] = existing;
  }
  saveReviewsStore();
  return getFileReview(bucket, key);
}

function addFileReviewComment(bucket, key, { author, text, timestampSec }) {
  const cleanText = String(text || '').trim().slice(0, 1500);
  if (!cleanText) throw new Error('Digite um comentário antes de enviar.');
  const cleanAuthor = String(author || 'Revisor').trim().slice(0, 60) || 'Revisor';
  const ts =
    timestampSec !== null && timestampSec !== undefined && timestampSec !== '' && !Number.isNaN(Number(timestampSec)) && Number(timestampSec) >= 0
      ? Math.round(Number(timestampSec) * 10) / 10
      : null;

  const rk = reviewObjectKey(bucket, key);
  const existing = reviewsMemory[rk] || { status: 'pending', updatedAt: null, updatedBy: '', comments: [] };
  if (!Array.isArray(existing.comments)) existing.comments = [];
  if (existing.comments.length >= 250) {
    throw new Error('Limite máximo de comentários atingido para este arquivo.');
  }

  const comment = {
    id: `c_${generateShareCode(8)}`,
    author: cleanAuthor,
    text: cleanText,
    timestampSec: ts,
    resolved: false,
    createdAt: new Date().toISOString(),
  };
  existing.comments.push(comment);
  // Ordena comentários com timestamp pela posição no vídeo, mantendo gerais ao final por ordem cronológica
  existing.comments.sort((a, b) => {
    if (a.timestampSec !== null && b.timestampSec !== null) return a.timestampSec - b.timestampSec;
    if (a.timestampSec !== null) return -1;
    if (b.timestampSec !== null) return 1;
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });
  if (existing.status === 'none') existing.status = 'pending';
  existing.updatedAt = comment.createdAt;
  existing.updatedBy = cleanAuthor;

  reviewsMemory[rk] = existing;
  saveReviewsStore();
  return { comment, review: getFileReview(bucket, key) };
}

function toggleFileReviewCommentResolved(bucket, key, commentId, resolved) {
  const rk = reviewObjectKey(bucket, key);
  const existing = reviewsMemory[rk];
  if (!existing || !Array.isArray(existing.comments)) throw new Error('Comentário não encontrado.');
  const target = existing.comments.find((c) => c.id === commentId);
  if (!target) throw new Error('Comentário não encontrado.');
  target.resolved = Boolean(resolved);
  existing.updatedAt = new Date().toISOString();
  saveReviewsStore();
  return getFileReview(bucket, key);
}

function deleteFileReviewComment(bucket, key, commentId) {
  const rk = reviewObjectKey(bucket, key);
  const existing = reviewsMemory[rk];
  if (!existing || !Array.isArray(existing.comments)) return getFileReview(bucket, key);
  existing.comments = existing.comments.filter((c) => c.id !== commentId);
  if (existing.status === 'none' && existing.comments.length === 0) {
    delete reviewsMemory[rk];
  }
  saveReviewsStore();
  return getFileReview(bucket, key);
}

function migrateReviewKey(oldBucket, oldKey, newBucket, newKey) {
  const oldRk = reviewObjectKey(oldBucket, oldKey);
  const newRk = reviewObjectKey(newBucket, newKey);
  if (oldRk === newRk || !reviewsMemory[oldRk]) return;
  reviewsMemory[newRk] = reviewsMemory[oldRk];
  delete reviewsMemory[oldRk];
  saveReviewsStore();
}

function formatSecondsToMmSs(sec) {
  if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return null;
  const total = Math.max(0, Math.floor(Number(sec)));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function buildReviewBriefingMarkdown(items, contextTitle = 'Entregas em Revisão') {
  const statusLabels = {
    changes: 'PEDIR AJUSTE',
    pending: 'EM REVISÃO',
    approved: 'APROVADO',
    none: 'SEM STATUS',
  };

  const actionable = [];
  const approvedList = [];
  let totalOpenComments = 0;

  for (const it of items) {
    if (!it?.bucket || !it?.key) continue;
    const rev = getFileReview(it.bucket, it.key);
    const openComments = rev.comments.filter((c) => !c.resolved);
    if (rev.status === 'approved' && openComments.length === 0) {
      approvedList.push({ bucket: it.bucket, key: it.key });
      continue;
    }
    if (rev.status === 'changes' || openComments.length > 0) {
      totalOpenComments += openComments.length;
      actionable.push({ bucket: it.bucket, key: it.key, rev, openComments });
    }
  }

  const lines = [
    `# Briefing de Revisão & Ajustes — ${contextTitle}`,
    ``,
    `- **Arquivos que precisam de ajuste:** ${actionable.length}`,
    `- **Comentários pendentes:** ${totalOpenComments}`,
    `- **Arquivos já aprovados:** ${approvedList.length}`,
    ``,
  ];

  if (actionable.length === 0) {
    lines.push(`Nenhum ajuste pendente encontrado nos arquivos selecionados.`);
  } else {
    lines.push(`## Itens para Ajustar`);
    lines.push(``);
    actionable.forEach((entry, idx) => {
      const fileName = entry.key.split('/').pop() || entry.key;
      lines.push(`### ${idx + 1}. ${fileName} [${statusLabels[entry.rev.status] || entry.rev.status}]`);
      lines.push(`- **Caminho S3:** \`s3://${entry.bucket}/${entry.key}\``);
      if (entry.rev.updatedBy) {
        lines.push(`- **Última avaliação por:** ${entry.rev.updatedBy}`);
      }
      if (entry.openComments.length === 0) {
        lines.push(`- **Ação:** Marcado como "Pedir Ajuste" (sem comentários detalhados).`);
      } else {
        lines.push(`- **Ajustes solicitados (em ordem de tempo):**`);
        for (const c of entry.openComments) {
          const tsTag = c.timestampSec !== null ? `[${formatSecondsToMmSs(c.timestampSec)}] ` : `[Geral] `;
          lines.push(`  - ${tsTag}${c.text} *(por ${c.author})*`);
        }
      }
      lines.push(``);
    });
  }

  if (approvedList.length > 0) {
    lines.push(`## Já Aprovados (não alterar)`);
    for (const ap of approvedList) {
      lines.push(`- ✅ \`s3://${ap.bucket}/${ap.key}\``);
    }
    lines.push(``);
  }

  return {
    markdown: lines.join('\n'),
    filesWithFeedback: actionable.length,
    approvedCount: approvedList.length,
    totalOpenComments,
  };
}

// ---------------------------------------------------------------------------
// 9. Inspetor de Arquivos Compactados (.zip via HTTP Range & .tar.zst/.tar.gz via Stream)
// ---------------------------------------------------------------------------
function detectArchiveFormat(key) {
  const lower = String(key || '').toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.zst') || lower.endsWith('.tzst')) return 'tar.zst';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) return 'tar.bz2';
  if (lower.endsWith('.tar')) return 'tar';
  return null;
}

function tarCompressionArgs(format) {
  switch (format) {
    case 'tar.zst':
      return ['--zstd'];
    case 'tar.gz':
      return ['-z'];
    case 'tar.xz':
      return ['-J'];
    case 'tar.bz2':
      return ['-j'];
    default:
      return [];
  }
}

async function inspectZipViaRange(bucket, key) {
  const headRes = await s3Request({ method: 'HEAD', bucket, key });
  if (headRes.status >= 400) throw parseS3Error(headRes);
  const totalSize = Number(headRes.headers['content-length'] || 0);
  if (totalSize < 22) throw new Error('Arquivo ZIP vazio ou inválido.');

  const tailLen = Math.min(totalSize, 131072);
  const tailStart = totalSize - tailLen;
  const tailRes = await s3Request({
    method: 'GET',
    bucket,
    key,
    headers: { range: `bytes=${tailStart}-${totalSize - 1}` },
  });
  if (tailRes.status >= 400) throw parseS3Error(tailRes);
  const tail = tailRes.body;

  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) throw new Error('Diretório central do ZIP não encontrado.');

  let cdSize = tail.readUInt32LE(eocdPos + 12);
  let cdOffset = tail.readUInt32LE(eocdPos + 16);

  // Suporte ZIP64 EOCD Locator (20 bytes antes do EOCD)
  if ((cdOffset === 0xffffffff || cdSize === 0xffffffff) && eocdPos >= 20 && tail.readUInt32LE(eocdPos - 20) === 0x07064b50) {
    const zip64EocdOffset = Number(tail.readBigUInt64LE(eocdPos - 12));
    const z64Res = await s3Request({
      method: 'GET',
      bucket,
      key,
      headers: { range: `bytes=${zip64EocdOffset}-${zip64EocdOffset + 55}` },
    });
    if (z64Res.status < 400 && z64Res.body.length >= 56 && z64Res.body.readUInt32LE(0) === 0x06064b50) {
      cdSize = Number(z64Res.body.readBigUInt64LE(40));
      cdOffset = Number(z64Res.body.readBigUInt64LE(48));
    }
  }

  let cdBuf;
  if (cdOffset >= tailStart && cdOffset + cdSize <= totalSize) {
    cdBuf = tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize);
  } else {
    const cdRes = await s3Request({
      method: 'GET',
      bucket,
      key,
      headers: { range: `bytes=${cdOffset}-${cdOffset + cdSize - 1}` },
    });
    if (cdRes.status >= 400) throw parseS3Error(cdRes);
    cdBuf = cdRes.body;
  }

  const entries = [];
  let totalUncompressedBytes = 0;
  let totalFiles = 0;
  let ptr = 0;

  while (ptr + 46 <= cdBuf.length) {
    if (cdBuf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = cdBuf.readUInt16LE(ptr + 10);
    let compSize = cdBuf.readUInt32LE(ptr + 20);
    let uncompSize = cdBuf.readUInt32LE(ptr + 24);
    const nameLen = cdBuf.readUInt16LE(ptr + 28);
    const extraLen = cdBuf.readUInt16LE(ptr + 30);
    const commentLen = cdBuf.readUInt16LE(ptr + 32);
    let localOffset = cdBuf.readUInt32LE(ptr + 42);

    const name = cdBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    const extraBuf = cdBuf.subarray(ptr + 46 + nameLen, ptr + 46 + nameLen + extraLen);

    // Parse campo extra ZIP64 (0x0001) quando aplicável
    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      let ep = 0;
      while (ep + 4 <= extraBuf.length) {
        const headerId = extraBuf.readUInt16LE(ep);
        const dataSize = extraBuf.readUInt16LE(ep + 2);
        if (headerId === 0x0001) {
          let zp = ep + 4;
          if (uncompSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            uncompSize = Number(extraBuf.readBigUInt64LE(zp));
            zp += 8;
          }
          if (compSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            compSize = Number(extraBuf.readBigUInt64LE(zp));
            zp += 8;
          }
          if (localOffset === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            localOffset = Number(extraBuf.readBigUInt64LE(zp));
          }
          break;
        }
        ep += 4 + dataSize;
      }
    }

    const isDir = name.endsWith('/');
    if (!isDir) {
      totalFiles += 1;
      totalUncompressedBytes += uncompSize;
      if (entries.length < 3000) {
        entries.push({
          path: name,
          size: uncompSize,
          compressedSize: compSize,
          method,
          offset: localOffset,
        });
      }
    }
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  return {
    format: 'zip',
    totalFiles,
    totalUncompressedBytes,
    truncated: totalFiles > entries.length,
    entries,
  };
}

async function extractZipSingleEntry(res, bucket, key, entryPath) {
  const info = await inspectZipViaRange(bucket, key);
  const target = info.entries.find((e) => e.path === entryPath);
  if (!target) {
    sendJson(res, 404, { error: 'Arquivo não encontrado dentro deste ZIP.' });
    return;
  }
  if (target.method !== 0 && target.method !== 8) {
    sendJson(res, 400, { error: `Método de compressão ZIP (${target.method}) não suportado para extração direta.` });
    return;
  }

  const hdrRes = await s3Request({
    method: 'GET',
    bucket,
    key,
    headers: { range: `bytes=${target.offset}-${target.offset + 29}` },
  });
  if (hdrRes.status >= 400 || hdrRes.body.length < 30 || hdrRes.body.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Cabeçalho local do ZIP inválido.');
  }

  const lfhNameLen = hdrRes.body.readUInt16LE(26);
  const lfhExtraLen = hdrRes.body.readUInt16LE(28);
  const dataStart = target.offset + 30 + lfhNameLen + lfhExtraLen;
  const filename = path.posix.basename(entryPath).replace(/["\\]/g, '_') || 'extraido.bin';

  if (target.compressedSize === 0) {
    res.writeHead(200, {
      'Content-Type': guessMimeType(filename),
      'Content-Length': '0',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    });
    res.end();
    return;
  }

  const dataEnd = dataStart + target.compressedSize - 1;
  const upstream = await s3Request({
    method: 'GET',
    bucket,
    key,
    headers: { range: `bytes=${dataStart}-${dataEnd}` },
    rawStream: true,
  });
  if (upstream.status >= 400) {
    upstream.stream.resume();
    throw new Error(`Falha ao ler intervalo do S3 (${upstream.status}).`);
  }

  res.writeHead(200, {
    'Content-Type': guessMimeType(filename),
    'Content-Length': String(target.size),
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': 'no-store',
  });

  if (target.method === 0) {
    upstream.stream.pipe(res);
  } else {
    const inflater = zlib.createInflateRaw();
    inflater.on('error', () => res.destroy());
    upstream.stream.pipe(inflater).pipe(res);
  }
}

async function inspectTarViaStream(bucket, key, format) {
  const upstream = await s3Request({ method: 'GET', bucket, key, rawStream: true });
  if (upstream.status >= 400) {
    upstream.stream.resume();
    throw new Error(`Falha ao ler arquivo tar do S3 (${upstream.status}).`);
  }

  const args = [...tarCompressionArgs(format), '-tvf', '-'];
  return new Promise((resolve, reject) => {
    const proc = spawn(TAR_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const entries = [];
    let totalFiles = 0;
    let totalUncompressedBytes = 0;
    let remainder = '';
    let stderrText = '';

    proc.stdin.on('error', () => {});
    upstream.stream.pipe(proc.stdin);

    proc.stderr.on('data', (d) => {
      if (stderrText.length < 4096) stderrText += d.toString('utf8');
    });

    const parseLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('d') || trimmed.startsWith('l')) return;
      // Suporta formato GNU tar (-tv: perms owner/group size YYYY-MM-DD HH:MM path)
      // e BSD tar (macOS: perms links owner group size Mon DD HH:MM path)
      const gnuMatch = trimmed.match(/^\S+\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/);
      const bsdMatch = !gnuMatch ? trimmed.match(/^\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+[\d:]+\s+(.+)$/) : null;
      const m = gnuMatch || bsdMatch;
      if (!m) return;
      const size = Number(m[1] || 0);
      const entryPath = m[2].replace(/^\.\//, '');
      if (!entryPath || entryPath.endsWith('/')) return;
      totalFiles += 1;
      totalUncompressedBytes += size;
      if (entries.length < 3000) {
        entries.push({ path: entryPath, size });
      }
    };

    proc.stdout.on('data', (chunk) => {
      const text = remainder + chunk.toString('utf8');
      const lines = text.split(/\r?\n/);
      remainder = lines.pop() || '';
      for (const l of lines) parseLine(l);
    });

    proc.on('error', (err) => {
      upstream.stream.destroy();
      reject(err);
    });

    proc.on('close', (code) => {
      if (remainder) parseLine(remainder);
      if (code !== 0 && totalFiles === 0) {
        reject(new Error(`Falha ao inspecionar arquivo (${format}): ${stderrText.trim() || `código ${code}`}`));
        return;
      }
      resolve({
        format,
        totalFiles,
        totalUncompressedBytes,
        truncated: totalFiles > entries.length,
        entries,
      });
    });
  });
}

async function getArchiveListingCached(bucket, key, etag = '') {
  const format = detectArchiveFormat(key);
  if (!format) throw new Error('Formato não suportado para inspeção. Use .zip, .tar.zst, .tar.gz ou .tar.');

  const cacheKey = sha256Hex(`archive-v1\0${bucket}\0${key}\0${etag}`);
  const cacheFile = path.join(config.thumbCacheDir, `archive-${cacheKey}.json`);
  if (fs.existsSync(cacheFile)) {
    try {
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      // recria se inválido
    }
  }

  const listing = format === 'zip' ? await inspectZipViaRange(bucket, key) : await inspectTarViaStream(bucket, key, format);
  try {
    fs.writeFileSync(cacheFile, JSON.stringify(listing));
  } catch {
    // cache opcional
  }
  return listing;
}

async function extractTarSingleEntry(res, bucket, key, format, entryPath) {
  const upstream = await s3Request({ method: 'GET', bucket, key, rawStream: true });
  if (upstream.status >= 400) {
    upstream.stream.resume();
    sendJson(res, upstream.status, { error: `Falha ao abrir arquivo no S3 (${upstream.status}).` });
    return;
  }

  const fastStopArgs = process.platform === 'linux' ? ['--occurrence=1'] : process.platform === 'darwin' ? ['-q'] : [];
  // Tenta extrair tanto path exato quanto ./path (muitos tars são criados com prefixo ./)
  const cleanEntry = entryPath.replace(/^\.\//, '');
  const args = [...tarCompressionArgs(format), ...fastStopArgs, '-xOf', '-', '--', cleanEntry];
  const filename = path.posix.basename(cleanEntry).replace(/["\\]/g, '_') || 'extraido.bin';

  const proc = spawn(TAR_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let headersSent = false;
  let stderrMsg = '';

  proc.stdin.on('error', () => {});
  upstream.stream.pipe(proc.stdin);

  proc.stderr.on('data', (c) => {
    if (stderrMsg.length < 2048) stderrMsg += c.toString('utf8');
  });

  proc.stdout.on('data', (chunk) => {
    if (!headersSent) {
      headersSent = true;
      res.writeHead(200, {
        'Content-Type': guessMimeType(filename),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Cache-Control': 'no-store',
      });
    }
    res.write(chunk);
  });

  proc.on('close', (code) => {
    upstream.stream.destroy();
    if (!headersSent) {
      if (code === 0) {
        res.writeHead(200, {
          'Content-Type': guessMimeType(filename),
          'Content-Length': '0',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        });
        res.end();
      } else {
        sendJson(res, 404, { error: `Não foi possível extrair "${cleanEntry}": ${stderrMsg.trim() || 'item não encontrado'}` });
      }
      return;
    }
    res.end();
  });
}

// ---------------------------------------------------------------------------
// 10. Overview Builder
// ---------------------------------------------------------------------------
function decorateOverviewWithReviews(baseData) {
  let approved = 0;
  let changes = 0;
  let openComments = 0;

  const objects = baseData.objects.map((o) => {
    const rev = getFileReview(o.bucket, o.key);
    if (rev.status === 'approved') approved += 1;
    if (rev.status === 'changes') changes += 1;
    openComments += rev.openCommentsCount;
    return {
      ...o,
      reviewStatus: rev.status,
      commentsCount: rev.commentsCount,
      openCommentsCount: rev.openCommentsCount,
    };
  });

  return {
    ...baseData,
    objects,
    sharesCount: sharesMemory.filter((s) => !isShareExpired(s)).length,
    reviewTotals: { approved, changes, openComments },
  };
}

async function buildOverview(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && overviewCache.data && now - overviewCache.ts < OVERVIEW_CACHE_TTL_MS) {
    return decorateOverviewWithReviews(overviewCache.data);
  }

  const buckets = await listBuckets();
  const perBucketResults = await Promise.all(
    buckets.map(async (b) => {
      try {
        const objects = await listAllObjectsInBucket(b.name);
        return { bucket: b, objects, error: null };
      } catch (err) {
        return { bucket: b, objects: [], error: err.message };
      }
    })
  );

  const allObjects = [];
  const folderMarkers = [];
  const bucketStats = [];
  const projectMap = new Map();
  const categoryTotals = { video: 0, image: 0, audio: 0, document: 0, backup: 0, code: 0, other: 0 };

  let totalBytes = 0;
  let totalObjects = 0;

  for (const { bucket, objects, error } of perBucketResults) {
    let bBytes = 0;
    let latestMod = null;
    const realObjects = [];

    for (const o of objects) {
      if (o.isFolderMarker) {
        const cleanPrefix = o.key.endsWith('/.keep') ? o.key.slice(0, -5) : o.key;
        if (cleanPrefix) folderMarkers.push({ bucket: bucket.name, prefix: cleanPrefix });
      } else {
        realObjects.push(o);
      }
    }

    for (const obj of realObjects) {
      bBytes += obj.size;
      if (obj.lastModified && (!latestMod || obj.lastModified > latestMod)) {
        latestMod = obj.lastModified;
      }
      categoryTotals[obj.category] = (categoryTotals[obj.category] || 0) + 1;

      const proj = classifyProject(obj);
      obj.projectId = proj.id;
      obj.projectName = proj.name;
      obj.inspectableArchive = Boolean(detectArchiveFormat(obj.key));
      allObjects.push(obj);

      if (!projectMap.has(proj.id)) {
        projectMap.set(proj.id, {
          ...proj,
          buckets: new Set(),
          prefixes: new Set(),
          objectCount: 0,
          totalBytes: 0,
          latestModified: null,
          categories: {},
        });
      }
      const entry = projectMap.get(proj.id);
      entry.buckets.add(bucket.name);
      const topPrefix = obj.key.includes('/') ? `${bucket.name}/${obj.key.split('/')[0]}/` : `${bucket.name}/`;
      entry.prefixes.add(topPrefix);
      entry.objectCount += 1;
      entry.totalBytes += obj.size;
      entry.categories[obj.category] = (entry.categories[obj.category] || 0) + 1;
      if (obj.lastModified && (!entry.latestModified || obj.lastModified > entry.latestModified)) {
        entry.latestModified = obj.lastModified;
      }
    }

    totalBytes += bBytes;
    totalObjects += realObjects.length;

    bucketStats.push({
      ...bucket,
      objectCount: realObjects.length,
      totalBytes: bBytes,
      latestModified: latestMod,
      error,
    });
  }

  bucketStats.sort((a, b) => b.totalBytes - a.totalBytes);

  const projects = Array.from(projectMap.values())
    .map((p) => ({
      ...p,
      buckets: Array.from(p.buckets),
      prefixes: Array.from(p.prefixes).slice(0, 6),
    }))
    .sort((a, b) => {
      if (a.latestModified && b.latestModified && a.latestModified !== b.latestModified) {
        return b.latestModified.localeCompare(a.latestModified);
      }
      return b.totalBytes - a.totalBytes;
    });

  allObjects.sort((a, b) => (b.lastModified || '').localeCompare(a.lastModified || ''));

  const data = {
    generatedAt: new Date().toISOString(),
    brand: {
      appName: config.appName,
      subtitle: config.brandSubtitle,
      hasCustomLogo: Boolean(config.logoDarkPath && fs.existsSync(config.logoDarkPath)),
    },
    server: {
      endpoint: config.publicEndpoint,
      webUi: config.webUi,
      region: config.region,
      capacityBytes: config.capacityBytes,
      configured: Boolean(config.accessKeyId && config.secretAccessKey),
    },
    totals: {
      buckets: bucketStats.length,
      projects: projects.length,
      objects: totalObjects,
      bytes: totalBytes,
      categories: categoryTotals,
    },
    sharesCount: sharesMemory.filter((s) => !isShareExpired(s)).length,
    buckets: bucketStats,
    projects,
    objects: allObjects,
    folderMarkers,
  };

  overviewCache = { ts: now, data };
  return decorateOverviewWithReviews(data);
}

async function readStreamBuffer(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function uploadSingleStreamToS3(req, bucket, key, contentType) {
  const body = await readStreamBuffer(req);
  const sha256 = sha256Hex(body);
  const putRes = await s3Request({
    method: 'PUT',
    bucket,
    key,
    headers: { 'content-type': contentType || guessMimeType(key) },
    body,
  });
  if (putRes.status >= 400) throw parseS3Error(putRes);
  const etag = (putRes.headers.etag || '').replace(/^"|"$/g, '');
  return { size: body.length, sha256, etag, multipart: false };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonOrFormPayload(req) {
  const buf = await readStreamBuffer(req);
  if (buf.length === 0) return {};
  const raw = buf.toString('utf8');
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(raw);
    const payload = params.get('payload');
    return payload ? JSON.parse(payload) : Object.fromEntries(params.entries());
  }
  return JSON.parse(raw);
}

async function readJsonBody(req) {
  const buf = await readStreamBuffer(req);
  if (buf.length === 0) return {};
  return JSON.parse(buf.toString('utf8'));
}

function isValidBucketName(name) {
  return /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name);
}

function resolveLogoAsset() {
  if (config.logoDarkPath && fs.existsSync(config.logoDarkPath)) {
    const ext = path.extname(config.logoDarkPath).toLowerCase();
    const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.webp' ? 'image/webp' : 'image/png';
    return { file: config.logoDarkPath, mime };
  }
  return { file: path.join(__dirname, 'assets', 'logo-dark.svg'), mime: 'image/svg+xml' };
}

async function streamS3ObjectHttp(req, res, bucket, key, download = false) {
  const forwardHeaders = {};
  if (req.headers.range) forwardHeaders.range = req.headers.range;

  const upstream = await s3Request({
    method: 'GET',
    bucket,
    key,
    headers: forwardHeaders,
    rawStream: true,
  });

  const outHeaders = {
    'Content-Type':
      upstream.headers['content-type'] && upstream.headers['content-type'] !== 'application/octet-stream'
        ? upstream.headers['content-type']
        : guessMimeType(key),
    'Accept-Ranges': upstream.headers['accept-ranges'] || 'bytes',
  };
  if (upstream.headers['content-length']) outHeaders['Content-Length'] = upstream.headers['content-length'];
  if (upstream.headers['content-range']) outHeaders['Content-Range'] = upstream.headers['content-range'];
  if (upstream.headers['etag']) outHeaders['ETag'] = upstream.headers['etag'];
  if (download) {
    const filename = path.posix.basename(key).replace(/["\\]/g, '_');
    outHeaders['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
  } else {
    outHeaders['Content-Disposition'] = 'inline';
  }

  res.writeHead(upstream.status, outHeaders);
  upstream.stream.pipe(res);
}

const STATIC_FILES = {
  '/': { file: path.join(__dirname, 'index.html'), mime: 'text/html; charset=utf-8' },
  '/index.html': { file: path.join(__dirname, 'index.html'), mime: 'text/html; charset=utf-8' },
  '/share.html': { file: path.join(__dirname, 'share.html'), mime: 'text/html; charset=utf-8' },
  '/css/styles.css': { file: path.join(__dirname, 'css', 'styles.css'), mime: 'text/css; charset=utf-8' },
  '/js/format.js': { file: path.join(__dirname, 'js', 'format.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/api.js': { file: path.join(__dirname, 'js', 'api.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/ui.js': { file: path.join(__dirname, 'js', 'ui.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/tour.js': { file: path.join(__dirname, 'js', 'tour.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/app.js': { file: path.join(__dirname, 'js', 'app.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/share.js': { file: path.join(__dirname, 'js', 'share.js'), mime: 'application/javascript; charset=utf-8' },
  '/css/login.css': { file: path.join(__dirname, 'css', 'login.css'), mime: 'text/css; charset=utf-8' },
  '/js/login.js': { file: path.join(__dirname, 'js', 'login.js'), mime: 'application/javascript; charset=utf-8' },
};

// Arquivos liberados sem sessão (tela de login e página pública de links /s/)
const PUBLIC_STATIC = new Set(['/share.html', '/css/styles.css', '/js/format.js', '/js/share.js', '/css/login.css', '/js/login.js']);

function serveStaticFile(res, target) {
  if (!fs.existsSync(target.file)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': target.mime, 'Cache-Control': 'no-cache' });
  fs.createReadStream(target.file).pipe(res);
}

function sanitizeNextPath(raw) {
  const p = String(raw || '/');
  return p.startsWith('/') && !p.startsWith('//') && !p.startsWith('/login') ? p : '/';
}

// Rotas de autenticação e administração de contas (/api/auth/*, /api/admin/*, /api/users, /api/grants)
async function handleAccountRoutes(req, res, pathname, user, urlObj) {
  if (pathname.startsWith('/api/auth/google/')) {
    await handleGoogleOAuthRoutes(req, res, pathname, user, urlObj);
    if (!res.headersSent) sendJson(res, 404, { error: 'Rota não encontrada.' });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (isLoginThrottled(req, username)) {
      sendJson(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos e tente de novo.' });
      return true;
    }
    const found = findUserByLogin(username);
    const ok = found && verifyPassword(password, found.passwordHash);
    if (!ok) {
      registerLoginFailure(req, username);
      sendJson(res, 401, { error: 'Usuário ou senha incorretos.' });
      return true;
    }
    if (found.status === 'pending') {
      sendJson(res, 403, { error: 'Seu cadastro está aguardando aprovação do administrador.' });
      return true;
    }
    if (found.status !== 'active') {
      sendJson(res, 403, { error: 'Esta conta está desativada. Fale com o administrador.' });
      return true;
    }
    loginFailures.delete(`${clientIp(req)}|${username}`);
    found.lastLoginAt = new Date().toISOString();
    saveUsersStore();
    createSession(req, res, found);
    sendJson(res, 200, { ok: true, user: publicUserView(found), next: sanitizeNextPath(body.next) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/auth/signup') {
    if (config.signupMode === 'closed') {
      sendJson(res, 403, { error: 'O cadastro público está desativado. Peça um acesso ao administrador.' });
      return true;
    }
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const name = String(body.name || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().slice(0, 120);
    if (isLoginThrottled(req, 'signup')) {
      sendJson(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
      return true;
    }
    if (!USERNAME_RE.test(username)) {
      sendJson(res, 400, { error: 'Usuário inválido. Use 3 a 32 letras minúsculas, números, ponto, hífen ou _.' });
      return true;
    }
    if (!name) {
      sendJson(res, 400, { error: 'Informe seu nome.' });
      return true;
    }
    const pwErr = validatePasswordStrength(body.password);
    if (pwErr) {
      sendJson(res, 400, { error: pwErr });
      return true;
    }
    if (findUser(username)) {
      registerLoginFailure(req, 'signup');
      sendJson(res, 409, { error: 'Este usuário já existe. Escolha outro.' });
      return true;
    }
    if (isEmailTaken(email)) {
      registerLoginFailure(req, 'signup');
      sendJson(res, 409, { error: 'Já existe uma conta com este e-mail.' });
      return true;
    }
    const status = config.signupMode === 'open' ? 'active' : 'pending';
    const created = {
      username,
      name,
      email,
      role: 'user',
      status,
      passwordHash: hashPassword(body.password),
      createdAt: new Date().toISOString(),
    };
    usersMemory.push(created);
    saveUsersStore();
    if (status === 'pending') notifyAdmins({ title: 'Novo cadastro aguardando aprovação', body: `${created.name} (@${created.username})` });
    if (status === 'active') {
      await ensureUserHome(created);
      createSession(req, res, created);
    }
    sendJson(res, 201, { ok: true, status, user: publicUserView(created) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    destroySession(req, res);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (!pathname.startsWith('/api/auth/') && !pathname.startsWith('/api/admin/') && pathname !== '/api/users' && !pathname.startsWith('/api/grants')) {
    return false;
  }
  if (!user) {
    sendJson(res, 401, { error: 'Sessão expirada. Faça login novamente.' });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/auth/me') {
    sendJson(res, 200, { ok: true, user: publicUserView(user), signupMode: config.signupMode, integrations: getIntegrationsForUser(user) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/auth/password') {
    const body = await readJsonBody(req);
    // Conta criada pelo Google ainda sem senha: define a primeira sem pedir a atual
    if (user.passwordHash && !verifyPassword(String(body.currentPassword || ''), user.passwordHash)) {
      sendJson(res, 400, { error: 'Senha atual incorreta.' });
      return true;
    }
    const pwErr = validatePasswordStrength(body.newPassword);
    if (pwErr) {
      sendJson(res, 400, { error: pwErr });
      return true;
    }
    user.passwordHash = hashPassword(body.newPassword);
    saveUsersStore();
    sendJson(res, 200, { ok: true });
    return true;
  }

  // Diretório de pessoas (para escolher com quem compartilhar uma pasta)
  if (req.method === 'GET' && pathname === '/api/users') {
    const people = usersMemory
      .filter((u) => u.status === 'active' && u.username !== user.username)
      .map((u) => ({ username: u.username, name: u.name || u.username, role: u.role }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    sendJson(res, 200, { ok: true, users: people });
    return true;
  }

  // Compartilhamento interno de pastas entre usuários
  if (req.method === 'GET' && pathname === '/api/grants') {
    const visible = user.role === 'admin' ? grantsMemory : grantsMemory.filter((g) => g.owner === user.username || g.grantee === user.username);
    sendJson(res, 200, {
      ok: true,
      grants: visible.map((g) => ({
        ...g,
        ownerName: findUser(g.owner)?.name || g.owner,
        granteeName: findUser(g.grantee)?.name || g.grantee,
      })),
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/grants') {
    const body = await readJsonBody(req);
    const bucket = String(body.bucket || '').trim();
    const fileKey = String(body.key || '').trim().replace(/^\/+/, '');
    let prefix = fileKey || String(body.prefix || '').trim().replace(/^\/+/, '');
    if (!fileKey && prefix && !prefix.endsWith('/')) prefix += '/';
    const kind = fileKey ? 'file' : prefix ? 'folder' : 'bucket';
    const permission = body.permission === 'write' ? 'write' : 'read';
    const grantees = (Array.isArray(body.grantees) ? body.grantees : [body.grantee])
      .map((g) => String(g || '').trim().toLowerCase())
      .filter(Boolean);
    if (!isValidBucketName(bucket) || !isSafeKey(prefix) || (kind === 'file' && fileKey.endsWith('/'))) {
      sendJson(res, 400, { error: 'Arquivo ou pasta inválido.' });
      return true;
    }
    // Usuário comum só compartilha o que está no próprio espaço (não pode repassar o que recebeu); bucket inteiro só o admin
    const ownHome = getUserHome(user);
    const ownsTarget = user.role === 'admin' || (bucket === ownHome.bucket && prefix.startsWith(ownHome.prefix));
    if (!ownsTarget) {
      sendJson(res, 403, { error: 'Você só pode compartilhar arquivos e pastas do seu próprio espaço.' });
      return true;
    }
    if (kind === 'bucket' && user.role !== 'admin') {
      sendJson(res, 403, { error: 'Só o administrador compartilha um bucket inteiro.' });
      return true;
    }
    if (grantees.length === 0) {
      sendJson(res, 400, { error: 'Escolha ao menos uma pessoa.' });
      return true;
    }
    const created = [];
    for (const username of grantees) {
      const target = findUser(username);
      if (!target || target.status !== 'active' || target.username === user.username) continue;
      const existing = grantsMemory.find((g) => g.bucket === bucket && g.prefix === prefix && grantKind(g) === kind && g.grantee === target.username);
      if (existing) {
        existing.permission = permission;
        created.push(existing);
        continue;
      }
      const grant = {
        id: crypto.randomBytes(8).toString('hex'),
        bucket,
        prefix,
        kind,
        owner: user.username,
        grantee: target.username,
        permission,
        createdAt: new Date().toISOString(),
      };
      grantsMemory.push(grant);
      const what = { file: 'um arquivo', folder: 'uma pasta', bucket: 'um bucket inteiro' }[kind];
      const label = kind === 'file' ? fileKey.split('/').pop() : kind === 'bucket' ? grant.bucket : grant.prefix.replace(/\/+$/, '').split('/').pop();
      notifyUser(grant.grantee, {
        title: `${user.name || user.username} compartilhou ${what} com você`,
        body: `${label} • ${grant.permission === 'write' ? 'pode editar' : 'somente leitura'}`,
        path: kind === 'file' ? fileDeepLink(grant.bucket, fileKey) : `/#bucket=${encodeURIComponent(grant.bucket)}&prefix=${encodeURIComponent(grant.prefix)}`,
        file: kind === 'file' ? { bucket: grant.bucket, key: fileKey } : null,
        ctaLabel: { file: 'Abrir arquivo', folder: 'Abrir pasta', bucket: 'Abrir bucket' }[kind],
        details: [
          ['Compartilhado por', user.name || user.username],
          ['Permissão', grant.permission === 'write' ? 'Pode editar e enviar' : 'Pode ver e baixar'],
        ],
      });
      created.push(grant);
    }
    if (created.length === 0) {
      sendJson(res, 400, { error: 'Nenhuma pessoa válida selecionada.' });
      return true;
    }
    saveGrantsStore();
    sendJson(res, 201, { ok: true, grants: created });
    return true;
  }

  const grantMatch = pathname.match(/^\/api\/grants\/([a-f0-9]{16})$/);
  if (grantMatch && req.method === 'DELETE') {
    const grant = grantsMemory.find((g) => g.id === grantMatch[1]);
    if (!grant) {
      sendJson(res, 404, { error: 'Compartilhamento não encontrado.' });
      return true;
    }
    // Dono revoga; quem recebeu pode sair da pasta; admin pode tudo
    if (user.role !== 'admin' && grant.owner !== user.username && grant.grantee !== user.username) {
      denyAccess(res);
      return true;
    }
    grantsMemory = grantsMemory.filter((g) => g.id !== grant.id);
    saveGrantsStore();
    sendJson(res, 200, { ok: true });
    return true;
  }

  // Painel de usuários (somente admin)
  if (pathname === '/api/admin/users' || pathname.startsWith('/api/admin/users/')) {
    if (!requireAdmin(user, res)) return true;

    if (req.method === 'GET' && pathname === '/api/admin/users') {
      const list = usersMemory
        .map((u) => ({
          ...publicUserView(u),
          sharedWith: grantsMemory.filter((g) => g.grantee === u.username).length,
        }))
        .sort((a, b) => (a.status === 'pending' ? -1 : 0) - (b.status === 'pending' ? -1 : 0) || a.name.localeCompare(b.name, 'pt-BR'));
      sendJson(res, 200, { ok: true, users: list, signupMode: config.signupMode });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/admin/users') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim().toLowerCase();
      if (!USERNAME_RE.test(username)) {
        sendJson(res, 400, { error: 'Usuário inválido. Use 3 a 32 letras minúsculas, números, ponto, hífen ou _.' });
        return true;
      }
      if (findUser(username)) {
        sendJson(res, 409, { error: 'Este usuário já existe.' });
        return true;
      }
      if (isEmailTaken(body.email)) {
        sendJson(res, 409, { error: 'Já existe uma conta com este e-mail.' });
        return true;
      }
      const pwErr = validatePasswordStrength(body.password);
      if (pwErr) {
        sendJson(res, 400, { error: pwErr });
        return true;
      }
      const created = {
        username,
        name: String(body.name || '').trim().slice(0, 80) || username,
        email: String(body.email || '').trim().slice(0, 120),
        role: body.role === 'admin' ? 'admin' : 'user',
        status: 'active',
        emailVerified: Boolean(String(body.email || '').trim()),
        passwordHash: hashPassword(body.password),
        createdAt: new Date().toISOString(),
      };
      usersMemory.push(created);
      saveUsersStore();
      await ensureUserHome(created);
      let inviteSent = false;
      let inviteError = '';
      if (body.sendInvite && isValidEmail(created.email)) {
        try {
          await sendTemplateEmail(created.email, `Seu acesso ao ${config.appName}`, {
            heading: `Bem-vindo ao ${config.appName}, ${created.name.split(' ')[0]}`,
            intro: `${user.name || user.username} criou o seu acesso.`,
            message: 'Você tem um espaço pessoal para seus arquivos, pode receber pastas compartilhadas pelo time e entregar arquivos por link. Troque a senha no primeiro acesso (menu do avatar → Trocar senha).',
            details: [
              ['Usuário', created.username],
              ['Senha inicial', String(body.password)],
              ...(googleEnabled ? [['Ou entre com o Google', created.email]] : []),
            ],
            cta: { label: 'Entrar agora', url: appUrl('/login') },
          });
          inviteSent = true;
        } catch (err) {
          inviteError = err.message;
        }
      }
      sendJson(res, 201, { ok: true, user: publicUserView(created), inviteSent, inviteError });
      return true;
    }

    const userMatch = pathname.match(/^\/api\/admin\/users\/([a-z0-9._-]{3,32})$/);
    const target = userMatch ? findUser(userMatch[1]) : null;
    if (userMatch && !target) {
      sendJson(res, 404, { error: 'Usuário não encontrado.' });
      return true;
    }

    if (target && req.method === 'PATCH') {
      const body = await readJsonBody(req);
      const isSelf = target.username === user.username;
      if (body.status !== undefined) {
        if (!['active', 'disabled'].includes(body.status)) {
          sendJson(res, 400, { error: 'Status inválido.' });
          return true;
        }
        if (isSelf && body.status !== 'active') {
          sendJson(res, 400, { error: 'Você não pode desativar a própria conta.' });
          return true;
        }
        const wasActive = target.status === 'active';
        target.status = body.status;
        if (target.status === 'active' && !wasActive) {
          await ensureUserHome(target);
          notifyUser(target.username, {
            title: 'Seu acesso foi aprovado',
            body: `Você já pode entrar no ${config.appName} com o seu usuário @${target.username}${target.googleSub ? ' ou com o Google' : ''}.`,
            path: '/login',
            ctaLabel: 'Entrar agora',
          });
        }
        if (target.status !== 'active') sessionsMemory = sessionsMemory.filter((s) => s.username !== target.username);
      }
      if (body.role !== undefined) {
        if (isSelf && body.role !== 'admin') {
          sendJson(res, 400, { error: 'Você não pode remover o próprio acesso de administrador.' });
          return true;
        }
        target.role = body.role === 'admin' ? 'admin' : 'user';
      }
      if (body.name !== undefined) target.name = String(body.name).trim().slice(0, 80) || target.username;
      if (body.email !== undefined) {
        if (isEmailTaken(body.email, target.username)) {
          sendJson(res, 409, { error: 'Já existe uma conta com este e-mail.' });
          return true;
        }
        target.email = String(body.email).trim().slice(0, 120);
        target.emailVerified = Boolean(target.email); // definido pelo admin
        if (!target.email) delete target.googleSub;
      }
      if (body.password) {
        const pwErr = validatePasswordStrength(body.password);
        if (pwErr) {
          sendJson(res, 400, { error: pwErr });
          return true;
        }
        target.passwordHash = hashPassword(body.password);
        sessionsMemory = sessionsMemory.filter((s) => s.username !== target.username);
      }
      saveUsersStore();
      saveSessionsStore();
      sendJson(res, 200, { ok: true, user: publicUserView(target) });
      return true;
    }

    if (target && req.method === 'DELETE') {
      if (target.username === user.username) {
        sendJson(res, 400, { error: 'Você não pode excluir a própria conta.' });
        return true;
      }
      // Remove o acesso; os arquivos do espaço pessoal continuam no bucket (o admin decide o destino)
      usersMemory = usersMemory.filter((u) => u.username !== target.username);
      sessionsMemory = sessionsMemory.filter((s) => s.username !== target.username);
      grantsMemory = grantsMemory.filter((g) => g.grantee !== target.username && g.owner !== target.username);
      saveUsersStore();
      saveSessionsStore();
      saveGrantsStore();
      forgetGoogleDataForUser(target.username);
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  sendJson(res, 404, { error: 'Rota não encontrada.' });
  return true;
}

// ---------------------------------------------------------------------------
// 11. Router Principal
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${config.host}:${config.port}`);
    const pathname = urlObj.pathname;

    // Health check liberado para monitoramento local
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'garage-drive',
        version: '2.5.0',
        appName: config.appName,
        configured: Boolean(config.accessKeyId && config.secretAccessKey),
      });
      return;
    }

    if (!isSameOriginWrite(req)) {
      sendJson(res, 403, { error: 'Origem da requisição não permitida.' });
      return;
    }

    let user = getSessionUser(req);

    // Chave de API de agente (Authorization: Bearer gdk_...): só as rotas de envio/listagem/download
    if (!user && req.headers.authorization) {
      const agent = getAgentUser(req);
      if (agent?.invalid) {
        registerLoginFailure(req, 'api-token');
        sendJson(res, isLoginThrottled(req, 'api-token') ? 429 : 401, { error: 'Chave de API inválida ou revogada.' });
        return;
      }
      if (agent) {
        if (isLoginThrottled(req, 'api-token')) {
          sendJson(res, 429, { error: 'Muitas tentativas com chave inválida. Aguarde 15 minutos.' });
          return;
        }
        if (!isAgentRouteAllowed(req.method, pathname)) {
          sendJson(res, 403, { error: 'Chaves de API só podem listar, enviar, criar pastas e baixar arquivos.' });
          return;
        }
        user = agent.user;
      }
    }

    // Tela de login (pública). Quem já está logado vai direto para o Drive.
    if (req.method === 'GET' && (pathname === '/login' || pathname === '/login.html')) {
      if (user) {
        res.writeHead(302, { Location: sanitizeNextPath(urlObj.searchParams.get('next')) });
        res.end();
        return;
      }
      serveStaticFile(res, { file: path.join(__dirname, 'login.html'), mime: 'text/html; charset=utf-8' });
      return;
    }

    // Branding público para a tela de login
    if (req.method === 'GET' && pathname === '/api/public/brand') {
      sendJson(res, 200, {
        ok: true,
        appName: config.appName,
        subtitle: config.brandSubtitle,
        signupMode: config.signupMode,
        googleLogin: googleEnabled,
      });
      return;
    }

    const isTeamRoute =
      pathname === '/api/admin/team' ||
      pathname === '/api/admin/notify' ||
      pathname.startsWith('/api/admin/settings/') ||
      pathname === '/api/auth/preferences' ||
      /^\/api\/buckets\/[^/]+\/text$/.test(pathname);
    if (isTeamRoute) {
      if (!user) {
        sendJson(res, 401, { error: 'Sessão expirada. Faça login novamente.' });
        return;
      }
      await handleTeamRoutes(req, res, pathname, user, urlObj);
      return;
    }

    if (pathname.startsWith('/api/auth/') || pathname.startsWith('/api/admin/') || pathname === '/api/users' || pathname.startsWith('/api/grants')) {
      await handleAccountRoutes(req, res, pathname, user, urlObj);
      return;
    }

    if (req.method === 'GET' && pathname === '/firebase-messaging-sw.js') {
      serveFirebaseServiceWorker(res);
      return;
    }

    if (pathname.startsWith('/api/agent/')) {
      if (!user) {
        sendJson(res, 401, { error: 'Sessão expirada. Faça login novamente.' });
        return;
      }
      await handleAgentRoutes(req, res, pathname, user, urlObj);
      return;
    }

    if (pathname.startsWith('/api/youtube/') || pathname.startsWith('/api/ai/') || pathname.startsWith('/api/push/')) {
      if (!user) {
        sendJson(res, 401, { error: 'Sessão expirada. Faça login novamente.' });
        return;
      }
      await handleIntegrationRoutes(req, res, pathname, user, urlObj);
      return;
    }

    if (pathname.startsWith('/api/google/')) {
      if (!user) {
        sendJson(res, 401, { error: 'Sessão expirada. Faça login novamente.' });
        return;
      }
      await handleGoogleRoutes(req, res, pathname, user, urlObj);
      return;
    }

    // Logo (customizada via env ou SVG padrão open-source)
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/assets/logo-dark') {
      const logo = resolveLogoAsset();
      res.writeHead(200, { 'Content-Type': logo.mime, 'Cache-Control': 'public, max-age=86400' });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        fs.createReadStream(logo.file).pipe(res);
      }
      return;
    }

    // Página pública de Link Curto (/s/:code)
    if (req.method === 'GET' && /^\/s\/[a-zA-Z0-9_-]{4,32}\/?$/.test(pathname)) {
      const shareHtmlPath = path.join(__dirname, 'share.html');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      fs.createReadStream(shareHtmlPath).pipe(res);
      return;
    }

    // Assets estáticos (o app exige sessão; login e página pública de links não)
    if (req.method === 'GET' && STATIC_FILES[pathname]) {
      if (!user && !PUBLIC_STATIC.has(pathname)) {
        if (pathname === '/' || pathname === '/index.html') {
          res.writeHead(302, { Location: '/login' });
          res.end();
        } else {
          res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Faça login para continuar.');
        }
        return;
      }
      serveStaticFile(res, STATIC_FILES[pathname]);
      return;
    }

    // Valida credenciais antes das rotas S3
    if (pathname.startsWith('/api/')) {
      if (!config.accessKeyId || !config.secretAccessKey) {
        sendJson(res, 500, {
          error: 'Credenciais do Garage S3 não configuradas. Defina GARAGE_ACCESS_KEY_ID e GARAGE_SECRET_ACCESS_KEY.',
        });
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Rotas Públicas de Links Curtos (/api/public/shares/:code/...)
    // -----------------------------------------------------------------------
    const pubShareMatch = pathname.match(/^\/api\/public\/shares\/([a-zA-Z0-9_-]{4,32})(?:\/([a-z-]+)(?:\/([a-z-]+))?)?$/);
    if (pubShareMatch) {
      const code = pubShareMatch[1];
      const subAction = pubShareMatch[2] || '';
      const subStep = pubShareMatch[3] || '';
      const share = sharesMemory.find((s) => s.code === code);

      if (!share) {
        sendJson(res, 404, { error: 'Este link de compartilhamento não existe ou foi revogado.' });
        return;
      }
      if (isShareExpired(share)) {
        sendJson(res, 410, { error: 'Este link de compartilhamento expirou.' });
        return;
      }

      // GET /api/public/shares/:code (metadados + lista de arquivos autorizados)
      if (req.method === 'GET' && !subAction) {
        if (urlObj.searchParams.get('countView') === '1') {
          share.views = (share.views || 0) + 1;
          saveSharesStore();
        }
        const files = await resolveShareObjects(share);
        const strippedPrefix = share.kind === 'folder' || share.kind === 'drop' ? share.prefix || '' : '';
        sendJson(res, 200, {
          ok: true,
          brand: {
            appName: config.appName,
            subtitle: config.brandSubtitle,
          },
          share: {
            code: share.code,
            kind: share.kind,
            title: share.title,
            note: share.note || '',
            allowUpload: Boolean(share.kind === 'drop' || share.allowUpload),
            allowReview: share.allowReview !== false,
            createdAt: share.createdAt,
            expiresAt: share.expiresAt,
          },
          files: files.map((f) => ({
            bucket: f.bucket,
            key: f.key,
            name: f.name,
            relPath: strippedPrefix && f.key.startsWith(strippedPrefix) ? f.key.slice(strippedPrefix.length) : f.name,
            size: f.size,
            lastModified: f.lastModified,
            etag: f.etag,
            category: f.category,
            review: getFileReview(f.bucket, f.key),
          })),
        });
        return;
      }

      // GET /api/public/shares/:code/briefing
      if (req.method === 'GET' && subAction === 'briefing') {
        const files = await resolveShareObjects(share);
        const brief = buildReviewBriefingMarkdown(
          files.map((f) => ({ bucket: f.bucket, key: f.key })),
          share.title || share.code
        );
        sendJson(res, 200, { ok: true, ...brief });
        return;
      }

      // Rotas públicas de Review & Aprovação (/api/public/shares/:code/review/(status|comment))
      if (subAction === 'review') {
        if (share.allowReview === false) {
          sendJson(res, 403, { error: 'Comentários e aprovação estão desativados neste link.' });
          return;
        }
        const body = await readJsonBody(req);
        const bucket = String(body.bucket || share.bucket || '');
        const key = String(body.key || share.key || '');
        if (!isObjectAllowedByShare(share, bucket, key)) {
          sendJson(res, 403, { error: 'Acesso negado a este objeto.' });
          return;
        }
        if (req.method === 'POST' && subStep === 'status') {
          const review = setFileReviewStatus(bucket, key, String(body.status || 'pending'), body.author || '');
          const verb = { approved: 'aprovou', changes: 'pediu ajustes em', pending: 'marcou como pendente' }[review?.status];
          if (verb) notifyShareOwner(share, { title: `${String(body.author || 'Cliente').slice(0, 40)} ${verb} ${key.split('/').pop()}`, body: `Pelo link ${share.title || `/s/${share.code}`}.`, file: { bucket, key } });
          sendJson(res, 200, { ok: true, review });
          return;
        }
        if (req.method === 'POST' && subStep === 'comment') {
          const out = addFileReviewComment(bucket, key, {
            author: body.author,
            text: body.text,
            timestampSec: body.timestampSec,
          });
          notifyShareOwner(share, { title: `Novo comentário em ${key.split('/').pop()}`, body: `${String(body.author || 'Cliente').slice(0, 40)}: ${String(body.text || '')}`, file: { bucket, key } });
          sendJson(res, 201, { ok: true, ...out });
          return;
        }
        if (req.method === 'PATCH' && subStep === 'comment') {
          const review = toggleFileReviewCommentResolved(bucket, key, String(body.commentId || ''), Boolean(body.resolved));
          sendJson(res, 200, { ok: true, review });
          return;
        }
      }

      // GET /api/public/shares/:code/object?bucket=&key=&download=
      if (req.method === 'GET' && subAction === 'object') {
        const bucket = urlObj.searchParams.get('bucket') || share.bucket || '';
        const key = urlObj.searchParams.get('key') || share.key || '';
        if (!isObjectAllowedByShare(share, bucket, key)) {
          sendJson(res, 403, { error: 'Acesso negado a este objeto.' });
          return;
        }
        await streamS3ObjectHttp(req, res, bucket, key, urlObj.searchParams.get('download') === '1');
        return;
      }

      // GET /api/public/shares/:code/thumb?bucket=&key=&etag=
      if (req.method === 'GET' && subAction === 'thumb') {
        const bucket = urlObj.searchParams.get('bucket') || share.bucket || '';
        const key = urlObj.searchParams.get('key') || share.key || '';
        const etag = urlObj.searchParams.get('etag') || '';
        if (!isObjectAllowedByShare(share, bucket, key)) {
          sendJson(res, 403, { error: 'Acesso negado.' });
          return;
        }
        try {
          const thumbPath = await getOrCreateVideoThumbnail(bucket, key, etag);
          const stat = fs.statSync(thumbPath);
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(stat.size),
            'Cache-Control': 'public, max-age=86400',
          });
          fs.createReadStream(thumbPath).pipe(res);
        } catch (err) {
          sendJson(res, 404, { error: err.message });
        }
        return;
      }

      // GET /api/public/shares/:code/zip
      if (req.method === 'GET' && subAction === 'zip') {
        const files = await resolveShareObjects(share);
        if (files.length === 0) {
          sendJson(res, 404, { error: 'Nenhum arquivo disponível para download neste link.' });
          return;
        }
        const strippedPrefix = share.kind === 'folder' || share.kind === 'drop' ? share.prefix || '' : '';
        const zipItems = files.map((f) => ({
          bucket: f.bucket,
          key: f.key,
          lastModified: f.lastModified,
          archivePath: strippedPrefix && f.key.startsWith(strippedPrefix) ? f.key.slice(strippedPrefix.length) : f.name,
        }));
        await streamObjectsAsZip(res, `${share.title || share.code}.zip`, zipItems);
        return;
      }

      // Upload público autorizado (Drop Request / pasta colaborativa)
      if (subAction === 'upload' || subAction === 'multipart') {
        if (!(share.kind === 'drop' || share.allowUpload) || !share.bucket) {
          sendJson(res, 403, { error: 'Este link não permite envio de arquivos.' });
          return;
        }
        const basePrefix = share.prefix || '';

        if (req.method === 'POST' && subAction === 'upload') {
          const safeRel = sanitizeUploadRelPath(urlObj.searchParams.get('relPath') || '');
          if (!safeRel) {
            sendJson(res, 400, { error: 'Nome de arquivo inválido.' });
            return;
          }
          const targetKey = `${basePrefix}${safeRel}`;
          const contentType = req.headers['x-file-content-type'] || guessMimeType(targetKey);
          const result = await uploadSingleStreamToS3(req, share.bucket, targetKey, String(contentType));
          overviewCache.ts = 0;
          sendJson(res, 200, { ok: true, key: targetKey, ...result });
          return;
        }

        if (subAction === 'multipart') {
          if (req.method === 'POST' && subStep === 'init') {
            const body = await readJsonBody(req);
            const safeRel = sanitizeUploadRelPath(body.relPath || '');
            if (!safeRel) {
              sendJson(res, 400, { error: 'Nome de arquivo inválido.' });
              return;
            }
            const targetKey = `${basePrefix}${safeRel}`;
            const contentType = String(body.contentType || guessMimeType(targetKey));
            const initRes = await s3Request({
              method: 'POST',
              bucket: share.bucket,
              key: targetKey,
              queryParams: { uploads: '' },
              headers: { 'content-type': contentType },
            });
            if (initRes.status >= 400) throw parseS3Error(initRes);
            const uploadId = xmlTag(initRes.text, 'UploadId');
            sendJson(res, 200, { ok: true, uploadId, key: targetKey, partSize: MULTIPART_PART_SIZE });
            return;
          }

          if (req.method === 'PUT' && subStep === 'part') {
            const safeRel = sanitizeUploadRelPath(urlObj.searchParams.get('relPath') || '');
            const uploadId = urlObj.searchParams.get('uploadId') || '';
            const partNumber = urlObj.searchParams.get('partNumber') || '';
            if (!safeRel || !uploadId || !partNumber) {
              sendJson(res, 400, { error: 'Parâmetros obrigatórios ausentes.' });
              return;
            }
            const targetKey = `${basePrefix}${safeRel}`;
            const chunkBuf = await readStreamBuffer(req);
            const upRes = await s3Request({
              method: 'PUT',
              bucket: share.bucket,
              key: targetKey,
              queryParams: { partNumber, uploadId },
              body: chunkBuf,
            });
            if (upRes.status >= 400) throw parseS3Error(upRes);
            const etag = (upRes.headers.etag || '').replace(/^"|"$/g, '');
            sendJson(res, 200, { ok: true, partNumber: Number(partNumber), etag });
            return;
          }

          if (req.method === 'POST' && subStep === 'complete') {
            const body = await readJsonBody(req);
            const safeRel = sanitizeUploadRelPath(body.relPath || '');
            const uploadId = String(body.uploadId || '');
            const parts = Array.isArray(body.parts) ? body.parts : [];
            if (!safeRel || !uploadId || parts.length === 0) {
              sendJson(res, 400, { error: 'Parâmetros incompletos.' });
              return;
            }
            const targetKey = `${basePrefix}${safeRel}`;
            parts.sort((a, b) => a.partNumber - b.partNumber);
            const completeXml =
              '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>' +
              parts.map((p) => `<Part><PartNumber>${Number(p.partNumber)}</PartNumber><ETag>"${String(p.etag).replace(/"/g, '')}"</ETag></Part>`).join('') +
              '</CompleteMultipartUpload>';
            const compRes = await s3Request({
              method: 'POST',
              bucket: share.bucket,
              key: targetKey,
              queryParams: { uploadId },
              headers: { 'content-type': 'application/xml' },
              body: completeXml,
            });
            if (compRes.status >= 400) throw parseS3Error(compRes);
            overviewCache.ts = 0;
            sendJson(res, 200, { ok: true, key: targetKey });
            return;
          }

          if (req.method === 'POST' && subStep === 'abort') {
            const body = await readJsonBody(req);
            const safeRel = sanitizeUploadRelPath(body.relPath || '');
            const uploadId = String(body.uploadId || '');
            if (safeRel && uploadId) {
              await s3Request({ method: 'DELETE', bucket: share.bucket, key: `${basePrefix}${safeRel}`, queryParams: { uploadId } }).catch(() => {});
            }
            sendJson(res, 200, { ok: true });
            return;
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rotas Autenticadas (sessão obrigatória; permissões por usuário)
    // -----------------------------------------------------------------------
    if (!user) {
      sendJson(res, 401, { error: 'Sessão expirada. Faça login novamente.' });
      return;
    }
    const isAdmin = user.role === 'admin';

    // GET /api/overview
    if (req.method === 'GET' && pathname === '/api/overview') {
      const refresh = urlObj.searchParams.get('refresh') === '1';
      const overview = await buildOverview(refresh);
      sendJson(res, 200, filterOverviewForUser(overview, user));
      return;
    }

    // GET / POST / DELETE /api/shares
    if (pathname === '/api/shares' && req.method === 'GET') {
      const origin = getBaseOrigin(req);
      const list = sharesMemory
        .filter((s) => isAdmin || s.owner === user.username)
        .slice()
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
        .map((s) => ({
          ...s,
          expired: isShareExpired(s),
          shareUrl: `${origin}/s/${s.code}`,
        }));
      sendJson(res, 200, { ok: true, shares: list });
      return;
    }

    if (pathname === '/api/shares' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const kind = String(body.kind || 'file');
      if (!['file', 'folder', 'collection', 'drop'].includes(kind)) {
        sendJson(res, 400, { error: 'Tipo de link inválido.' });
        return;
      }

      let code = generateShareCode(8);
      while (sharesMemory.some((s) => s.code === code)) code = generateShareCode(8);

      const share = {
        code,
        kind,
        title: String(body.title || '').trim() || 'Arquivos compartilhados',
        note: String(body.note || '').trim(),
        bucket: body.bucket ? String(body.bucket).trim() : null,
        key: body.key ? String(body.key).replace(/^\/+/, '') : null,
        prefix: body.prefix !== undefined && body.prefix !== null ? String(body.prefix).replace(/^\/+/, '') : null,
        items: Array.isArray(body.items)
          ? body.items.filter((i) => i?.bucket && i?.key).map((i) => ({ bucket: String(i.bucket), key: String(i.key) }))
          : null,
        allowUpload: Boolean(kind === 'drop' || body.allowUpload),
        allowReview: body.allowReview !== false,
        owner: user.username,
        createdAt: new Date().toISOString(),
        expiresAt: computeShareExpiresAt(body.expiresIn ?? '7d'),
        views: 0,
      };

      if (share.prefix && !share.prefix.endsWith('/')) share.prefix += '/';
      if ((kind === 'file' && (!share.bucket || !share.key)) || ((kind === 'folder' || kind === 'drop') && !share.bucket)) {
        sendJson(res, 400, { error: 'Bucket/caminho obrigatório para criar este link.' });
        return;
      }
      if (kind === 'collection' && (!share.items || share.items.length === 0)) {
        sendJson(res, 400, { error: 'Selecione ao menos um arquivo para compartilhar.' });
        return;
      }

      // Só gera link público do que a pessoa pode ler (e, para recebimento, gravar)
      const needWrite = share.allowUpload ? 'write' : 'read';
      const allowed =
        kind === 'file'
          ? canAccess(user, share.bucket, share.key, needWrite)
          : kind === 'collection'
            ? share.items.every((i) => canAccess(user, i.bucket, i.key, 'read'))
            : canAccessPrefix(user, share.bucket, share.prefix || '', needWrite);
      if (!allowed) {
        denyAccess(res);
        return;
      }

      // Se for link de recebimento (drop), garante que a pasta exista no S3
      if (kind === 'drop' && share.bucket && share.prefix) {
        await s3Request({
          method: 'PUT',
          bucket: share.bucket,
          key: `${share.prefix}.keep`,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: '',
        }).catch(() => {});
      }

      sharesMemory.push(share);
      saveSharesStore();

      const shareUrl = `${getBaseOrigin(req)}/s/${share.code}`;
      sendJson(res, 201, { ok: true, share: { ...share, expired: false, shareUrl }, shareUrl });
      return;
    }

    const delShareMatch = pathname.match(/^\/api\/shares\/([a-zA-Z0-9_-]{4,32})$/);
    if (delShareMatch && req.method === 'DELETE') {
      const code = delShareMatch[1];
      const target = sharesMemory.find((s) => s.code === code);
      if (target && !isAdmin && target.owner !== user.username) {
        denyAccess(res);
        return;
      }
      const before = sharesMemory.length;
      sharesMemory = sharesMemory.filter((s) => s.code !== code);
      saveSharesStore();
      sendJson(res, 200, { ok: true, removed: before - sharesMemory.length });
      return;
    }

    // POST /api/zip (download em lote via JSON ou form-urlencoded para streaming nativo do navegador)
    if (req.method === 'POST' && pathname === '/api/zip') {
      const body = await readJsonOrFormPayload(req);
      const zipEntries = [];

      if (Array.isArray(body.items)) {
        for (const it of body.items) {
          if (!it?.bucket || !it?.key || !isValidBucketName(it.bucket)) continue;
          if (!canAccess(user, String(it.bucket), String(it.key), 'read')) continue;
          zipEntries.push({
            bucket: String(it.bucket),
            key: String(it.key),
            archivePath: it.archivePath || path.posix.basename(String(it.key)),
          });
        }
      }

      if (Array.isArray(body.folders)) {
        for (const fl of body.folders) {
          if (!fl?.bucket || !isValidBucketName(fl.bucket)) continue;
          const pref = String(fl.prefix || '').replace(/^\/+/, '');
          const folderLabel = pref ? pref.replace(/\/+$/, '').split('/').pop() : fl.bucket;
          const objs = await listObjectsInBucket(fl.bucket, pref);
          for (const o of objs) {
            if (o.isFolderMarker || !canAccess(user, fl.bucket, o.key, 'read')) continue;
            const rel = pref && o.key.startsWith(pref) ? o.key.slice(pref.length) : o.key;
            zipEntries.push({
              bucket: fl.bucket,
              key: o.key,
              lastModified: o.lastModified,
              archivePath: `${folderLabel}/${rel}`,
            });
          }
        }
      }

      if (zipEntries.length === 0) {
        sendJson(res, 400, { error: 'Nenhum arquivo válido selecionado para gerar o ZIP.' });
        return;
      }

      await streamObjectsAsZip(res, body.filename || 'selecao-drive.zip', zipEntries);
      return;
    }

    // POST /api/bulk/delete
    if (req.method === 'POST' && pathname === '/api/bulk/delete') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) {
        sendJson(res, 400, { error: 'Nenhum item informado.' });
        return;
      }
      let deleted = 0;
      const errors = [];
      const batchSize = 6;
      for (let i = 0; i < items.length; i += batchSize) {
        const slice = items.slice(i, i + batchSize);
        await Promise.all(
          slice.map(async (it) => {
            if (!it?.bucket || !it?.key || !isValidBucketName(it.bucket)) return;
            if (!canAccess(user, it.bucket, it.key, 'write')) {
              errors.push(`${it.bucket}/${it.key}: sem permissão`);
              return;
            }
            try {
              const delRes = await s3Request({ method: 'DELETE', bucket: it.bucket, key: it.key });
              if (delRes.status >= 400) throw parseS3Error(delRes);
              deleted += 1;
            } catch (err) {
              errors.push(`${it.bucket}/${it.key}: ${err.message}`);
            }
          })
        );
      }
      overviewCache.ts = 0;
      sendJson(res, 200, { ok: true, deleted, errors });
      return;
    }

    // POST /api/bulk/move
    if (req.method === 'POST' && pathname === '/api/bulk/move') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      const targetBucket = String(body.targetBucket || '').trim();
      let targetPrefix = String(body.targetPrefix || '').trim().replace(/^\/+/, '');
      if (targetPrefix && !targetPrefix.endsWith('/')) targetPrefix += '/';

      if (!isValidBucketName(targetBucket) || items.length === 0) {
        sendJson(res, 400, { error: 'Informe o bucket de destino e ao menos um arquivo.' });
        return;
      }
      if (!canAccessPrefix(user, targetBucket, targetPrefix, 'write')) {
        denyAccess(res);
        return;
      }

      let moved = 0;
      const errors = [];
      for (const it of items) {
        if (!it?.bucket || !it?.key || !isValidBucketName(it.bucket)) continue;
        const baseName = path.posix.basename(it.key);
        const destKey = `${targetPrefix}${baseName}`;
        if (it.bucket === targetBucket && it.key === destKey) continue;
        if (!canAccess(user, it.bucket, it.key, 'write')) {
          errors.push(`${it.bucket}/${it.key}: sem permissão`);
          continue;
        }

        try {
          const copyRes = await s3Request({
            method: 'PUT',
            bucket: targetBucket,
            key: destKey,
            headers: { 'x-amz-copy-source': encodeS3Path(it.bucket, it.key) },
          });
          if (copyRes.status >= 400) throw parseS3Error(copyRes);
          const delRes = await s3Request({ method: 'DELETE', bucket: it.bucket, key: it.key });
          if (delRes.status >= 400) throw parseS3Error(delRes);
          migrateReviewKey(it.bucket, it.key, targetBucket, destKey);
          moved += 1;
        } catch (err) {
          errors.push(`${it.bucket}/${it.key}: ${err.message}`);
        }
      }
      overviewCache.ts = 0;
      sendJson(res, 200, { ok: true, moved, errors, targetBucket, targetPrefix });
      return;
    }

    // POST /api/bulk/presign
    if (req.method === 'POST' && pathname === '/api/bulk/presign') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      const expires = Number(body.expires || 86400);
      const links = items
        .filter((it) => it?.bucket && it?.key && isValidBucketName(it.bucket) && canAccess(user, it.bucket, it.key, 'read'))
        .map((it) => {
          const pubBase = config.publicBucketUrls[it.bucket] ? String(config.publicBucketUrls[it.bucket]).replace(/\/+$/, '') : null;
          const url = pubBase
            ? `${pubBase}/${String(it.key).split('/').map(encodeURIComponent).join('/')}`
            : createPresignedUrl(it.bucket, it.key, expires, false, false);
          return { bucket: it.bucket, key: it.key, url };
        });
      sendJson(res, 200, { ok: true, links });
      return;
    }

    // POST /api/buckets
    if (req.method === 'POST' && pathname === '/api/buckets') {
      if (!requireAdmin(user, res)) return;
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().toLowerCase();
      if (!isValidBucketName(name)) {
        sendJson(res, 400, {
          error: 'Nome de bucket inválido. Use 3–63 caracteres minúsculos, números e hífens.',
        });
        return;
      }
      const createRes = await s3Request({ method: 'PUT', bucket: name });
      if (createRes.status >= 400) throw parseS3Error(createRes);
      overviewCache.ts = 0;
      sendJson(res, 201, { ok: true, name });
      return;
    }

    // POST /api/reviews/briefing (gera Markdown pronto para colar em agente de IA ou mandar ao editor)
    if (req.method === 'POST' && pathname === '/api/reviews/briefing') {
      const body = await readJsonBody(req);
      let items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0 && body.bucket) {
        const objs = await listObjectsInBucket(String(body.bucket), String(body.prefix || ''));
        items = objs.filter((o) => !o.isFolderMarker).map((o) => ({ bucket: o.bucket, key: o.key }));
      }
      items = items.filter((it) => canAccess(user, String(it?.bucket || ''), String(it?.key || ''), 'read'));
      const brief = buildReviewBriefingMarkdown(items, String(body.title || 'Revisão do Drive'));
      sendJson(res, 200, { ok: true, ...brief });
      return;
    }

    // Review routes autenticadas por bucket: /api/buckets/:bucket/review(?:/status|/comment)
    const revMatch = pathname.match(/^\/api\/buckets\/([^/]+)\/review(?:\/(status|comment))?$/);
    if (revMatch) {
      const bucket = decodeURIComponent(revMatch[1]);
      const step = revMatch[2] || '';
      if (!isValidBucketName(bucket)) {
        sendJson(res, 400, { error: 'Bucket inválido.' });
        return;
      }

      if (req.method === 'GET' && !step) {
        const key = urlObj.searchParams.get('key') || '';
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'read')) {
          denyAccess(res);
          return;
        }
        sendJson(res, 200, { ok: true, review: getFileReview(bucket, key) });
        return;
      }

      if (req.method === 'DELETE' && step === 'comment') {
        const key = urlObj.searchParams.get('key') || '';
        if (!canAccess(user, bucket, key, 'write')) {
          denyAccess(res);
          return;
        }
        const commentId = urlObj.searchParams.get('commentId') || '';
        const review = deleteFileReviewComment(bucket, key, commentId);
        sendJson(res, 200, { ok: true, review });
        return;
      }

      const body = await readJsonBody(req);
      const key = String(body.key || '');
      if (!key) {
        sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
        return;
      }
      if (!canAccess(user, bucket, key, 'read')) {
        denyAccess(res);
        return;
      }

      if (req.method === 'POST' && step === 'status') {
        const review = setFileReviewStatus(bucket, key, String(body.status || 'none'), body.author || '');
        sendJson(res, 200, { ok: true, review });
        return;
      }

      if (req.method === 'POST' && step === 'comment') {
        const out = addFileReviewComment(bucket, key, {
          author: body.author || 'Time',
          text: body.text,
          timestampSec: body.timestampSec,
        });
        sendJson(res, 201, { ok: true, ...out });
        return;
      }

      if (req.method === 'PATCH' && step === 'comment') {
        const review = toggleFileReviewCommentResolved(bucket, key, String(body.commentId || ''), Boolean(body.resolved));
        sendJson(res, 200, { ok: true, review });
        return;
      }
    }

    // Archive Inspector routes: /api/buckets/:bucket/archive/(list|extract)
    const archMatch = pathname.match(/^\/api\/buckets\/([^/]+)\/archive\/(list|extract)$/);
    if (archMatch) {
      const bucket = decodeURIComponent(archMatch[1]);
      const step = archMatch[2];
      if (!isValidBucketName(bucket)) {
        sendJson(res, 400, { error: 'Bucket inválido.' });
        return;
      }
      const key = urlObj.searchParams.get('key') || '';
      if (!key) {
        sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
        return;
      }
      if (!canAccess(user, bucket, key, 'read')) {
        denyAccess(res);
        return;
      }

      if (req.method === 'GET' && step === 'list') {
        const etag = urlObj.searchParams.get('etag') || '';
        const listing = await getArchiveListingCached(bucket, key, etag);
        sendJson(res, 200, { ok: true, bucket, key, ...listing });
        return;
      }

      if (req.method === 'GET' && step === 'extract') {
        const entry = urlObj.searchParams.get('entry') || '';
        if (!entry) {
          sendJson(res, 400, { error: 'Parâmetro entry obrigatório.' });
          return;
        }
        const format = detectArchiveFormat(key);
        if (format === 'zip') {
          await extractZipSingleEntry(res, bucket, key, entry);
          return;
        }
        if (format) {
          await extractTarSingleEntry(res, bucket, key, format, entry);
          return;
        }
        sendJson(res, 400, { error: 'Formato de arquivo não suportado para extração.' });
        return;
      }
    }

    // Multipart chunked endpoints (para arquivos > 20 MB atrás do Cloudflare Tunnel)
    const mpMatch = pathname.match(/^\/api\/buckets\/([^/]+)\/multipart\/(init|part|complete|abort)$/);
    if (mpMatch) {
      const bucket = decodeURIComponent(mpMatch[1]);
      const step = mpMatch[2];
      if (!isValidBucketName(bucket)) {
        sendJson(res, 400, { error: 'Bucket inválido.' });
        return;
      }

      if (req.method === 'POST' && step === 'init') {
        const body = await readJsonBody(req);
        const key = String(body.key || '').replace(/^\/+/, '');
        const contentType = String(body.contentType || guessMimeType(key));
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'write')) {
          denyAccess(res);
          return;
        }
        const initRes = await s3Request({
          method: 'POST',
          bucket,
          key,
          queryParams: { uploads: '' },
          headers: { 'content-type': contentType },
        });
        if (initRes.status >= 400) throw parseS3Error(initRes);
        const uploadId = xmlTag(initRes.text, 'UploadId');
        sendJson(res, 200, { ok: true, uploadId, partSize: MULTIPART_PART_SIZE });
        return;
      }

      if (req.method === 'PUT' && step === 'part') {
        const key = (urlObj.searchParams.get('key') || '').replace(/^\/+/, '');
        const uploadId = urlObj.searchParams.get('uploadId') || '';
        const partNumber = urlObj.searchParams.get('partNumber') || '';
        if (!key || !uploadId || !partNumber) {
          sendJson(res, 400, { error: 'Parâmetros key, uploadId e partNumber são obrigatórios.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'write')) {
          denyAccess(res);
          return;
        }
        const chunkBuf = await readStreamBuffer(req);
        const upRes = await s3Request({
          method: 'PUT',
          bucket,
          key,
          queryParams: { partNumber, uploadId },
          body: chunkBuf,
        });
        if (upRes.status >= 400) throw parseS3Error(upRes);
        const etag = (upRes.headers.etag || '').replace(/^"|"$/g, '');
        sendJson(res, 200, { ok: true, partNumber: Number(partNumber), etag, bytes: chunkBuf.length });
        return;
      }

      if (req.method === 'POST' && step === 'complete') {
        const body = await readJsonBody(req);
        const key = String(body.key || '').replace(/^\/+/, '');
        const uploadId = String(body.uploadId || '');
        const parts = Array.isArray(body.parts) ? body.parts : [];
        if (!key || !uploadId || parts.length === 0) {
          sendJson(res, 400, { error: 'Parâmetros key, uploadId e parts são obrigatórios.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'write')) {
          denyAccess(res);
          return;
        }
        parts.sort((a, b) => a.partNumber - b.partNumber);
        const completeXml =
          '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>' +
          parts.map((p) => `<Part><PartNumber>${Number(p.partNumber)}</PartNumber><ETag>"${String(p.etag).replace(/"/g, '')}"</ETag></Part>`).join('') +
          '</CompleteMultipartUpload>';
        const compRes = await s3Request({
          method: 'POST',
          bucket,
          key,
          queryParams: { uploadId },
          headers: { 'content-type': 'application/xml' },
          body: completeXml,
        });
        if (compRes.status >= 400) throw parseS3Error(compRes);
        const etag = (xmlTag(compRes.text, 'ETag') || '').replace(/^"|"$/g, '');
        overviewCache.ts = 0;
        sendJson(res, 200, { ok: true, bucket, key, etag, multipart: true, partsCount: parts.length, s3Uri: `s3://${bucket}/${key}` });
        return;
      }

      if (req.method === 'POST' && step === 'abort') {
        const body = await readJsonBody(req);
        const key = String(body.key || '').replace(/^\/+/, '');
        const uploadId = String(body.uploadId || '');
        if (key && uploadId && canAccess(user, bucket, key, 'write')) {
          await s3Request({ method: 'DELETE', bucket, key, queryParams: { uploadId } }).catch(() => {});
        }
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // Bucket-scoped routes: /api/buckets/:bucket/:action
    const bucketMatch = pathname.match(/^\/api\/buckets\/([^/]+)\/([a-z-]+)$/);
    if (bucketMatch) {
      const bucket = decodeURIComponent(bucketMatch[1]);
      const action = bucketMatch[2];
      if (!isValidBucketName(bucket)) {
        sendJson(res, 400, { error: 'Bucket inválido.' });
        return;
      }

      // GET /api/buckets/:bucket/zip?prefix=
      if (req.method === 'GET' && action === 'zip') {
        const prefix = (urlObj.searchParams.get('prefix') || '').replace(/^\/+/, '');
        const objs = await listObjectsInBucket(bucket, prefix);
        const real = objs.filter((o) => !o.isFolderMarker && canAccess(user, bucket, o.key, 'read'));
        if (real.length === 0) {
          sendJson(res, 404, { error: 'Nenhum arquivo encontrado nesta pasta para compactar.' });
          return;
        }
        const zipLabel = prefix ? prefix.replace(/\/+$/, '').split('/').pop() : bucket;
        const zipItems = real.map((o) => ({
          bucket,
          key: o.key,
          lastModified: o.lastModified,
          archivePath: prefix && o.key.startsWith(prefix) ? o.key.slice(prefix.length) : o.key,
        }));
        await streamObjectsAsZip(res, `${zipLabel}.zip`, zipItems);
        return;
      }

      // GET /api/buckets/:bucket/object?key=&download=
      if (req.method === 'GET' && action === 'object') {
        const key = urlObj.searchParams.get('key') || '';
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'read')) {
          denyAccess(res);
          return;
        }
        await streamS3ObjectHttp(req, res, bucket, key, urlObj.searchParams.get('download') === '1');
        return;
      }

      // GET /api/buckets/:bucket/thumb?key=&etag=
      if (req.method === 'GET' && action === 'thumb') {
        const key = urlObj.searchParams.get('key') || '';
        const etag = urlObj.searchParams.get('etag') || '';
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'read')) {
          denyAccess(res);
          return;
        }
        try {
          const thumbPath = await getOrCreateVideoThumbnail(bucket, key, etag);
          const stat = fs.statSync(thumbPath);
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(stat.size),
            'Cache-Control': 'private, max-age=604800, immutable',
          });
          fs.createReadStream(thumbPath).pipe(res);
        } catch (err) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // GET /api/buckets/:bucket/presign?key=&expires=
      if (req.method === 'GET' && action === 'presign') {
        const key = urlObj.searchParams.get('key') || '';
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'read')) {
          denyAccess(res);
          return;
        }
        const expires = Number(urlObj.searchParams.get('expires') || 86400);
        const download = urlObj.searchParams.get('download') === '1';
        const url = createPresignedUrl(bucket, key, expires, download, false);
        const publicBase = config.publicBucketUrls[bucket] ? String(config.publicBucketUrls[bucket]).replace(/\/+$/, '') : null;
        sendJson(res, 200, {
          ok: true,
          url,
          expiresInSeconds: expires,
          s3Uri: `s3://${bucket}/${key}`,
          publicUrl: publicBase ? `${publicBase}/${key.split('/').map(encodeURIComponent).join('/')}` : null,
        });
        return;
      }

      // POST /api/buckets/:bucket/upload?key= (arquivos <= 20 MB)
      if (req.method === 'POST' && action === 'upload') {
        const key = (urlObj.searchParams.get('key') || '').replace(/^\/+/, '');
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        if (!canAccess(user, bucket, key, 'write')) {
          denyAccess(res);
          return;
        }
        const contentType = req.headers['x-file-content-type'] || guessMimeType(key);
        const result = await uploadSingleStreamToS3(req, bucket, key, String(contentType));
        overviewCache.ts = 0;
        const publicBase = config.publicBucketUrls[bucket] ? String(config.publicBucketUrls[bucket]).replace(/\/+$/, '') : null;
        sendJson(res, 200, {
          ok: true,
          bucket,
          key,
          ...result,
          s3Uri: `s3://${bucket}/${key}`,
          publicUrl: publicBase ? `${publicBase}/${key.split('/').map(encodeURIComponent).join('/')}` : null,
        });
        return;
      }

      // POST /api/buckets/:bucket/folder
      if (req.method === 'POST' && action === 'folder') {
        const body = await readJsonBody(req);
        const folderPath = String(body.path || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
        if (!folderPath) {
          sendJson(res, 400, { error: 'Informe o nome da pasta.' });
          return;
        }
        const markerKey = `${folderPath}/.keep`;
        if (!canAccess(user, bucket, markerKey, 'write')) {
          denyAccess(res);
          return;
        }
        const putRes = await s3Request({
          method: 'PUT',
          bucket,
          key: markerKey,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: '',
        });
        if (putRes.status >= 400) throw parseS3Error(putRes);
        overviewCache.ts = 0;
        sendJson(res, 201, { ok: true, bucket, prefix: `${folderPath}/`, markerKey });
        return;
      }

      // POST /api/buckets/:bucket/move
      if (req.method === 'POST' && action === 'move') {
        const body = await readJsonBody(req);
        const sourceKey = String(body.sourceKey || '').replace(/^\/+/, '');
        const targetBucket = String(body.targetBucket || bucket).trim();
        const targetKey = String(body.targetKey || '').replace(/^\/+/, '');
        if (!sourceKey || !targetKey || !isValidBucketName(targetBucket)) {
          sendJson(res, 400, { error: 'Parâmetros sourceKey, targetBucket e targetKey são obrigatórios.' });
          return;
        }
        if (bucket === targetBucket && sourceKey === targetKey) {
          sendJson(res, 200, { ok: true, unchanged: true });
          return;
        }
        if (!canAccess(user, bucket, sourceKey, 'write') || !canAccess(user, targetBucket, targetKey, 'write')) {
          denyAccess(res);
          return;
        }
        const copySource = encodeS3Path(bucket, sourceKey);
        const copyRes = await s3Request({
          method: 'PUT',
          bucket: targetBucket,
          key: targetKey,
          headers: { 'x-amz-copy-source': copySource },
        });
        if (copyRes.status >= 400) throw parseS3Error(copyRes);

        const delRes = await s3Request({ method: 'DELETE', bucket, key: sourceKey });
        if (delRes.status >= 400) throw parseS3Error(delRes);
        migrateReviewKey(bucket, sourceKey, targetBucket, targetKey);

        overviewCache.ts = 0;
        sendJson(res, 200, { ok: true, targetBucket, targetKey });
        return;
      }

      // DELETE /api/buckets/:bucket/object?key=&recursive=0|1
      if (req.method === 'DELETE' && action === 'object') {
        const key = urlObj.searchParams.get('key') || '';
        const recursive = urlObj.searchParams.get('recursive') === '1';
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        const prefixToCheck = recursive ? (key.endsWith('/') ? key : `${key}/`) : key;
        if (!canAccess(user, bucket, prefixToCheck, 'write')) {
          denyAccess(res);
          return;
        }
        // Ninguém (nem admin pela interface) apaga a raiz do espaço pessoal de alguém
        if (bucket === config.usersBucket && /^[^/]+\/?$/.test(key) && recursive) {
          sendJson(res, 400, { error: 'A pasta raiz de um espaço pessoal não pode ser excluída.' });
          return;
        }
        if (!recursive) {
          const delRes = await s3Request({ method: 'DELETE', bucket, key });
          if (delRes.status >= 400) throw parseS3Error(delRes);
          overviewCache.ts = 0;
          sendJson(res, 200, { ok: true, deleted: 1 });
          return;
        }
        const prefix = key.endsWith('/') ? key : `${key}/`;
        const all = await listObjectsInBucket(bucket, prefix);
        for (const t of all) {
          const delRes = await s3Request({ method: 'DELETE', bucket, key: t.key });
          if (delRes.status >= 400) throw parseS3Error(delRes);
        }
        overviewCache.ts = 0;
        sendJson(res, 200, { ok: true, deleted: all.length });
        return;
      }
    }

    sendJson(res, 404, { error: 'Rota não encontrada.' });
  } catch (err) {
    console.error('[Garage Drive Error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Erro interno no servidor Garage Drive.' });
    } else {
      res.end();
    }
  }
});

server.listen(config.port, config.host, () => {
  bootstrapAccounts().catch((err) => console.error('[Garage Drive] Falha ao preparar contas:', err.message));
  startGoogleAutoSync();
  console.log(`\n  ${config.appName} v2.5 pronto em: http://${config.host}:${config.port}`);
  console.log(`  Endpoint S3 interno:     ${config.endpoint} (região: ${config.region})`);
  console.log(`  Endpoint S3 público:     ${config.publicEndpoint}`);
  console.log(`  Diretório de estado:     ${config.dataDir}`);
  console.log(`  Credenciais:             ${config.accessKeyId ? config.accessKeyId.slice(0, 10) + '...' : 'NÃO CONFIGURADAS'}\n`);
});
