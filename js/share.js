/**
 * Portal Público de Entrega & Recebimento (/s/:code)
 * Suporta player de vídeo/imagem/PDF, download em .zip e upload multipart para links de recebimento (Drop Request)
 */

import {
  CATEGORY_LABELS,
  categoryIconSvg,
  escapeHtml,
  formatBytes,
  formatDate,
  formatNumber,
  formatRelativeDate,
  getExtension,
} from './format.js';

const CHUNK_SIZE = 20 * 1024 * 1024;
const mainEl = document.getElementById('share-main');
const actionsEl = document.getElementById('share-topbar-actions');
const fallbackEl = document.getElementById('share-brand-fallback');
const toastContainer = document.getElementById('toast-container');

function toast(msg, type = 'info') {
  const d = document.createElement('div');
  d.className = `toast ${type}`;
  d.textContent = msg;
  toastContainer.appendChild(d);
  setTimeout(() => d.remove(), 4200);
}

function getShareCode() {
  const m = window.location.pathname.match(/^\/s\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : '';
}

function pubObjectUrl(code, bucket, key, download = false) {
  const qs = new URLSearchParams({ bucket, key, download: download ? '1' : '0' });
  return `/api/public/shares/${encodeURIComponent(code)}/object?${qs}`;
}

function pubThumbUrl(code, bucket, key, etag = '') {
  const qs = new URLSearchParams({ bucket, key, etag: etag || '' });
  return `/api/public/shares/${encodeURIComponent(code)}/thumb?${qs}`;
}

function xhrSend(method, url, body, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [k, v] of Object.entries(headers || {})) {
      if (v) xhr.setRequestHeader(k, v);
    }
    xhr.upload.addEventListener('progress', (evt) => {
      if (evt.lengthComputable && typeof onProgress === 'function') onProgress(evt.loaded, evt.total);
    });
    xhr.addEventListener('load', () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || `Erro HTTP ${xhr.status}`));
    });
    xhr.addEventListener('error', () => reject(new Error('Falha de rede no envio.')));
    xhr.send(body);
  });
}

