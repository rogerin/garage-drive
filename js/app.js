/**
 * Garage Drive — Controlador principal (estado, busca, projetos, drag & drop, uploads multipart)
 */

import {
  createBucket,
  createFolder,
  deleteObject,
  fetchOverview,
  fetchTextPreview,
  moveObject,
  presignObject,
  uploadFileWithProgress,
} from './api.js';
import { escapeHtml, formatBytes, formatNumber, getExtension } from './format.js';
import {
  renderExplorerHeader,
  renderFilesCollection,
  renderFoldersSection,
  renderOverview,
  renderPreviewDrawer,
  renderSidebar,
} from './ui.js';

const STORAGE_FAV_KEY = 'garage-drive:favorites';
const STORAGE_VIEW_KEY = 'garage-drive:view-mode';

function loadFavorites() {
  try {
    return new Set(JSON.parse(localStorage.getItem(STORAGE_FAV_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

function saveFavorites(set) {
  try {
    localStorage.setItem(STORAGE_FAV_KEY, JSON.stringify(Array.from(set)));
  } catch {
    // ignore
  }
}

const state = {
  overview: null,
  nav: {
    mode: 'overview',
    projectId: null,
    projectBucketFilter: 'all',
    bucket: null,
    prefix: '',
  },
  search: '',
  typeFilter: 'all',
  sort: 'date-desc',
  viewMode: localStorage.getItem(STORAGE_VIEW_KEY) || 'grid',
  favorites: loadFavorites(),
  selectedFile: null,
  uploadQueue: [],
  pendingDelete: null,
  pendingMove: null,
};

const el = {
  offlineBanner: document.getElementById('offline-banner'),
  dropOverlay: document.getElementById('drop-overlay'),
  dropOverlayTarget: document.getElementById('drop-overlay-target'),
  sidebar: document.getElementById('sidebar'),
  brandFallback: document.getElementById('brand-fallback'),
  brandKicker: document.getElementById('brand-kicker'),
  sidebarProjects: document.getElementById('sidebar-projects'),
  sidebarBuckets: document.getElementById('sidebar-buckets'),
  navCountRecent: document.getElementById('nav-count-recent'),
  navCountFavorites: document.getElementById('nav-count-favorites'),
  navProjectsCount: document.getElementById('nav-projects-count'),
  storagePercent: document.getElementById('storage-percent'),
  storageBarFill: document.getElementById('storage-bar-fill'),
  storageCaption: document.getElementById('storage-caption'),
  storageLinks: document.getElementById('storage-links'),
  linkGarageWebui: document.getElementById('link-garage-webui'),
  connectionPill: document.getElementById('connection-pill'),
  connectionLabel: document.getElementById('connection-label'),
  globalSearch: document.getElementById('global-search'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnToggleSidebar: document.getElementById('btn-toggle-sidebar'),
  typeFilters: document.getElementById('type-filters'),
  sortSelect: document.getElementById('sort-select'),
  btnViewGrid: document.getElementById('btn-view-grid'),
  btnViewList: document.getElementById('btn-view-list'),
  workspace: document.getElementById('workspace'),
  previewDrawer: document.getElementById('preview-drawer'),
  previewBadge: document.getElementById('preview-badge'),
  previewFilename: document.getElementById('preview-filename'),
  previewStage: document.getElementById('preview-stage'),
  previewActions: document.getElementById('preview-actions'),
  previewMeta: document.getElementById('preview-meta'),
  btnClosePreview: document.getElementById('btn-close-preview'),
  modalUpload: document.getElementById('modal-upload'),
  uploadBucket: document.getElementById('upload-bucket'),
  uploadPrefix: document.getElementById('upload-prefix'),
  prefixSuggestions: document.getElementById('prefix-suggestions'),
  uploadDropzone: document.getElementById('upload-dropzone'),
  inputFiles: document.getElementById('input-files'),
  inputFolder: document.getElementById('input-folder'),
  btnPickFiles: document.getElementById('btn-pick-files'),
  btnPickFolder: document.getElementById('btn-pick-folder'),
  uploadQueueWrap: document.getElementById('upload-queue-wrap'),
  uploadQueueSummary: document.getElementById('upload-queue-summary'),
  uploadQueueList: document.getElementById('upload-queue-list'),
  btnClearQueue: document.getElementById('btn-clear-queue'),
  btnStartUpload: document.getElementById('btn-start-upload'),
  modalFolder: document.getElementById('modal-folder'),
  formFolder: document.getElementById('form-folder'),
  folderContextHint: document.getElementById('folder-context-hint'),
  inputFolderName: document.getElementById('input-folder-name'),
  modalBucket: document.getElementById('modal-bucket'),
  formBucket: document.getElementById('form-bucket'),
  inputBucketName: document.getElementById('input-bucket-name'),
  modalMove: document.getElementById('modal-move'),
  formMove: document.getElementById('form-move'),
  moveTargetBucket: document.getElementById('move-target-bucket'),
  moveTargetKey: document.getElementById('move-target-key'),
  modalDelete: document.getElementById('modal-delete'),
  deleteMessage: document.getElementById('delete-message'),
  deleteTargetBox: document.getElementById('delete-target-box'),
  btnConfirmDelete: document.getElementById('btn-confirm-delete'),
  toastContainer: document.getElementById('toast-container'),
};

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  el.toastContainer.appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

async function copyText(text, label = 'Texto') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copiado para a área de transferência.`, 'success');
  } catch {
    toast(`Não foi possível copiar automaticamente: ${text}`, 'error');
  }
}

function setConnectionState(kind, label) {
  el.connectionPill.className = `status-pill status-${kind}`;
  el.connectionLabel.textContent = label;
}

async function loadOverview(forceRefresh = false) {
  setConnectionState('info', forceRefresh ? 'Sincronizando…' : 'Conectando…');
  try {
    state.overview = await fetchOverview(forceRefresh);
    setConnectionState('success', 'Online • Garage S3');
    populateBucketSelects();
    renderAll();
  } catch (err) {
    setConnectionState('error', 'Sem conexão');
    el.workspace.innerHTML = `
      <div class="empty-state">
        <h3>Não foi possível conectar ao Garage S3</h3>
        <p>${escapeHtml(err.message)}</p>
        <button class="btn-primary-navy" id="btn-retry-load" type="button" style="margin-top:12px">Tentar novamente</button>
      </div>
    `;
    document.getElementById('btn-retry-load')?.addEventListener('click', () => loadOverview(true));
  }
}

function populateBucketSelects() {
  if (!state.overview) return;
  const opts = state.overview.buckets
    .map((b) => `<option value="${escapeHtml(b.name)}">${escapeHtml(b.name)} (${formatBytes(b.totalBytes)})</option>`)
    .join('');
  el.uploadBucket.innerHTML = opts;
  el.moveTargetBucket.innerHTML = opts;

  const suggestions = new Set();
  for (const obj of state.overview.objects) {
    const parts = obj.key.split('/');
    if (parts.length >= 2) suggestions.add(`${parts[0]}/`);
    if (parts.length >= 3) suggestions.add(`${parts[0]}/${parts[1]}/`);
  }
  el.prefixSuggestions.innerHTML = Array.from(suggestions)
    .sort()
    .slice(0, 80)
    .map((s) => `<option value="${escapeHtml(s)}"></option>`)
    .join('');
}

function applyFiltersAndSort(files) {
  const q = state.search.trim().toLowerCase();
  let list = files;

  if (state.typeFilter !== 'all') {
    list = list.filter((f) => f.category === state.typeFilter);
  }
  if (q) {
    list = list.filter(
      (f) =>
        f.name.toLowerCase().includes(q) ||
        f.key.toLowerCase().includes(q) ||
        f.bucket.toLowerCase().includes(q) ||
        (f.projectName || '').toLowerCase().includes(q)
    );
  }

  const copy = list.slice();
  switch (state.sort) {
    case 'name-asc':
      copy.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
      break;
    case 'size-desc':
      copy.sort((a, b) => b.size - a.size);
      break;
    case 'size-asc':
      copy.sort((a, b) => a.size - b.size);
      break;
    default:
      copy.sort((a, b) => (b.lastModified || '').localeCompare(a.lastModified || ''));
      break;
  }
  return copy;
}

function splitIntoVirtualFolders(bucket, prefix, bucketObjects) {
  const folderMap = new Map();
  const directFiles = [];

  for (const m of state.overview?.folderMarkers || []) {
    if (m.bucket !== bucket || !m.prefix.startsWith(prefix)) continue;
    const rest = m.prefix.slice(prefix.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0) {
      const folderName = rest.slice(0, slashIdx);
      const folderPrefix = `${prefix}${folderName}/`;
      if (!folderMap.has(folderPrefix)) {
        folderMap.set(folderPrefix, { bucket, prefix: folderPrefix, name: folderName, count: 0, bytes: 0 });
      }
    }
  }

  for (const obj of bucketObjects) {
    if (!obj.key.startsWith(prefix)) continue;
    const rest = obj.key.slice(prefix.length);
    if (!rest) continue;
    const slashIdx = rest.indexOf('/');
    if (slashIdx !== -1) {
      const folderName = rest.slice(0, slashIdx);
      const folderPrefix = `${prefix}${folderName}/`;
      if (!folderMap.has(folderPrefix)) {
        folderMap.set(folderPrefix, { bucket, prefix: folderPrefix, name: folderName, count: 0, bytes: 0 });
      }
      const entry = folderMap.get(folderPrefix);
      entry.count += 1;
      entry.bytes += obj.size;
    } else {
      directFiles.push(obj);
    }
  }

  const folders = Array.from(folderMap.values()).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return { folders, directFiles };
}

function getDefaultUploadTarget() {
  if (state.nav.mode === 'bucket' && state.nav.bucket) {
    return { bucket: state.nav.bucket, prefix: state.nav.prefix || '' };
  }
  if (state.nav.mode === 'project' && state.overview) {
    const p = state.overview.projects.find((item) => item.id === state.nav.projectId);
    if (p && p.buckets.length > 0) {
      const preferredBucket = state.nav.projectBucketFilter !== 'all' ? state.nav.projectBucketFilter : p.buckets[0];
      const matchingPrefix = (p.prefixes || []).find((pr) => pr.startsWith(`${preferredBucket}/`));
      const prefix = matchingPrefix ? matchingPrefix.slice(preferredBucket.length + 1) : '';
      return { bucket: preferredBucket, prefix };
    }
  }
  return {
    bucket: state.overview?.buckets[0]?.name || '',
    prefix: '',
  };
}

function renderAll() {
  if (!state.overview) return;
  renderSidebar(state, el);

  el.btnViewGrid.classList.toggle('active', state.viewMode === 'grid');
  el.btnViewList.classList.toggle('active', state.viewMode === 'list');

  const q = state.search.trim();
  const hasGlobalFilter = q.length > 0 || state.typeFilter !== 'all';

  if (state.nav.mode === 'overview' && !hasGlobalFilter) {
    el.workspace.innerHTML = renderOverview(state);
    return;
  }

  if (state.nav.mode === 'overview' && hasGlobalFilter) {
    const filtered = applyFiltersAndSort(state.overview.objects);
    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: q ? `Resultados para “${q}”` : 'Arquivos filtrados em todos os buckets',
        subtitle: `${formatNumber(filtered.length)} arquivos encontrados (${formatBytes(filtered.reduce((a, b) => a + b.size, 0))})`,
        breadcrumbsHtml: `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button><span class="crumb-sep">›</span><span class="crumb-btn current">Busca Global</span>`,
        actionsHtml: `<button class="btn-secondary" id="btn-reset-filters" type="button">Limpar filtros</button>`,
      })}
      ${renderFilesCollection(filtered, state)}
    `;
    return;
  }

  if (state.nav.mode === 'recent') {
    const filtered = applyFiltersAndSort(state.overview.objects).slice(0, 120);
    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: 'Arquivos Recentes',
        subtitle: `Últimas publicações em todos os ${formatNumber(state.overview.totals.buckets)} buckets do Garage S3.`,
        breadcrumbsHtml: `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button><span class="crumb-sep">›</span><span class="crumb-btn current">Recentes</span>`,
        actionsHtml: `<button class="btn-primary-navy" id="btn-hero-upload" type="button">+ Novo Upload</button>`,
      })}
      ${renderFilesCollection(filtered, state)}
    `;
    return;
  }

  if (state.nav.mode === 'favorites') {
    const favObjects = state.overview.objects.filter((o) => state.favorites.has(`${o.bucket}::${o.key}`));
    const filtered = applyFiltersAndSort(favObjects);
    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: 'Favoritos',
        subtitle: 'Arquivos fixados com estrela neste navegador para acesso imediato.',
        breadcrumbsHtml: `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button><span class="crumb-sep">›</span><span class="crumb-btn current">Favoritos</span>`,
        actionsHtml: '',
      })}
      ${renderFilesCollection(filtered, state)}
    `;
    return;
  }

  if (state.nav.mode === 'project') {
    const project = state.overview.projects.find((p) => p.id === state.nav.projectId);
    if (!project) {
      state.nav.mode = 'overview';
      renderAll();
      return;
    }

    let projFiles = state.overview.objects.filter((o) => o.projectId === project.id);
    if (state.nav.projectBucketFilter !== 'all') {
      projFiles = projFiles.filter((o) => o.bucket === state.nav.projectBucketFilter);
    }
    const filtered = applyFiltersAndSort(projFiles);

    const bucketFilterPills =
      project.buckets.length > 1
        ? `
          <div class="subfilter-strip">
            <span class="subfilter-label">Buckets deste projeto:</span>
            <button class="filter-pill${state.nav.projectBucketFilter === 'all' ? ' active' : ''}" data-project-bucket="all" type="button">Todos (${project.buckets.length})</button>
            ${project.buckets
              .map(
                (bn) =>
                  `<button class="filter-pill mono${state.nav.projectBucketFilter === bn ? ' active' : ''}" data-project-bucket="${escapeHtml(bn)}" type="button">${escapeHtml(bn)}</button>`
              )
              .join('')}
          </div>
        `
        : '';

    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: project.name,
        subtitle: `${project.description} • ${formatNumber(filtered.length)} arquivos (${formatBytes(filtered.reduce((a, b) => a + b.size, 0))})`,
        breadcrumbsHtml: `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button><span class="crumb-sep">›</span><span class="crumb-btn">Projetos</span><span class="crumb-sep">›</span><span class="crumb-btn current">${escapeHtml(project.name)}</span>`,
        actionsHtml: `<button class="btn-primary-navy" id="btn-hero-upload" type="button">+ Enviar para este projeto</button>`,
        subfiltersHtml: bucketFilterPills,
      })}
      ${renderFilesCollection(filtered, state)}
    `;
    return;
  }

  if (state.nav.mode === 'bucket') {
    const bucketName = state.nav.bucket;
    const prefix = state.nav.prefix || '';
    const bucketMeta = state.overview.buckets.find((b) => b.name === bucketName);
    const bucketObjects = state.overview.objects.filter((o) => o.bucket === bucketName);

    const crumbs = [
      `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button>`,
      `<span class="crumb-sep">›</span>`,
      `<button class="crumb-btn${prefix === '' ? ' current' : ''}" data-open-folder-bucket="${escapeHtml(bucketName)}" data-open-folder-prefix="" type="button">${escapeHtml(bucketName)}</button>`,
    ];
    if (prefix) {
      const segs = prefix.split('/').filter(Boolean);
      let acc = '';
      segs.forEach((seg, idx) => {
        acc += `${seg}/`;
        const isLast = idx === segs.length - 1;
        crumbs.push(`<span class="crumb-sep">›</span>`);
        crumbs.push(
          `<button class="crumb-btn${isLast ? ' current' : ''}" data-open-folder-bucket="${escapeHtml(bucketName)}" data-open-folder-prefix="${escapeHtml(acc)}" type="button">${escapeHtml(seg)}</button>`
        );
      });
    }

    const s3PrefixUri = `s3://${bucketName}/${prefix}`;
    const actionsHtml = `
      <button class="btn-secondary" data-copy-text="${escapeHtml(s3PrefixUri)}" data-copy-label="URI S3 da pasta" type="button">Copiar URI S3</button>
      <button class="btn-secondary" id="btn-open-new-folder" type="button">+ Nova Pasta</button>
      <button class="btn-primary-navy" id="btn-hero-upload" type="button">+ Enviar Aqui</button>
    `;

    if (hasGlobalFilter) {
      const scoped = bucketObjects.filter((o) => o.key.startsWith(prefix));
      const filtered = applyFiltersAndSort(scoped);
      el.workspace.innerHTML = `
        ${renderExplorerHeader({
          title: bucketName,
          subtitle: `${formatNumber(filtered.length)} arquivos encontrados em ${s3PrefixUri}`,
          breadcrumbsHtml: crumbs.join(''),
          actionsHtml,
        })}
        ${renderFilesCollection(filtered, state)}
      `;
      return;
    }

    const { folders, directFiles } = splitIntoVirtualFolders(bucketName, prefix, bucketObjects);
    const sortedDirect = applyFiltersAndSort(directFiles);

    const subtitleParts = [
      `${formatNumber(folders.length)} pastas`,
      `${formatNumber(sortedDirect.length)} arquivos neste nível`,
      bucketMeta ? `Total no bucket: ${formatBytes(bucketMeta.totalBytes)}` : '',
    ].filter(Boolean);

    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: prefix ? prefix.split('/').filter(Boolean).pop() : bucketName,
        subtitle: subtitleParts.join(' • '),
        breadcrumbsHtml: crumbs.join(''),
        actionsHtml,
      })}
      ${renderFoldersSection(folders)}
      ${sortedDirect.length > 0 || folders.length === 0 ? renderFilesCollection(sortedDirect, state) : ''}
    `;
  }
}

async function selectFile(bucket, key) {
  const file = state.overview?.objects.find((o) => o.bucket === bucket && o.key === key);
  if (!file) return;
  state.selectedFile = file;
  renderAll();

  const ext = getExtension(file.key);
  const isTextLike = file.category === 'code' || ['csv', 'tsv', 'txt', 'md', 'json'].includes(ext);

  renderPreviewDrawer(file, el, null);

  if (isTextLike) {
    try {
      const text = await fetchTextPreview(file.bucket, file.key);
      if (state.selectedFile && state.selectedFile.bucket === file.bucket && state.selectedFile.key === file.key) {
        renderPreviewDrawer(file, el, text);
      }
    } catch (err) {
      renderPreviewDrawer(file, el, `Erro ao carregar prévia: ${err.message}`);
    }
  }
}

function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
}

function openUploadModal(targetBucket = null, targetPrefix = null) {
  const defaults = getDefaultUploadTarget();
  el.uploadBucket.value = targetBucket || defaults.bucket;
  el.uploadPrefix.value = targetPrefix !== null ? targetPrefix : defaults.prefix;
  renderUploadQueue();
  openModal('modal-upload');
}

function addFilesToQueue(fileList) {
  for (const file of Array.from(fileList)) {
    if (!file || !file.name) continue;
    const relPath = file.webkitRelativePath ? file.webkitRelativePath.replace(/^\/+/, '') : file.name;
    state.uploadQueue.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      relPath,
      status: 'pending',
      progress: 0,
      sha256: null,
      info: null,
      error: null,
    });
  }
  renderUploadQueue();
}

function renderUploadQueue() {
  const q = state.uploadQueue;
  if (q.length === 0) {
    el.uploadQueueWrap.classList.add('hidden');
    el.btnStartUpload.disabled = true;
    return;
  }

  el.uploadQueueWrap.classList.remove('hidden');
  const totalBytes = q.reduce((s, item) => s + (item.file.size || 0), 0);
  const pendingCount = q.filter((i) => i.status === 'pending' || i.status === 'error').length;
  el.uploadQueueSummary.textContent = `${formatNumber(q.length)} arquivo(s) • ${formatBytes(totalBytes)}`;
  el.btnStartUpload.disabled = pendingCount === 0;

  el.uploadQueueList.innerHTML = q
    .map((item) => {
      let badge = '<span class="status-pill status-info"><span class="status-dot"></span>Na fila</span>';
      if (item.status === 'uploading') {
        badge = `<span class="status-pill status-attention"><span class="status-dot"></span>Enviando ${item.progress}%</span>`;
      } else if (item.status === 'done') {
        badge = '<span class="status-pill status-success"><span class="status-dot"></span>Concluído</span>';
      } else if (item.status === 'error') {
        badge = '<span class="status-pill status-error"><span class="status-dot"></span>Erro</span>';
      }

      return `
        <div class="queue-item" data-queue-id="${escapeHtml(item.id)}">
          <div class="queue-item-top">
            <span class="queue-item-name" title="${escapeHtml(item.relPath)}">${escapeHtml(item.relPath)} (${formatBytes(item.file.size)})</span>
            ${badge}
          </div>
          <div class="queue-bar-track">
            <div class="queue-bar-fill" style="width:${item.progress}%"></div>
          </div>
          ${item.sha256 ? `<div class="queue-sha">SHA-256: ${escapeHtml(item.sha256)}</div>` : ''}
          ${item.info ? `<div class="queue-sha">${escapeHtml(item.info)}</div>` : ''}
          ${item.error ? `<div class="queue-sha" style="color:var(--state-error)">${escapeHtml(item.error)}</div>` : ''}
        </div>
      `;
    })
    .join('');
}

async function runUploadQueue() {
  const bucket = el.uploadBucket.value;
  let prefix = el.uploadPrefix.value.trim().replace(/^\/+/, '');
  if (prefix && !prefix.endsWith('/')) prefix += '/';

  el.btnStartUpload.disabled = true;
  let uploadedOk = 0;

  for (const item of state.uploadQueue) {
    if (item.status === 'done') continue;
    item.status = 'uploading';
    item.progress = 1;
    item.error = null;
    renderUploadQueue();

    const key = `${prefix}${item.relPath}`;
    try {
      const res = await uploadFileWithProgress(bucket, key, item.file, (pct) => {
        item.progress = pct;
        renderUploadQueue();
      });
      item.status = 'done';
      item.progress = 100;
      item.sha256 = res.sha256 || null;
      item.info = res.multipart ? `Multipart concluído (${res.partsCount} partes)` : null;
      uploadedOk += 1;
    } catch (err) {
      item.status = 'error';
      item.error = err.message;
    }
    renderUploadQueue();
  }

  if (uploadedOk > 0) {
    toast(`${uploadedOk} arquivo(s) enviado(s) para s3://${bucket}/${prefix}`, 'success');
    await loadOverview(true);
  }
}

