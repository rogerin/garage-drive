/**
 * Cliente API do Garage Drive (/api/*)
 * Inclui upload multipart em blocos de 20 MB, operações em lote, links curtos (/s/) e inspetor de backups
 */

const CHUNK_SIZE = 20 * 1024 * 1024; // 20 MB por parte

export function redirectToLogin() {
  const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.location.href = `/login?next=${encodeURIComponent(next)}`;
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    redirectToLogin();
    throw new Error(data.error || 'Sessão expirada.');
  }
  if (!res.ok) {
    throw new Error(data.error || `Falha HTTP ${res.status}`);
  }
  return data;
}

function sendJsonRequest(url, method, body) {
  return requestJson(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
}

// Conta, usuários e compartilhamento interno de pastas
export function fetchMe() {
  return requestJson('/api/auth/me');
}

export function logout() {
  return sendJsonRequest('/api/auth/logout', 'POST', {});
}

export function changeOwnPassword(currentPassword, newPassword) {
  return sendJsonRequest('/api/auth/password', 'POST', { currentPassword, newPassword });
}

export function fetchUserDirectory() {
  return requestJson('/api/users');
}

export function fetchAdminUsers() {
  return requestJson('/api/admin/users');
}

export function createUserAdmin(body) {
  return sendJsonRequest('/api/admin/users', 'POST', body);
}

export function updateUserAdmin(username, patch) {
  return sendJsonRequest(`/api/admin/users/${encodeURIComponent(username)}`, 'PATCH', patch);
}

export function deleteUserAdmin(username) {
  return requestJson(`/api/admin/users/${encodeURIComponent(username)}`, { method: 'DELETE' });
}

export function fetchGrants() {
  return requestJson('/api/grants');
}

export function createGrant({ bucket, prefix, grantees, permission }) {
  return sendJsonRequest('/api/grants', 'POST', { bucket, prefix, grantees, permission });
}

export function revokeGrant(id) {
  return requestJson(`/api/grants/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// Integração Google Drive (conexão, navegador de pastas e sincronizações)
export function fetchGoogleStatus() {
  return requestJson('/api/google/status');
}

export function disconnectGoogle() {
  return sendJsonRequest('/api/google/disconnect', 'POST', {});
}

export function fetchGoogleFolders(parent = 'root') {
  return requestJson(`/api/google/folders?parent=${encodeURIComponent(parent)}`);
}

export function createGoogleSync(body) {
  return sendJsonRequest('/api/google/syncs', 'POST', body);
}

export function runGoogleSync(id) {
  return sendJsonRequest(`/api/google/syncs/${encodeURIComponent(id)}/run`, 'POST', {});
}

export function updateGoogleSync(id, patch) {
  return sendJsonRequest(`/api/google/syncs/${encodeURIComponent(id)}`, 'PATCH', patch);
}

export function deleteGoogleSync(id) {
  return requestJson(`/api/google/syncs/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function fetchPickerConfig() {
  return requestJson('/api/google/picker');
}

export function createGoogleImport(body) {
  return sendJsonRequest('/api/google/imports', 'POST', body);
}

// YouTube, IA (Gemini) e notificações push (Firebase)
export function publishToYouTube(body) {
  return sendJsonRequest('/api/youtube/uploads', 'POST', body);
}

export function fetchAiSummary(bucket, key) {
  return requestJson(`/api/ai/summary?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(key)}`);
}

export function generateAiSummary(bucket, key) {
  return sendJsonRequest(`/api/ai/summary?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(key)}`, 'POST', {});
}

export function fetchPushConfig() {
  return requestJson('/api/push/config');
}

export function subscribePush(token) {
  return sendJsonRequest('/api/push/subscribe', 'POST', { token });
}

// Chaves de API para agentes de IA (prompt da skill de envio e backup)
export function fetchAgentTokens() {
  return requestJson('/api/agent/tokens');
}

export function createAgentToken(body) {
  return sendJsonRequest('/api/agent/tokens', 'POST', body);
}

export function revokeAgentToken(id) {
  return requestJson(`/api/agent/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// Painel do time, avisos diretos, SMTP, preferências e edição de texto
export function fetchTeamReport() {
  return requestJson('/api/admin/team');
}

export function sendTeamNotification(body) {
  return sendJsonRequest('/api/admin/notify', 'POST', body);
}

export function fetchSmtpSettings() {
  return requestJson('/api/admin/settings/smtp');
}

export function saveSmtpSettings(body) {
  return sendJsonRequest('/api/admin/settings/smtp', 'PUT', body);
}

export function sendSmtpTest(to) {
  return sendJsonRequest('/api/admin/settings/smtp/test', 'POST', { to });
}

export function updatePreferences(patch) {
  return sendJsonRequest('/api/auth/preferences', 'PATCH', patch);
}

export function saveTextFile(bucket, key, content, etag) {
  return sendJsonRequest(`/api/buckets/${encodeURIComponent(bucket)}/text?key=${encodeURIComponent(key)}`, 'PUT', { content, etag });
}

export async function fetchObjectArrayBuffer(bucket, key) {
  const res = await fetch(getObjectStreamUrl(bucket, key, false));
  if (!res.ok) throw new Error(`Falha ao ler o arquivo (${res.status})`);
  return res.arrayBuffer();
}

export async function fetchFullText(bucket, key) {
  const res = await fetch(getObjectStreamUrl(bucket, key, false), { cache: 'no-store' });
  if (!res.ok) throw new Error(`Falha ao ler o arquivo (${res.status})`);
  return { text: await res.text(), etag: (res.headers.get('etag') || '').replace(/"/g, '') };
}

export function sendTestPush() {
  return sendJsonRequest('/api/push/test', 'POST', {});
}

export function fetchOverview(forceRefresh = false) {
  return requestJson(`/api/overview${forceRefresh ? '?refresh=1' : ''}`);
}

export function createBucket(name) {
  return requestJson('/api/buckets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export function createFolder(bucket, folderPath) {
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/folder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: folderPath }),
  });
}

export function moveObject(sourceBucket, sourceKey, targetBucket, targetKey) {
  return requestJson(`/api/buckets/${encodeURIComponent(sourceBucket)}/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceKey, targetBucket, targetKey }),
  });
}