async function uploadPublicFile(code, file, relPath, onProgress) {
  const base = `/api/public/shares/${encodeURIComponent(code)}`;
  if (file.size <= CHUNK_SIZE) {
    const qs = new URLSearchParams({ relPath });
    return xhrSend(
      'POST',
      `${base}/upload?${qs}`,
      file,
      file.type ? { 'X-File-Content-Type': file.type } : {},
      (loaded, total) => onProgress(Math.round((loaded / (total || 1)) * 100))
    );
  }

  const initRes = await fetch(`${base}/multipart/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ relPath, contentType: file.type || undefined }),
  }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });

  const { uploadId, partSize = CHUNK_SIZE } = initRes;
  const totalParts = Math.ceil(file.size / partSize);
  const parts = [];
  let sentBase = 0;

  try {
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      const start = (partNumber - 1) * partSize;
      const end = Math.min(start + partSize, file.size);
      const blob = file.slice(start, end);
      const qs = new URLSearchParams({ relPath, uploadId, partNumber: String(partNumber) });
      const pRes = await xhrSend('PUT', `${base}/multipart/part?${qs}`, blob, {}, (loaded) => {
        onProgress(Math.min(99, Math.round(((sentBase + loaded) / file.size) * 100)));
      });
      sentBase += blob.size;
      parts.push({ partNumber, etag: pRes.etag });
    }
    const compRes = await fetch(`${base}/multipart/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relPath, uploadId, parts }),
    });
    const compJson = await compRes.json().catch(() => ({}));
    if (!compRes.ok) throw new Error(compJson.error || 'Falha ao concluir multipart');
    onProgress(100);
    return compJson;
  } catch (err) {
    await fetch(`${base}/multipart/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relPath, uploadId }),
    }).catch(() => {});
    throw err;
  }
}

let activePreviewIdx = 0;
let currentShareData = null;

function renderHeroStage(code, file) {
  if (!file) return '';
  const streamUrl = pubObjectUrl(code, file.bucket, file.key, false);
  const dlUrl = pubObjectUrl(code, file.bucket, file.key, true);
  const ext = getExtension(file.key);

  let media = '';
  if (file.category === 'video') {
    media = `<video controls preload="metadata" poster="${escapeHtml(pubThumbUrl(code, file.bucket, file.key, file.etag))}" src="${escapeHtml(streamUrl)}"></video>`;
  } else if (file.category === 'image') {
    media = `<img src="${escapeHtml(streamUrl)}" alt="${escapeHtml(file.name)}" />`;
  } else if (file.category === 'audio') {
    media = `<audio controls preload="metadata" src="${escapeHtml(streamUrl)}" style="width:100%;max-width:540px"></audio>`;
  } else if (ext === 'pdf') {
    media = `<iframe src="${escapeHtml(streamUrl)}" title="${escapeHtml(file.name)}"></iframe>`;
  } else {
    media = `
      <div class="share-generic-box">
        <div style="color:var(--brand-cyan);margin-bottom:10px">${categoryIconSvg(file.category, 48)}</div>
        <div style="font-size:16px;font-weight:600">${escapeHtml(file.name)}</div>
        <div style="opacity:0.75;margin-top:4px">${formatBytes(file.size)} • ${escapeHtml(CATEGORY_LABELS[file.category] || 'Arquivo')}</div>
      </div>
    `;
  }

  return `
    <section class="share-player-card">
      <div class="share-player-stage">${media}</div>
      <div class="share-player-bar">
        <div>
          <div class="share-player-title">${escapeHtml(file.relPath || file.name)}</div>
          <div class="share-player-sub">${formatBytes(file.size)} • Modificado em ${formatDate(file.lastModified)}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <a class="btn-primary-cyan" href="${escapeHtml(dlUrl)}" download="${escapeHtml(file.name)}" style="width:auto;text-decoration:none">
            Baixar Arquivo (${formatBytes(file.size)})
          </a>
        </div>
      </div>
    </section>
  `;
}

function renderShareView(data) {
  currentShareData = data;
  const { share, files, brand } = data;
  if (brand?.appName) {
    document.title = `${share.title} — ${brand.appName}`;
    fallbackEl.textContent = brand.appName;
  }

  const totalBytes = files.reduce((a, b) => a + (b.size || 0), 0);
  const zipUrl = `/api/public/shares/${encodeURIComponent(share.code)}/zip`;

  actionsEl.innerHTML =
    files.length > 1
      ? `<a class="btn-primary-cyan" href="${escapeHtml(zipUrl)}" style="width:auto;text-decoration:none">Baixar Tudo (.zip • ${formatBytes(totalBytes)})</a>`
      : files.length === 1
      ? `<a class="btn-primary-cyan" href="${escapeHtml(pubObjectUrl(share.code, files[0].bucket, files[0].key, true))}" download="${escapeHtml(files[0].name)}" style="width:auto;text-decoration:none">Baixar (${formatBytes(files[0].size)})</a>`
      : '';

  const expBadge = share.expiresAt
    ? `<span class="status-pill status-info"><span class="status-dot"></span>Válido até ${formatDate(share.expiresAt)}</span>`
    : `<span class="status-pill status-success"><span class="status-dot"></span>Link permanente</span>`;

  const selected = files[activePreviewIdx] || files[0] || null;

  const uploadBoxHtml = share.allowUpload
    ? `
      <section class="share-upload-card">
        <div class="section-heading">
          <div class="section-heading-left">
            <span class="section-num">↑</span>
            <h2>Enviar arquivos para esta pasta</h2>
          </div>
        </div>
        <div id="pub-dropzone" class="upload-dropzone">
          <p class="dropzone-title">Arraste arquivos aqui ou selecione no seu dispositivo</p>
          <p class="dropzone-sub">Suporta vídeos grandes e pacotes pesados (envio multipart automático em blocos de 20 MB).</p>
          <div class="dropzone-buttons">
            <button id="pub-pick-files" class="btn-primary-navy" type="button">Selecionar Arquivos</button>
            <input id="pub-input-files" type="file" multiple class="hidden" />
          </div>
        </div>
        <div id="pub-upload-list" class="upload-queue-list" style="margin-top:10px"></div>
      </section>
    `
    : '';

  const galleryHtml =
    files.length > 1
      ? `
        <section class="section-block" style="margin-top:24px">
          <div class="section-heading">
            <div class="section-heading-left">
              <span class="section-num">${formatNumber(files.length)}</span>
              <h2>Arquivos incluídos nesta entrega</h2>
            </div>
            <span class="section-sub">Total: ${formatBytes(totalBytes)} (use ← / → para navegar)</span>
          </div>
          <div class="files-grid">
            ${files
              .map((f, idx) => {
                const ext = getExtension(f.key) || 'arq';
                let thumb = `<div class="file-type-art">${categoryIconSvg(f.category, 32)}<span class="file-ext-tag">.${escapeHtml(ext)}</span></div>`;
                if (f.category === 'image' && f.size < 15 * 1024 * 1024) {
                  thumb = `<img src="${escapeHtml(pubObjectUrl(share.code, f.bucket, f.key, false))}" alt="${escapeHtml(f.name)}" loading="lazy" />`;
                } else if (f.category === 'video') {
                  thumb = `
                    <img src="${escapeHtml(pubThumbUrl(share.code, f.bucket, f.key, f.etag))}" alt="" loading="lazy" class="video-cover-img" onerror="this.style.display='none'" />
                    <span class="video-play-badge">▶ .${escapeHtml(ext)}</span>
                  `;
                }
                return `
                  <article class="file-card${idx === activePreviewIdx ? ' selected' : ''}" data-pick-idx="${idx}">
                    <div class="file-thumb">${thumb}</div>
                    <div class="file-card-body">
                      <div class="file-card-name" title="${escapeHtml(f.relPath || f.name)}">${escapeHtml(f.relPath || f.name)}</div>
                      <div class="file-card-foot">
                        <span>${formatBytes(f.size)}</span>
                        <a href="${escapeHtml(pubObjectUrl(share.code, f.bucket, f.key, true))}" download="${escapeHtml(f.name)}" data-stop="1" class="text-btn">Baixar</a>
                      </div>
                    </div>
                  </article>
                `;
              })
              .join('')}
          </div>
        </section>
      `
      : '';

  mainEl.innerHTML = `
    <div class="share-header-card">
      <div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
          ${expBadge}
          <span class="mini-chip">${formatNumber(files.length)} arquivo(s) • ${formatBytes(totalBytes)}</span>
        </div>
        <h1 class="share-title">${escapeHtml(share.title)}</h1>
        ${share.note ? `<p class="share-note">${escapeHtml(share.note)}</p>` : ''}
      </div>
    </div>
    ${selected ? renderHeroStage(share.code, selected) : !share.allowUpload ? `<div class="empty-state"><h3>Nenhum arquivo nesta entrega ainda</h3></div>` : ''}
    ${uploadBoxHtml}
    ${galleryHtml}
  `;

  bindShareInteractions(share.code);
}

function bindShareInteractions(code) {
  mainEl.querySelectorAll('[data-pick-idx]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-stop="1"]')) return;
      activePreviewIdx = Number(card.dataset.pickIdx) || 0;
      renderShareView(currentShareData);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  const pickBtn = document.getElementById('pub-pick-files');
  const fileInput = document.getElementById('pub-input-files');
  const dropzone = document.getElementById('pub-dropzone');
  const listEl = document.getElementById('pub-upload-list');

  if (!pickBtn || !fileInput || !dropzone) return;

  const handleFiles = async (fileList) => {
    const arr = Array.from(fileList || []);
    if (!arr.length) return;
    for (const file of arr) {
      const row = document.createElement('div');
      row.className = 'queue-item';
      row.innerHTML = `
        <div class="queue-item-top">
          <span class="queue-item-name">${escapeHtml(file.name)} (${formatBytes(file.size)})</span>
          <span class="status-pill status-attention" data-st>Enviando 0%</span>
        </div>
        <div class="queue-bar-track"><div class="queue-bar-fill" data-bar style="width:0%"></div></div>
      `;
      listEl.prepend(row);
      const st = row.querySelector('[data-st]');
      const bar = row.querySelector('[data-bar]');
      try {
        await uploadPublicFile(code, file, file.name, (pct) => {
          st.textContent = `Enviando ${pct}%`;
          bar.style.width = `${pct}%`;
        });
        st.className = 'status-pill status-success';
        st.textContent = 'Enviado!';
        toast(`"${file.name}" enviado com sucesso!`, 'success');
      } catch (err) {
        st.className = 'status-pill status-error';
        st.textContent = 'Erro';
        toast(err.message, 'error');
      }
    }
    await loadShare(false);
  };

  pickBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => {
    handleFiles(e.target.files);
    e.target.value = '';
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    handleFiles(e.dataTransfer?.files);
  });
}

document.addEventListener('keydown', (e) => {
  if (!currentShareData || !currentShareData.files || currentShareData.files.length <= 1) return;
  if (e.key === 'ArrowRight') {
    activePreviewIdx = (activePreviewIdx + 1) % currentShareData.files.length;
    renderShareView(currentShareData);
  } else if (e.key === 'ArrowLeft') {
    activePreviewIdx = (activePreviewIdx - 1 + currentShareData.files.length) % currentShareData.files.length;
    renderShareView(currentShareData);
  }
});

async function loadShare(countView = true) {
  const code = getShareCode();
  if (!code) {
    mainEl.innerHTML = `<div class="empty-state"><h3>Link inválido</h3></div>`;
    return;
  }
  try {
    const res = await fetch(`/api/public/shares/${encodeURIComponent(code)}${countView ? '?countView=1' : ''}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      mainEl.innerHTML = `
        <div class="empty-state">
          <h3>Link indisponível</h3>
          <p>${escapeHtml(data.error || 'Este link não existe ou expirou.')}</p>
        </div>
      `;
      return;
    }
    renderShareView(data);
  } catch (err) {
    mainEl.innerHTML = `<div class="empty-state"><h3>Erro de conexão</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

loadShare(true);
