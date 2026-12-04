/**
 * Portal Público de Entrega, Review estilo Frame.io & Recebimento (/s/:code)
 * - Player com marcadores clicáveis na timeline, auto-pause ao comentar no segundo exato e aprovação em 1 clique
 * - Exportação de Briefing de Ajustes em Markdown e upload multipart para links Drop Request
 */

import {
  CATEGORY_LABELS,
  REVIEW_STATUS_META,
  categoryIconSvg,
  escapeHtml,
  formatBytes,
  formatDate,
  formatMediaTimestamp,
  formatNumber,
  formatRelativeDate,
  getExtension,
} from './format.js';

const CHUNK_SIZE = 20 * 1024 * 1024;
const REVIEWER_NAME_KEY = 'garage-drive:reviewer-name';
const SHARE_HOWTO_SEEN_KEY = 'garage-drive:share-howto-seen-v1';
let forceShowHowto = false;

const mainEl = document.getElementById('share-main');
const actionsEl = document.getElementById('share-topbar-actions');
const fallbackEl = document.getElementById('share-brand-fallback');
const toastContainer = document.getElementById('toast-container');

let activePreviewIdx = 0;
let currentShareData = null;
let currentMediaDuration = 0;
let capturedTimestampSec = 0;

function toast(msg, type = 'info') {
  const d = document.createElement('div');
  d.className = `toast ${type}`;
  d.textContent = msg;
  toastContainer.appendChild(d);
  setTimeout(() => d.remove(), 4200);
}

async function copyText(text, label = 'Texto') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copiado para a área de transferência!`, 'success');
  } catch {
    toast(`Copie manualmente: ${text}`, 'info');
  }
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

async function postShareJson(code, subPath, method, body) {
  const res = await fetch(`/api/public/shares/${encodeURIComponent(code)}${subPath}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return data;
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

  const initRes = await postShareJson(code, '/multipart/init', 'POST', {
    relPath,
    contentType: file.type || undefined,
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
    const compJson = await postShareJson(code, '/multipart/complete', 'POST', { relPath, uploadId, parts });
    onProgress(100);
    return compJson;
  } catch (err) {
    await postShareJson(code, '/multipart/abort', 'POST', { relPath, uploadId }).catch(() => {});
    throw err;
  }
}

function renderTimelineMarkersHtml(comments, duration) {
  if (!duration || duration <= 0) return '';
  return (comments || [])
    .filter((c) => c.timestampSec !== null && c.timestampSec !== undefined)
    .map((c) => {
      const pct = Math.max(0.5, Math.min(99.5, (Number(c.timestampSec) / duration) * 100));
      const label = `${formatMediaTimestamp(c.timestampSec)} — ${c.author}: ${c.text}`;
      return `<button
        type="button"
        class="timeline-pin${c.resolved ? ' resolved' : ''}"
        style="left:${pct.toFixed(2)}%"
        data-seek-sec="${c.timestampSec}"
        title="${escapeHtml(label)}"
      ></button>`;
    })
    .join('');
}

