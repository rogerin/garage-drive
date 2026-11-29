#!/usr/bin/env node
/**
 * Garage Drive — Self-hosted Google Drive UI & Zero-Dependency S3 Bridge for Garage
 *
 * - Zero external npm dependencies (built-in Node.js modules only)
 * - Native AWS Signature V4 (path-style), HTTP Range video streaming, FFmpeg cover thumbnails
 * - Supports chunked browser multipart uploads (20 MB parts) to bypass Cloudflare's 100 MB limit
 * - Dual-endpoint support: fast local loopback GARAGE_ENDPOINT + public GARAGE_PUBLIC_ENDPOINT for 24h presigned links
 * - Optional built-in HTTP Basic Auth (DRIVE_AUTH_USER / DRIVE_AUTH_PASS)
 */

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

const config = {
  host: getEnv('DRIVE_HOST', '127.0.0.1'),
  port: Number(getEnv('DRIVE_PORT', getEnv('PORT', '4390'))),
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
  thumbCacheDir: getEnv('DRIVE_THUMB_CACHE_DIR', path.join(os.tmpdir(), 'garage-drive-thumbs')),
  authUser: getEnv('DRIVE_AUTH_USER', ''),
  authPass: getEnv('DRIVE_AUTH_PASS', ''),
};

const MULTIPART_PART_SIZE = 20 * 1024 * 1024; // 20 MB (seguro atrás do Cloudflare Free 100 MB)
const OVERVIEW_CACHE_TTL_MS = 20_000;
let overviewCache = { ts: 0, data: null };

// Regras customizadas opcionais de agrupamento de projetos
let customProjectRules = [];
try {
  if (config.projectsConfigPath && fs.existsSync(config.projectsConfigPath)) {
    const parsed = JSON.parse(fs.readFileSync(config.projectsConfigPath, 'utf8'));
    if (Array.isArray(parsed.rules)) customProjectRules = parsed.rules;
  }
} catch (err) {
  console.warn('[Garage Drive] Falha ao ler PROJECTS_CONFIG_PATH:', err.message);
}