export function deleteObject(bucket, key, recursive = false) {
  const qs = new URLSearchParams({ key, recursive: recursive ? '1' : '0' });
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/object?${qs}`, {
    method: 'DELETE',
  });
}

export function bulkDeleteObjects(items) {
  return requestJson('/api/bulk/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
}

export function bulkMoveObjects(items, targetBucket, targetPrefix) {
  return requestJson('/api/bulk/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items, targetBucket, targetPrefix }),
  });
}

export function bulkPresignObjects(items, expires = 86400) {
  return requestJson('/api/bulk/presign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items, expires }),
  });
}

export function triggerStreamingZipDownload(payload) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = '/api/zip';
  form.style.display = 'none';
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'payload';
  input.value = JSON.stringify(payload);
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  setTimeout(() => form.remove(), 2000);
}

export function getFolderZipUrl(bucket, prefix = '') {
  const qs = new URLSearchParams({ prefix });
  return `/api/buckets/${encodeURIComponent(bucket)}/zip?${qs}`;
}

export function fetchShares() {
  return requestJson('/api/shares');
}

export function createShare(body) {
  return requestJson('/api/shares', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function revokeShare(code) {
  return requestJson(`/api/shares/${encodeURIComponent(code)}`, {
    method: 'DELETE',
  });
}

export function fetchArchiveListing(bucket, key, etag = '') {
  const qs = new URLSearchParams({ key, etag: etag || '' });
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/archive/list?${qs}`);
}

export function getArchiveExtractUrl(bucket, key, entry) {
  const qs = new URLSearchParams({ key, entry });
  return `/api/buckets/${encodeURIComponent(bucket)}/archive/extract?${qs}`;
}

export function fetchFileReview(bucket, key) {
  const qs = new URLSearchParams({ key });
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/review?${qs}`);
}

export function setFileReviewStatusApi(bucket, key, status, author = 'Time') {
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/review/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, status, author }),
  });
}

export function addFileReviewCommentApi(bucket, key, { author, text, timestampSec }) {
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/review/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, author, text, timestampSec }),
  });
}

export function toggleFileReviewCommentApi(bucket, key, commentId, resolved) {
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/review/comment`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, commentId, resolved }),
  });
}