function renderReviewSidebarHtml(file, allowReview) {
  if (!file || !allowReview) return '';
  const rev = file.review || { status: 'none', comments: [] };
  const comments = rev.comments || [];
  const isTimeMedia = file.category === 'video' || file.category === 'audio';
  const savedAuthor = localStorage.getItem(REVIEWER_NAME_KEY) || '';

  return `
    <aside class="share-review-panel">
      <div class="share-review-head">
        <div>
          <span class="modal-kicker">REVISÃO &amp; APROVAÇÃO</span>
          <h3 style="margin:2px 0 0;font-family:var(--font-display);font-size:15.5px">Feedback da Entrega</h3>
        </div>
        <span class="mini-chip">${formatNumber(comments.filter((c) => !c.resolved).length)} abertos</span>
      </div>

      <div class="review-status-group" role="group" aria-label="Decisão de aprovação">
        <button
          type="button"
          class="rev-decision-btn pending${rev.status === 'pending' ? ' active' : ''}"
          data-set-status="pending"
        >
          ⏳ Em Revisão
        </button>
        <button
          type="button"
          class="rev-decision-btn changes${rev.status === 'changes' ? ' active' : ''}"
          data-set-status="changes"
        >
          🛠️ Pedir Ajuste
        </button>
        <button
          type="button"
          class="rev-decision-btn approved${rev.status === 'approved' ? ' active' : ''}"
          data-set-status="approved"
        >
          ✓ Aprovar
        </button>
      </div>

      <div id="share-comments-list" class="review-comments-list">
        ${
          comments.length === 0
            ? `<div class="review-empty-msg">Nenhum comentário ainda. ${isTimeMedia ? 'Dê play e clique abaixo para comentar no segundo exato do vídeo!' : 'Deixe sua observação abaixo ou aprove em 1 clique.'}</div>`
            : comments
                .map(
                  (c) => `
                  <div class="review-comment-card${c.resolved ? ' resolved' : ''}">
                    <div class="review-comment-top">
                      <div style="display:flex;align-items:center;gap:6px;min-width:0">
                        ${
                          c.timestampSec !== null
                            ? `<button type="button" class="ts-jump-pill" data-seek-sec="${c.timestampSec}" title="Pular para ${formatMediaTimestamp(c.timestampSec)}">▶ ${formatMediaTimestamp(c.timestampSec)}</button>`
                            : ''
                        }
                        <strong class="review-author">${escapeHtml(c.author)}</strong>
                      </div>
                      <div style="display:flex;align-items:center;gap:6px">
                        <span class="review-time">${formatRelativeDate(c.createdAt)}</span>
                        <button
                          type="button"
                          class="rev-resolve-btn${c.resolved ? ' done' : ''}"
                          data-toggle-resolve="${escapeHtml(c.id)}"
                          data-next-resolved="${c.resolved ? '0' : '1'}"
                          title="${c.resolved ? 'Reabrir ajuste' : 'Marcar ajuste como resolvido'}"
                        >
                          ${c.resolved ? 'Reabrir' : '✓ Resolver'}
                        </button>
                      </div>
                    </div>
                    <p class="review-comment-text">${escapeHtml(c.text)}</p>
                  </div>
                `
                )
                .join('')
        }
      </div>

      <form id="share-comment-form" class="review-composer">
        <div class="review-composer-meta">
          <input
            id="share-reviewer-name"
            type="text"
            class="input-control review-name-input"
            placeholder="Seu nome"
            value="${escapeHtml(savedAuthor)}"
            required
          />
          ${
            isTimeMedia
              ? `<label class="ts-pin-toggle" title="Grava o segundo atual do player junto com o comentário">
                  <input id="share-pin-ts-check" type="checkbox" checked />
                  <span id="share-pin-ts-label">⏱ 00:00</span>
                </label>`
              : ''
          }
        </div>
        <div class="review-composer-row">
          <textarea
            id="share-comment-input"
            rows="2"
            class="input-control review-textarea"
            placeholder="${isTimeMedia ? 'Digite o ajuste neste ponto do vídeo… (Enter envia)' : 'Escreva um comentário ou ajuste…'}"
            required
          ></textarea>
          <button type="submit" class="btn-primary-cyan review-send-btn">Enviar</button>
        </div>
      </form>
    </aside>
  `;
}