// Cache e fila de miniaturas de vídeo (extração via capa irmã / metadado attached_pic / quadro 0)
fs.mkdirSync(config.thumbCacheDir, { recursive: true });
const FFMPEG_BIN =
  ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => fs.existsSync(p)) || 'ffmpeg';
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
// 2. Autenticação HTTP Basic embutida (opcional)
// ---------------------------------------------------------------------------
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkBuiltInAuth(req, res) {
  if (!config.authUser || !config.authPass) return true;
  const header = req.headers.authorization || '';
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep !== -1) {
      const user = decoded.slice(0, sep);
      const pass = decoded.slice(sep + 1);
      if (safeEqual(user, config.authUser) && safeEqual(pass, config.authPass)) {
        return true;
      }
    }
  }
  res.writeHead(401, {
    'WWW-Authenticate': `Basic realm="${config.appName}"`,
    'Content-Type': 'text/plain; charset=utf-8',
  });
  res.end('Autenticação necessária.');
  return false;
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
        timeout: 180_000,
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
      // 1. Capa irmã na mesma pasta (ex.: capa.jpg ao lado de video.mp4)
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

      // Usa endpoint interno (loopback 127.0.0.1:3900 quando no servidor -> milissegundos!)
      const presignedInternal = createPresignedUrl(bucket, key, 600, false, true);

      // 2. Capa embutida nos metadados (attached_pic)
      const gotAttached = await runFfmpeg(
        ['-y', '-v', 'error', '-user_agent', 'Mozilla/5.0', '-i', presignedInternal, '-map', '0:v:m:attached_pic', '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', tmpPath],
        12_000
      );
      if (gotAttached && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 500) {
        fs.renameSync(tmpPath, cachePath);
        return cachePath;
      }

      // 3. Quadro 0 do vídeo (fallback em 1,2s se quadro 0 for tela preta < 2.5 KB)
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
  if (['zst', 'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'sqlite', 'db', 'sql', 'bundle'].includes(ext)) return 'backup';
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
  // 1. Regras customizadas do usuário (projects.json)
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

  // 2. Descoberta automática por pasta de 1º nível ou nome do bucket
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

async function listAllObjectsInBucket(bucket) {
  const objects = [];
  let continuationToken = null;
  let pages = 0;

  while (pages < 100) {
    pages += 1;
    const queryParams = { 'list-type': '2', 'max-keys': '1000' };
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

async function buildOverview(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && overviewCache.data && now - overviewCache.ts < OVERVIEW_CACHE_TTL_MS) {
    return overviewCache.data;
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
    buckets: bucketStats,
    projects,
    objects: allObjects,
    folderMarkers,
  };

  overviewCache = { ts: now, data };
  return data;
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

// ---------------------------------------------------------------------------
// 7. Helpers HTTP & Assets Estáticos
// ---------------------------------------------------------------------------
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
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

const STATIC_FILES = {
  '/': { file: path.join(__dirname, 'index.html'), mime: 'text/html; charset=utf-8' },
  '/index.html': { file: path.join(__dirname, 'index.html'), mime: 'text/html; charset=utf-8' },
  '/css/styles.css': { file: path.join(__dirname, 'css', 'styles.css'), mime: 'text/css; charset=utf-8' },
  '/js/format.js': { file: path.join(__dirname, 'js', 'format.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/api.js': { file: path.join(__dirname, 'js', 'api.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/ui.js': { file: path.join(__dirname, 'js', 'ui.js'), mime: 'application/javascript; charset=utf-8' },
  '/js/app.js': { file: path.join(__dirname, 'js', 'app.js'), mime: 'application/javascript; charset=utf-8' },
};

// ---------------------------------------------------------------------------
// 8. Router Principal
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${config.host}:${config.port}`);
    const pathname = urlObj.pathname;

    // Health check liberado para monitoramento local (sem expor segredos)
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'garage-drive',
        appName: config.appName,
        configured: Boolean(config.accessKeyId && config.secretAccessKey),
      });
      return;
    }

    // Autenticação opcional embutida
    if (!checkBuiltInAuth(req, res)) return;

    // Logo (customizada via env ou SVG padrão open-source)
    if (req.method === 'GET' && pathname === '/assets/logo-dark') {
      const logo = resolveLogoAsset();
      res.writeHead(200, { 'Content-Type': logo.mime, 'Cache-Control': 'public, max-age=86400' });
      fs.createReadStream(logo.file).pipe(res);
      return;
    }

    // Static assets
    if (req.method === 'GET' && STATIC_FILES[pathname]) {
      const target = STATIC_FILES[pathname];
      if (!fs.existsSync(target.file)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': target.mime, 'Cache-Control': 'no-cache' });
      fs.createReadStream(target.file).pipe(res);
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

    // GET /api/overview
    if (req.method === 'GET' && pathname === '/api/overview') {
      const refresh = urlObj.searchParams.get('refresh') === '1';
      const overview = await buildOverview(refresh);
      sendJson(res, 200, overview);
      return;
    }

    // POST /api/buckets
    if (req.method === 'POST' && pathname === '/api/buckets') {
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
        if (key && uploadId) {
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

      // GET /api/buckets/:bucket/object?key=&download=
      if (req.method === 'GET' && action === 'object') {
        const key = urlObj.searchParams.get('key') || '';
        if (!key) {
          sendJson(res, 400, { error: 'Parâmetro key obrigatório.' });
          return;
        }
        const download = urlObj.searchParams.get('download') === '1';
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
        try {
          const thumbPath = await getOrCreateVideoThumbnail(bucket, key, etag);
          const stat = fs.statSync(thumbPath);
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(stat.size),
            'Cache-Control': 'public, max-age=604800, immutable',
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
        if (!recursive) {
          const delRes = await s3Request({ method: 'DELETE', bucket, key });
          if (delRes.status >= 400) throw parseS3Error(delRes);
          overviewCache.ts = 0;
          sendJson(res, 200, { ok: true, deleted: 1 });
          return;
        }
        const prefix = key.endsWith('/') ? key : `${key}/`;
        const all = await listAllObjectsInBucket(bucket);
        const targets = all.filter((o) => o.key.startsWith(prefix));
        for (const t of targets) {
          const delRes = await s3Request({ method: 'DELETE', bucket, key: t.key });
          if (delRes.status >= 400) throw parseS3Error(delRes);
        }
        overviewCache.ts = 0;
        sendJson(res, 200, { ok: true, deleted: targets.length });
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
  console.log(`\n  ${config.appName} pronto em: http://${config.host}:${config.port}`);
  console.log(`  Endpoint S3 interno:     ${config.endpoint} (região: ${config.region})`);
  console.log(`  Endpoint S3 público:     ${config.publicEndpoint}`);
  console.log(`  Credenciais:             ${config.accessKeyId ? config.accessKeyId.slice(0, 10) + '...' : 'NÃO CONFIGURADAS'}\n`);
});