function bindEvents() {
  el.btnToggleSidebar.addEventListener('click', () => {
    el.sidebar.classList.toggle('open');
  });

  el.globalSearch.addEventListener('input', (e) => {
    state.search = e.target.value;
    el.btnClearSearch.classList.toggle('hidden', state.search.length === 0);
    renderAll();
  });

  el.btnClearSearch.addEventListener('click', () => {
    state.search = '';
    el.globalSearch.value = '';
    el.btnClearSearch.classList.add('hidden');
    renderAll();
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      el.globalSearch.focus();
      el.globalSearch.select();
    } else if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach((m) => m.classList.add('hidden'));
      el.sidebar.classList.remove('open');
    }
  });

  el.typeFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-pill[data-type]');
    if (!btn) return;
    state.typeFilter = btn.dataset.type;
    el.typeFilters.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('active', p === btn));
    renderAll();
  });

  el.sortSelect.addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderAll();
  });

  el.btnViewGrid.addEventListener('click', () => {
    state.viewMode = 'grid';
    localStorage.setItem(STORAGE_VIEW_KEY, 'grid');
    renderAll();
  });

  el.btnViewList.addEventListener('click', () => {
    state.viewMode = 'list';
    localStorage.setItem(STORAGE_VIEW_KEY, 'list');
    renderAll();
  });

  el.btnRefresh.addEventListener('click', () => loadOverview(true));
  document.getElementById('btn-open-upload').addEventListener('click', () => openUploadModal());
  document.getElementById('btn-new-bucket').addEventListener('click', () => {
    el.inputBucketName.value = '';
    openModal('modal-bucket');
    setTimeout(() => el.inputBucketName.focus(), 50);
  });
  el.btnClosePreview.addEventListener('click', () => {
    state.selectedFile = null;
    renderPreviewDrawer(null, el);
    renderAll();
  });

  document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }
    if (e.target.classList.contains('modal-backdrop')) {
      e.target.classList.add('hidden');
    }
  });

  document.addEventListener('click', async (e) => {
    if (e.target.closest('[data-stop-prop="1"]')) return;

    if (e.target.closest('#btn-reset-filters')) {
      state.search = '';
      state.typeFilter = 'all';
      el.globalSearch.value = '';
      el.btnClearSearch.classList.add('hidden');
      el.typeFilters.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('active', p.dataset.type === 'all'));
      renderAll();
      return;
    }

    if (e.target.closest('#btn-hero-upload')) {
      openUploadModal();
      return;
    }
    if (e.target.closest('#btn-hero-new-bucket')) {
      el.inputBucketName.value = '';
      openModal('modal-bucket');
      setTimeout(() => el.inputBucketName.focus(), 50);
      return;
    }
    if (e.target.closest('#btn-open-new-folder')) {
      const target = getDefaultUploadTarget();
      el.folderContextHint.textContent = `Será criada em s3://${target.bucket}/${target.prefix}`;
      el.inputFolderName.value = '';
      openModal('modal-folder');
      setTimeout(() => el.inputFolderName.focus(), 50);
      return;
    }

    const quickUp = e.target.closest('[data-quick-upload-bucket]');
    if (quickUp) {
      e.stopPropagation();
      openUploadModal(quickUp.dataset.quickUploadBucket, '');
      return;
    }

    const starBtn = e.target.closest('[data-toggle-star]');
    if (starBtn) {
      e.stopPropagation();
      const id = starBtn.dataset.toggleStar;
      if (state.favorites.has(id)) state.favorites.delete(id);
      else state.favorites.add(id);
      saveFavorites(state.favorites);
      renderAll();
      return;
    }

    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      e.stopPropagation();
      await copyText(copyBtn.dataset.copyText, copyBtn.dataset.copyLabel || 'Conteúdo');
      return;
    }

    const presignBtn = e.target.closest('[data-copy-presign-bucket]');
    if (presignBtn) {
      e.stopPropagation();
      try {
        const res = await presignObject(presignBtn.dataset.copyPresignBucket, presignBtn.dataset.copyPresignKey, 86400);
        await copyText(res.url, 'Link temporário (24h)');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const moveBtn = e.target.closest('[data-move-bucket]');
    if (moveBtn) {
      e.stopPropagation();
      state.pendingMove = { sourceBucket: moveBtn.dataset.moveBucket, sourceKey: moveBtn.dataset.moveKey };
      el.moveTargetBucket.value = state.pendingMove.sourceBucket;
      el.moveTargetKey.value = state.pendingMove.sourceKey;
      openModal('modal-move');
      return;
    }

    const delBtn = e.target.closest('[data-delete-bucket]');
    if (delBtn) {
      e.stopPropagation();
      state.pendingDelete = { bucket: delBtn.dataset.deleteBucket, key: delBtn.dataset.deleteKey };
      el.deleteMessage.textContent = 'Tem certeza que deseja remover definitivamente este objeto do Garage S3?';
      el.deleteTargetBox.textContent = `s3://${state.pendingDelete.bucket}/${state.pendingDelete.key}`;
      openModal('modal-delete');
      return;
    }

    const navBtn = e.target.closest('[data-nav]');
    if (navBtn) {
      state.nav.mode = navBtn.dataset.nav;
      state.nav.projectId = null;
      state.nav.bucket = null;
      state.nav.prefix = '';
      el.sidebar.classList.remove('open');
      renderAll();
      return;
    }

    const projBucketBtn = e.target.closest('[data-project-bucket]');
    if (projBucketBtn) {
      state.nav.projectBucketFilter = projBucketBtn.dataset.projectBucket;
      renderAll();
      return;
    }

    const projTarget = e.target.closest('[data-open-project]');
    if (projTarget) {
      state.nav.mode = 'project';
      state.nav.projectId = projTarget.dataset.openProject;
      state.nav.projectBucketFilter = 'all';
      state.nav.bucket = null;
      state.nav.prefix = '';
      el.sidebar.classList.remove('open');
      renderAll();
      return;
    }

    const folderTarget = e.target.closest('[data-open-folder-bucket]');
    if (folderTarget) {
      state.nav.mode = 'bucket';
      state.nav.bucket = folderTarget.dataset.openFolderBucket;
      state.nav.prefix = folderTarget.dataset.openFolderPrefix || '';
      state.nav.projectId = null;
      el.sidebar.classList.remove('open');
      renderAll();
      return;
    }

    const bucketTarget = e.target.closest('[data-open-bucket]');
    if (bucketTarget) {
      state.nav.mode = 'bucket';
      state.nav.bucket = bucketTarget.dataset.openBucket;
      state.nav.prefix = '';
      state.nav.projectId = null;
      el.sidebar.classList.remove('open');
      renderAll();
      return;
    }

    const fileTarget = e.target.closest('[data-select-bucket]');
    if (fileTarget) {
      selectFile(fileTarget.dataset.selectBucket, fileTarget.dataset.selectKey);
    }
  });

  el.btnPickFiles.addEventListener('click', () => el.inputFiles.click());
  el.btnPickFolder.addEventListener('click', () => el.inputFolder.click());
  el.inputFiles.addEventListener('change', (e) => {
    addFilesToQueue(e.target.files);
    e.target.value = '';
  });
  el.inputFolder.addEventListener('change', (e) => {
    addFilesToQueue(e.target.files);
    e.target.value = '';
  });
  el.btnClearQueue.addEventListener('click', () => {
    state.uploadQueue = [];
    renderUploadQueue();
  });
  el.btnStartUpload.addEventListener('click', runUploadQueue);

  el.uploadDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.uploadDropzone.classList.add('dragover');
  });
  el.uploadDropzone.addEventListener('dragleave', () => {
    el.uploadDropzone.classList.remove('dragover');
  });
  el.uploadDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.uploadDropzone.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) addFilesToQueue(e.dataTransfer.files);
  });

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    dragDepth += 1;
    const target = getDefaultUploadTarget();
    el.dropOverlayTarget.textContent = `Destino: s3://${target.bucket}/${target.prefix}`;
    el.dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', (e) => {
    dragDepth = 0;
    el.dropOverlay.classList.add('hidden');
    if (!el.modalUpload.classList.contains('hidden')) return;
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      openUploadModal();
      addFilesToQueue(e.dataTransfer.files);
    }
  });

  el.formFolder.addEventListener('submit', async (e) => {
    e.preventDefault();
    const target = getDefaultUploadTarget();
    const rawName = el.inputFolderName.value.trim().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!rawName) return;
    const fullPath = `${target.prefix}${rawName}`;
    try {
      await createFolder(target.bucket, fullPath);
      closeModal('modal-folder');
      toast(`Pasta "${fullPath}/" criada em ${target.bucket}.`, 'success');
      state.nav.mode = 'bucket';
      state.nav.bucket = target.bucket;
      state.nav.prefix = `${fullPath}/`;
      await loadOverview(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.formBucket.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = el.inputBucketName.value.trim().toLowerCase();
    try {
      await createBucket(name);
      closeModal('modal-bucket');
      toast(`Bucket "${name}" criado com sucesso no Garage S3.`, 'success');
      state.nav.mode = 'bucket';
      state.nav.bucket = name;
      state.nav.prefix = '';
      await loadOverview(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.formMove.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.pendingMove) return;
    const targetBucket = el.moveTargetBucket.value;
    const targetKey = el.moveTargetKey.value.trim().replace(/^\/+/, '');
    try {
      await moveObject(state.pendingMove.sourceBucket, state.pendingMove.sourceKey, targetBucket, targetKey);
      closeModal('modal-move');
      toast(`Arquivo movido para s3://${targetBucket}/${targetKey}.`, 'success');
      state.selectedFile = null;
      renderPreviewDrawer(null, el);
      await loadOverview(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnConfirmDelete.addEventListener('click', async () => {
    if (!state.pendingDelete) return;
    const { bucket, key } = state.pendingDelete;
    try {
      await deleteObject(bucket, key, false);
      closeModal('modal-delete');
      toast(`Excluído: s3://${bucket}/${key}`, 'success');
      if (state.selectedFile && state.selectedFile.bucket === bucket && state.selectedFile.key === key) {
        state.selectedFile = null;
        renderPreviewDrawer(null, el);
      }
      await loadOverview(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

if (window.location.protocol === 'file:') {
  el.offlineBanner.classList.remove('hidden');
} else {
  bindEvents();
  loadOverview(false);
}