function renderHeroStage(code, file, allowReview) {
  if (!file) return '';
  const streamUrl = pubObjectUrl(code, file.bucket, file.key, false);
  const dlUrl = pubObjectUrl(code, file.bucket, file.key, true);
  const ext = getExtension(file.key);
  const rev = file.review || { status: 'none', comments: [] };
  const statusMeta = REVIEW_STATUS_META[rev.status] || REVIEW_STATUS_META.none;

  let media = '';
  if (file.category === 'video') {
    media = `<video id="share-media-el" controls preload="metadata" poster="${escapeHtml(pubThumbUrl(code, file.bucket, file.key, file.etag))}" src="${escapeHtml(streamUrl)}"></video>`;
  } else if (file.category === 'image') {
    media = `<img src="${escapeHtml(streamUrl)}" alt="${escapeHtml(file.name)}" />`;
  } else if (file.category === 'audio') {
    media = `<audio id="share-media-el" controls preload="metadata" src="${escapeHtml(streamUrl)}" style="width:100%;max-width:540px"></audio>`;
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

  const isTimeMedia = file.category === 'video' || file.category === 'audio';

  return `
    <div class="share-studio-grid${allowReview ? ' with-review' : ''}">
      <section class="share-player-card" style="margin-bottom:0">
        <div class="share-player-stage">${media}</div>
        ${
          isTimeMedia && allowReview
            ? `
              <div class="timeline-pin-bar" id="share-timeline-bar" title="Marcadores de comentários no tempo">
                <div id="share-timeline-progress" class="timeline-pin-progress" style="width:0%"></div>
                <div id="share-timeline-pins"></div>
              </div>
            `
            : ''
        }
        <div class="share-player-bar">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="share-player-title">${escapeHtml(file.relPath || file.name)}</span>
              ${
                rev.status !== 'none'
                  ? `<span class="status-pill ${statusMeta.pillClass}"><span class="status-dot"></span>${escapeHtml(statusMeta.label)}</span>`
                  : ''
              }
            </div>
            <div class="share-player-sub">${formatBytes(file.size)} • Modificado em ${formatDate(file.lastModified)}</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <a class="btn-secondary" href="${escapeHtml(dlUrl)}" download="${escapeHtml(file.name)}" style="text-decoration:none">
              Baixar (${formatBytes(file.size)})
            </a>
          </div>
        </div>
      </section>
      ${renderReviewSidebarHtml(file, allowReview)}
    </div>
  `;
}

function renderShareView(data, preserveTime = null) {
  currentShareData = data;
  const { share, files, brand } = data;
  if (brand?.appName) {
    document.title = `${share.title} — ${brand.appName}`;
    fallbackEl.textContent = brand.appName;
  }

  const totalBytes = files.reduce((a, b) => a + (b.size || 0), 0);
  const approvedCount = files.filter((f) => f.review?.status === 'approved').length;
  const changesCount = files.filter((f) => f.review?.status === 'changes' || (f.review?.openCommentsCount || 0) > 0).length;
  const zipUrl = `/api/public/shares/${encodeURIComponent(share.code)}/zip`;

  const briefingBtnHtml =
    share.allowReview && changesCount > 0
      ? `<button id="btn-share-copy-briefing" class="btn-secondary" type="button" style="background:var(--brand-surface-dark);color:#fff;border-color:rgba(255,255,255,0.2)">Copiar Briefing de Ajustes (${changesCount})</button>`
      : '';

  actionsEl.innerHTML = `
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <button id="btn-share-howto" class="btn-secondary" type="button" style="background:var(--brand-surface-dark);color:#fff;border-color:rgba(255,255,255,0.2)">? Como usar</button>
      ${briefingBtnHtml}
      ${
        files.length > 1
          ? `<a class="btn-primary-cyan" href="${escapeHtml(zipUrl)}" style="width:auto;text-decoration:none">Baixar Tudo (.zip • ${formatBytes(totalBytes)})</a>`
          : files.length === 1
          ? `<a class="btn-primary-cyan" href="${escapeHtml(pubObjectUrl(share.code, files[0].bucket, files[0].key, true))}" download="${escapeHtml(files[0].name)}" style="width:auto;text-decoration:none">Baixar (${formatBytes(files[0].size)})</a>`
          : ''
      }
    </div>
  `;

  const expBadge = share.expiresAt
    ? `<span class="status-pill status-info"><span class="status-dot"></span>Válido até ${formatDate(share.expiresAt)}</span>`
    : `<span class="status-pill status-success"><span class="status-dot"></span>Link permanente</span>`;

  const approvalSummaryChip =
    share.allowReview && files.length > 0
      ? `<span class="mini-chip">✓ ${approvedCount}/${files.length} aprovados${changesCount > 0 ? ` • 🛠️ ${changesCount} com ajustes` : ''}</span>`
      : '';

  const selected = files[activePreviewIdx] || files[0] || null;

  const uploadBoxHtml = share.allowUpload
    ? `
      <section class="share-upload-card" style="margin-top:24px">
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
        <section class="section-block" style="margin-top:26px">
          <div class="section-heading">
            <div class="section-heading-left">
              <span class="section-num">${formatNumber(files.length)}</span>
              <h2>Arquivos incluídos nesta entrega</h2>
            </div>
            <span class="section-sub">Total: ${formatBytes(totalBytes)} (clique em um card ou use ← / →)</span>
          </div>
          <div class="files-grid">
            ${files
              .map((f, idx) => {
                const ext = getExtension(f.key) || 'arq';
                const rMeta = REVIEW_STATUS_META[f.review?.status || 'none'] || REVIEW_STATUS_META.none;
                const openCount = f.review?.openCommentsCount || 0;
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
                    <div class="file-thumb">
                      ${thumb}
                      ${rMeta.short ? `<span class="card-review-badge ${rMeta.badgeClass}">${escapeHtml(rMeta.short)}</span>` : ''}
                      ${openCount > 0 ? `<span class="card-comments-pill">💬 ${openCount}</span>` : ''}
                    </div>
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

  const showHowto = forceShowHowto || localStorage.getItem(SHARE_HOWTO_SEEN_KEY) !== '1';
  const howtoHtml = showHowto
    ? `
      <div class="share-howto-banner" role="region" aria-label="Como usar esta página">
        <div class="share-howto-steps">
          <span class="share-howto-step"><strong>1. Assista ou Baixe:</strong> clique nos arquivos ou use as setas <code>← / →</code>.</span>
          ${
            share.allowReview
              ? `<span class="share-howto-step"><strong>2. Comente no Segundo Exato:</strong> clique no campo de comentário para pausar e marcar o tempo do vídeo.</span>
                 <span class="share-howto-step"><strong>3. Aprove em 1 Clique:</strong> marque <strong>✓ Aprovar</strong> ou <strong>🛠️ Pedir Ajuste</strong>.</span>`
              : ''
          }
          ${
            share.allowUpload
              ? `<span class="share-howto-step"><strong>Envio liberado:</strong> arraste seus arquivos na caixa abaixo para enviar direto ao servidor.</span>`
              : ''
          }
        </div>
        <button id="btn-dismiss-share-howto" class="tour-skip-btn" type="button">Entendi ×</button>
      </div>
    `
    : '';

  mainEl.innerHTML = `
    ${howtoHtml}
    <div class="share-header-card">
      <div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
          ${expBadge}
          <span class="mini-chip">${formatNumber(files.length)} arquivo(s) • ${formatBytes(totalBytes)}</span>
          ${approvalSummaryChip}
        </div>
        <h1 class="share-title">${escapeHtml(share.title)}</h1>
        ${share.note ? `<p class="share-note">${escapeHtml(share.note)}</p>` : ''}
      </div>
    </div>
    ${selected ? renderHeroStage(share.code, selected, share.allowReview !== false) : !share.allowUpload ? `<div class="empty-state"><h3>Nenhum arquivo nesta entrega ainda</h3></div>` : ''}
    ${uploadBoxHtml}
    ${galleryHtml}
  `;

  bindShareInteractions(share.code, selected, preserveTime);
}

function bindShareInteractions(code, selectedFile, preserveTime = null) {
  document.getElementById('btn-share-howto')?.addEventListener('click', () => {
    forceShowHowto = !forceShowHowto;
    if (!forceShowHowto) localStorage.setItem(SHARE_HOWTO_SEEN_KEY, '1');
    renderShareView(currentShareData, document.getElementById('share-media-el')?.currentTime ?? null);
  });

  document.getElementById('btn-dismiss-share-howto')?.addEventListener('click', () => {
    forceShowHowto = false;
    localStorage.setItem(SHARE_HOWTO_SEEN_KEY, '1');
    renderShareView(currentShareData, document.getElementById('share-media-el')?.currentTime ?? null);
  });

  document.getElementById('btn-share-copy-briefing')?.addEventListener('click', async () => {
    try {
      const res = await fetch(`/api/public/shares/${encodeURIComponent(code)}/briefing`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao gerar briefing');
      await copyText(data.markdown, 'Briefing de ajustes');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  mainEl.querySelectorAll('[data-pick-idx]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-stop="1"]')) return;
      activePreviewIdx = Number(card.dataset.pickIdx) || 0;
      renderShareView(currentShareData);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  // Media timeline & Frame.io pin interactions
  const mediaEl = document.getElementById('share-media-el');
  const pinsWrap = document.getElementById('share-timeline-pins');
  const progEl = document.getElementById('share-timeline-progress');
  const pinLabel = document.getElementById('share-pin-ts-label');
  const commentInput = document.getElementById('share-comment-input');
  const nameInput = document.getElementById('share-reviewer-name');

  const updateTimestampUi = (sec) => {
    capturedTimestampSec = Math.max(0, Number(sec) || 0);
    if (pinLabel) pinLabel.textContent = `⏱ ${formatMediaTimestamp(capturedTimestampSec)}`;
    if (progEl && currentMediaDuration > 0) {
      progEl.style.width = `${Math.min(100, (capturedTimestampSec / currentMediaDuration) * 100).toFixed(2)}%`;
    }
  };

  if (mediaEl) {
    mediaEl.addEventListener('loadedmetadata', () => {
      currentMediaDuration = mediaEl.duration || 0;
      if (preserveTime !== null && preserveTime > 0) {
        mediaEl.currentTime = Math.min(preserveTime, currentMediaDuration || preserveTime);
      }
      if (pinsWrap && selectedFile?.review?.comments) {
        pinsWrap.innerHTML = renderTimelineMarkersHtml(selectedFile.review.comments, currentMediaDuration);
      }
      updateTimestampUi(mediaEl.currentTime || 0);
    });

    mediaEl.addEventListener('timeupdate', () => updateTimestampUi(mediaEl.currentTime || 0));
    mediaEl.addEventListener('seeked', () => updateTimestampUi(mediaEl.currentTime || 0));
  }

  // Ao focar no campo de comentário durante reprodução, pausa o vídeo automaticamente no segundo exato!
  if (commentInput && mediaEl) {
    commentInput.addEventListener('focus', () => {
      if (!mediaEl.paused) {
        mediaEl.pause();
      }
      updateTimestampUi(mediaEl.currentTime || 0);
    });
  }

  // Clicar em qualquer pino da timeline ou badge de segundo pula o player direto para lá
  mainEl.addEventListener('click', (e) => {
    const seekBtn = e.target.closest('[data-seek-sec]');
    if (seekBtn && mediaEl) {
      const targetSec = Number(seekBtn.dataset.seekSec) || 0;
      mediaEl.currentTime = targetSec;
      mediaEl.play().catch(() => {});
    }
  });

  // Botões de Aprovação / Pedir Ajuste / Em Revisão
  mainEl.querySelectorAll('[data-set-status]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!selectedFile) return;
      const author = (nameInput?.value || localStorage.getItem(REVIEWER_NAME_KEY) || 'Revisor').trim();
      if (nameInput?.value) localStorage.setItem(REVIEWER_NAME_KEY, author);
      const nextStatus = btn.dataset.setStatus;
      const keepTime = mediaEl ? mediaEl.currentTime : null;
      try {
        const res = await postShareJson(code, '/review/status', 'POST', {
          bucket: selectedFile.bucket,
          key: selectedFile.key,
          status: nextStatus,
          author,
        });
        selectedFile.review = res.review;
        const label = REVIEW_STATUS_META[nextStatus]?.label || nextStatus;
        toast(`Status atualizado para "${label}".`, 'success');
        renderShareView(currentShareData, keepTime);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  // Resolver / Reabrir comentário
  mainEl.querySelectorAll('[data-toggle-resolve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!selectedFile) return;
      const keepTime = mediaEl ? mediaEl.currentTime : null;
      try {
        const res = await postShareJson(code, '/review/comment', 'PATCH', {
          bucket: selectedFile.bucket,
          key: selectedFile.key,
          commentId: btn.dataset.toggleResolve,
          resolved: btn.dataset.nextResolved === '1',
        });
        selectedFile.review = res.review;
        renderShareView(currentShareData, keepTime);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  // Envio de novo comentário (Enter envia, Shift+Enter quebra linha)
  const commentForm = document.getElementById('share-comment-form');
  if (commentForm && commentInput) {
    commentInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        commentForm.requestSubmit();
      }
    });

    commentForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!selectedFile) return;
      const author = (nameInput?.value || 'Revisor').trim();
      const text = commentInput.value.trim();
      if (!text) return;
      localStorage.setItem(REVIEWER_NAME_KEY, author);

      const pinCheck = document.getElementById('share-pin-ts-check');
      const useTs = pinCheck && pinCheck.checked && mediaEl;
      const tsVal = useTs ? capturedTimestampSec : null;

      try {
        const res = await postShareJson(code, '/review/comment', 'POST', {
          bucket: selectedFile.bucket,
          key: selectedFile.key,
          author,
          text,
          timestampSec: tsVal,
        });
        selectedFile.review = res.review;
        toast(tsVal !== null ? `Comentário salvo em ${formatMediaTimestamp(tsVal)}!` : 'Comentário registrado!', 'success');
        renderShareView(currentShareData, tsVal);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  // Upload Drop Request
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
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName || '')) return;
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