export function deleteFileReviewCommentApi(bucket, key, commentId) {
  const qs = new URLSearchParams({ key, commentId });
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/review/comment?${qs}`, {
    method: 'DELETE',
  });
}

export function generateReviewBriefing(payload) {
  return requestJson('/api/reviews/briefing', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function presignObject(bucket, key, expires = 86400, download = false) {
  const qs = new URLSearchParams({
    key,
    expires: String(expires),
    download: download ? '1' : '0',
  });
  return requestJson(`/api/buckets/${encodeURIComponent(bucket)}/presign?${qs}`);
}

export function getObjectStreamUrl(bucket, key, download = false) {
  const qs = new URLSearchParams({ key, download: download ? '1' : '0' });
  return `/api/buckets/${encodeURIComponent(bucket)}/object?${qs}`;
}

export function getVideoThumbUrl(bucket, key, etag = '') {
  const qs = new URLSearchParams({ key, etag: etag || '' });
  return `/api/buckets/${encodeURIComponent(bucket)}/thumb?${qs}`;
}

export async function fetchTextPreview(bucket, key) {
  const res = await fetch(getObjectStreamUrl(bucket, key, false), {
    headers: { Range: 'bytes=0-131071' },
  });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Falha ao ler conteúdo (${res.status})`);
  }
  const text = await res.text();
  return text.length >= 131071 ? `${text}\n\n… (prévia limitada aos primeiros 128 KB)` : text;
}

function xhrSend(method, url, body, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [k, v] of Object.entries(headers || {})) {
      if (v) xhr.setRequestHeader(k, v);
    }
    xhr.upload.addEventListener('progress', (evt) => {
      if (evt.lengthComputable && typeof onProgress === 'function') {
        onProgress(evt.loaded, evt.total);
      }
    });
    xhr.addEventListener('load', () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        // ignore
      }
      if (xhr.status === 401) {
        redirectToLogin();
        reject(new Error('Sessão expirada.'));
      } else if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.error || `Erro no upload (HTTP ${xhr.status})`));
      }
    });
    xhr.addEventListener('error', () => reject(new Error('Erro de rede durante o upload.')));
    xhr.addEventListener('abort', () => reject(new Error('Upload cancelado.')));
    xhr.send(body);
  });
}

export async function uploadFileWithProgress(bucket, key, file, onProgress) {
  const encBucket = encodeURIComponent(bucket);

  if (file.size <= CHUNK_SIZE) {
    const qs = new URLSearchParams({ key });
    return xhrSend(
      'POST',
      `/api/buckets/${encBucket}/upload?${qs}`,
      file,
      file.type ? { 'X-File-Content-Type': file.type } : {},
      (loaded, total) => {
        if (typeof onProgress === 'function') onProgress(Math.round((loaded / (total || 1)) * 100), loaded, total);
      }
    );
  }

  const init = await requestJson(`/api/buckets/${encBucket}/multipart/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, contentType: file.type || undefined }),
  });

  const uploadId = init.uploadId;
  const partSize = init.partSize || CHUNK_SIZE;
  const totalParts = Math.ceil(file.size / partSize);
  const parts = [];
  let uploadedBase = 0;

  try {
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      const start = (partNumber - 1) * partSize;
      const end = Math.min(start + partSize, file.size);
      const blob = file.slice(start, end);
      const qs = new URLSearchParams({ key, uploadId, partNumber: String(partNumber) });

      const partRes = await xhrSend(
        'PUT',
        `/api/buckets/${encBucket}/multipart/part?${qs}`,
        blob,
        {},
        (loaded) => {
          const overall = Math.min(file.size, uploadedBase + loaded);
          if (typeof onProgress === 'function') {
            onProgress(Math.min(99, Math.round((overall / file.size) * 100)), overall, file.size);
          }
        }
      );

      uploadedBase += blob.size;
      parts.push({ partNumber, etag: partRes.etag });
    }

    const done = await requestJson(`/api/buckets/${encBucket}/multipart/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, uploadId, parts }),
    });
    if (typeof onProgress === 'function') onProgress(100, file.size, file.size);
    return done;
  } catch (err) {
    await requestJson(`/api/buckets/${encBucket}/multipart/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, uploadId }),
    }).catch(() => {});
    throw err;
  }
}
