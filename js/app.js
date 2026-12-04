/**
 * Garage Drive v2.0 — Controlador principal
 * - Seleção em lote (Shift+Clique, Cmd+A) + Streaming ZIP + Mover/Excluir/Links em massa
 * - Links curtos (/s/:code) para arquivos, pastas, coleções e recebimento (Drop Request)
 * - Bandeja de upload em 2º plano + Drag & Drop recursivo de pastas + Cmd+V (print/arquivo -> link curto)
 * - Deep links na URL (#bucket=...&prefix=..., #project=...) + Setas no preview + Cmd+K Command Palette
 * - Inspetor de backups (.zip / .tar.zst / .tar.gz) com extração avulsa sem baixar o arquivo inteiro
 */

import {
  addFileReviewCommentApi,
  changeOwnPassword,
  createAgentToken,
  fetchAgentTokens,
  revokeAgentToken,
  createGoogleImport,
  fetchFullText,
  fetchObjectArrayBuffer,
  fetchSmtpSettings,
  fetchTeamReport,
  saveSmtpSettings,
  saveTextFile,
  sendSmtpTest,
  sendTeamNotification,
  updatePreferences,
  createGoogleSync,
  fetchAiSummary,
  fetchPickerConfig,
  fetchPushConfig,
  generateAiSummary,
  publishToYouTube,
  sendTestPush,
  subscribePush,
  createGrant,
  createUserAdmin,
  deleteGoogleSync,
  disconnectGoogle,
  fetchGoogleFolders,
  fetchGoogleStatus,
  runGoogleSync,
  updateGoogleSync,
  deleteUserAdmin,
  fetchAdminUsers,
  fetchGrants,
  fetchMe,
  fetchUserDirectory,
  logout,
  revokeGrant,
  updateUserAdmin,
  bulkDeleteObjects,
  bulkMoveObjects,
  bulkPresignObjects,
  createBucket,
  createFolder,
  createShare,
  deleteFileReviewCommentApi,
  deleteObject,
  fetchArchiveListing,
  fetchFileReview,
  fetchOverview,
  fetchShares,
  fetchTextPreview,
  generateReviewBriefing,
  getFolderZipUrl,
  moveObject,
  presignObject,
  revokeShare,
  setFileReviewStatusApi,
  toggleFileReviewCommentApi,
  triggerStreamingZipDownload,
  uploadFileWithProgress,
} from './api.js';
import { CATEGORY_LABELS, categoryIconSvg, escapeHtml, folderIconSvg, formatBytes, formatDate, formatMediaTimestamp, formatNumber, formatRelativeDate, getExtension } from './format.js';
import {
  buildProjectTree,
  findProjectTreeNode,
  makeFileId,
  renderArchiveInspector,
  renderDrawerTimelinePins,
  renderExplorerHeader,
  renderFilesCollection,
  renderFoldersSection,
  renderOverview,
  renderPreviewDrawer,
  renderPreviewReviewSection,
  renderProjectFoldersSection,
  renderSharesView,
  renderSidebar,
} from './ui.js';
import { maybeAutoStartTour, startGuidedTour } from './tour.js';

// Favoritos e árvore expandida ficam por usuário (ajustados em scopeStorageToUser após o login)
let STORAGE_FAV_KEY = 'garage-drive:favorites';
const STORAGE_VIEW_KEY = 'garage-drive:view-mode';
let STORAGE_TREE_KEY = 'garage-drive:expanded-tree';
const REVIEWER_NAME_KEY = 'garage-drive:reviewer-name';
const UPLOAD_CONCURRENCY = 2;

function loadExpandedTree() {
  try {
    return new Set(JSON.parse(localStorage.getItem(STORAGE_TREE_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

function saveExpandedTree(set) {
  try {
    localStorage.setItem(STORAGE_TREE_KEY, JSON.stringify(Array.from(set)));
  } catch {
    // ignore
  }
}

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

function scopeStorageToUser(username) {
  const legacyFav = STORAGE_FAV_KEY;
  const legacyTree = STORAGE_TREE_KEY;
  STORAGE_FAV_KEY = `garage-drive:${username}:favorites`;
  STORAGE_TREE_KEY = `garage-drive:${username}:expanded-tree`;
  try {
    // Migra os favoritos do admin da versão anterior (antes do login por usuário)
    if (state.me?.role === 'admin' && !localStorage.getItem(STORAGE_FAV_KEY) && localStorage.getItem(legacyFav)) {
      localStorage.setItem(STORAGE_FAV_KEY, localStorage.getItem(legacyFav));
      localStorage.setItem(STORAGE_TREE_KEY, localStorage.getItem(legacyTree) || '[]');
    }
  } catch {
    // ignore
  }
  state.favorites = loadFavorites();
  state.expandedTreeNodes = loadExpandedTree();
}

const state = {
  me: null,
  integrations: {},
  youtubeFile: null,
  overview: null,
  shares: [],
  nav: {
    mode: 'overview',
    projectId: null,
    projectPath: '',
    projectBucketFilter: 'all',
    bucket: null,
    prefix: '',
  },
  projectFlatMode: false,
  expandedTreeNodes: loadExpandedTree(),
  search: '',
  typeFilter: 'all',
  reviewFilter: 'all',
  sort: 'date-desc',
  viewMode: localStorage.getItem(STORAGE_VIEW_KEY) || 'grid',
  favorites: loadFavorites(),
  selectedFile: null,
  drawerReview: null,
  drawerMediaDuration: 0,
  drawerCapturedSec: 0,
  currentVisibleFiles: [],
  selectedKeys: new Set(),
  lastCheckedIdx: null,
  archiveInspector: {
    fileId: null,
    loading: false,
    error: null,
    data: null,
    filter: '',
  },
  trayItems: [],
  trayMinimized: false,
  activeUploadWorkers: 0,
  pendingDelete: null, // { mode: 'single'|'bulk', bucket?, key?, items? }
  pendingMove: null,
  shareDraft: null,
  paletteItems: [],
  paletteActiveIdx: 0,
  suppressHashSync: false,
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
  navCountShares: document.getElementById('nav-count-shares'),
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
  btnOpenPalette: document.getElementById('btn-open-palette'),
  btnNewDropLink: document.getElementById('btn-new-drop-link'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnToggleSidebar: document.getElementById('btn-toggle-sidebar'),
  typeFilters: document.getElementById('type-filters'),
  reviewFilterSelect: document.getElementById('review-filter-select'),
  sortSelect: document.getElementById('sort-select'),
  btnViewGrid: document.getElementById('btn-view-grid'),
  btnViewList: document.getElementById('btn-view-list'),
  workspace: document.getElementById('workspace'),
  previewDrawer: document.getElementById('preview-drawer'),
  previewBadge: document.getElementById('preview-badge'),
  previewCounter: document.getElementById('preview-counter'),
  previewFilename: document.getElementById('preview-filename'),
  previewStage: document.getElementById('preview-stage'),
  previewTimelineWrap: document.getElementById('preview-timeline-wrap'),
  drawerTimelineProgress: document.getElementById('drawer-timeline-progress'),
  drawerTimelinePins: document.getElementById('drawer-timeline-pins'),
  previewReviewSection: document.getElementById('preview-review-section'),
  previewActions: document.getElementById('preview-actions'),
  previewInspector: document.getElementById('preview-inspector'),
  previewMeta: document.getElementById('preview-meta'),
  btnPrevFile: document.getElementById('btn-prev-file'),
  btnNextFile: document.getElementById('btn-next-file'),
  btnClosePreview: document.getElementById('btn-close-preview'),
  bulkBar: document.getElementById('bulk-action-bar'),
  bulkCountBadge: document.getElementById('bulk-count-badge'),
  bulkSummaryText: document.getElementById('bulk-summary-text'),
  btnBulkSelectAll: document.getElementById('btn-bulk-select-all'),
  btnBulkZip: document.getElementById('btn-bulk-zip'),
  btnBulkShare: document.getElementById('btn-bulk-share'),
  btnBulkBriefing: document.getElementById('btn-bulk-briefing'),
  btnBulkLinks: document.getElementById('btn-bulk-links'),
  btnBulkMove: document.getElementById('btn-bulk-move'),
  btnBulkDelete: document.getElementById('btn-bulk-delete'),
  btnBulkClear: document.getElementById('btn-bulk-clear'),
  uploadTray: document.getElementById('upload-tray'),
  uploadTrayTitle: document.getElementById('upload-tray-title'),
  uploadTrayOverallFill: document.getElementById('upload-tray-overall-fill'),
  uploadTrayBody: document.getElementById('upload-tray-body'),
  btnTrayToggle: document.getElementById('btn-tray-toggle'),
  btnTrayClose: document.getElementById('btn-tray-close'),
  modalUpload: document.getElementById('modal-upload'),
  uploadBucket: document.getElementById('upload-bucket'),
  uploadPrefix: document.getElementById('upload-prefix'),
  prefixSuggestions: document.getElementById('prefix-suggestions'),
  uploadDropzone: document.getElementById('upload-dropzone'),
  inputFiles: document.getElementById('input-files'),
  inputFolder: document.getElementById('input-folder'),
  btnPickFiles: document.getElementById('btn-pick-files'),
  btnPickFolder: document.getElementById('btn-pick-folder'),
  modalShare: document.getElementById('modal-share'),
  modalShareKicker: document.getElementById('modal-share-kicker'),
  modalShareTitle: document.getElementById('modal-share-title'),
  formShare: document.getElementById('form-share'),
  shareTargetSummary: document.getElementById('share-target-summary'),
  shareDropFields: document.getElementById('share-drop-fields'),
  shareDropBucket: document.getElementById('share-drop-bucket'),
  shareDropPrefix: document.getElementById('share-drop-prefix'),
  shareTitleInput: document.getElementById('share-title-input'),
  shareExpiresSelect: document.getElementById('share-expires-select'),
  shareNoteInput: document.getElementById('share-note-input'),
  shareAllowReviewRow: document.getElementById('share-allow-review-row'),
  shareAllowReview: document.getElementById('share-allow-review'),
  shareAllowUploadRow: document.getElementById('share-allow-upload-row'),
  shareAllowUpload: document.getElementById('share-allow-upload'),
  shareResultBox: document.getElementById('share-result-box'),
  shareResultUrl: document.getElementById('share-result-url'),
  btnCopyCreatedShare: document.getElementById('btn-copy-created-share'),
  btnOpenCreatedShare: document.getElementById('btn-open-created-share'),
  btnSubmitShare: document.getElementById('btn-submit-share'),
  modalBriefing: document.getElementById('modal-briefing'),
  briefingSummaryHint: document.getElementById('briefing-summary-hint'),
  briefingMarkdownOutput: document.getElementById('briefing-markdown-output'),
  btnCopyBriefing: document.getElementById('btn-copy-briefing'),
  modalBulkMove: document.getElementById('modal-bulk-move'),
  formBulkMove: document.getElementById('form-bulk-move'),
  bulkMoveHint: document.getElementById('bulk-move-hint'),
  bulkMoveBucket: document.getElementById('bulk-move-bucket'),
  bulkMovePrefix: document.getElementById('bulk-move-prefix'),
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
  modalPalette: document.getElementById('modal-palette'),
  paletteInput: document.getElementById('palette-input'),
  paletteResults: document.getElementById('palette-results'),
  toastContainer: document.getElementById('toast-container'),
};

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  el.toastContainer.appendChild(node);
  setTimeout(() => node.remove(), 4500);
}

async function copyText(text, label = 'Texto') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copiado para a área de transferência.`, 'success');
  } catch {
    // textos longos (ex.: prompt para IA) não cabem no aviso: pede para copiar do campo
    toast(text.length > 200 ? 'Não deu para copiar sozinho. Selecione o texto e use ⌘C / Ctrl+C.' : `Copie manualmente: ${text}`, 'info');
  }
}

function setConnectionState(kind, label) {
  el.connectionPill.className = `status-pill status-${kind}`;
  el.connectionLabel.textContent = label;
}

// ---------------------------------------------------------------------------
// 1. Deep Links na URL (sincronização bidirecional via hash)
// ---------------------------------------------------------------------------
function buildHashFromState() {
  const p = new URLSearchParams();
  const { nav } = state;
  if (nav.mode === 'bucket' && nav.bucket) {
    p.set('bucket', nav.bucket);
    if (nav.prefix) p.set('prefix', nav.prefix);
  } else if (nav.mode === 'project' && nav.projectId) {
    p.set('project', nav.projectId);
    if (nav.projectPath) p.set('sub', nav.projectPath);
    if (nav.projectBucketFilter && nav.projectBucketFilter !== 'all') p.set('b', nav.projectBucketFilter);
  } else if (nav.mode && nav.mode !== 'overview') {
    p.set('view', nav.mode);
  }
  if (state.typeFilter !== 'all') p.set('type', state.typeFilter);
  if (state.reviewFilter !== 'all') p.set('review', state.reviewFilter);
  if (state.search.trim()) p.set('q', state.search.trim());
  const str = p.toString();
  return str ? `#${str}` : '';
}

function syncUrlHash(push = false) {
  if (state.suppressHashSync) return;
  const targetHash = buildHashFromState();
  const currentHash = window.location.hash || '';
  if (targetHash === currentHash) return;
  const newUrl = `${window.location.pathname}${window.location.search}${targetHash}`;
  if (push) {
    window.history.pushState(null, '', newUrl);
  } else {
    window.history.replaceState(null, '', newUrl);
  }
}

function applyStateFromHash() {
  const raw = (window.location.hash || '').replace(/^#/, '');
  const p = new URLSearchParams(raw);
  state.suppressHashSync = true;
  try {
    if (p.has('bucket')) {
      state.nav.mode = 'bucket';
      state.nav.bucket = p.get('bucket') || null;
      state.nav.prefix = p.get('prefix') || '';
      state.nav.projectId = null;
    } else if (p.has('project')) {
      state.nav.mode = 'project';
      state.nav.projectId = p.get('project') || null;
      state.nav.projectPath = p.get('sub') || '';
      state.nav.projectBucketFilter = p.get('b') || 'all';
      state.nav.bucket = null;
      state.nav.prefix = '';
      if (state.nav.projectId) {
        ensureProjectAncestorsExpanded(state.nav.projectId, state.nav.projectPath);
      }
    } else if (p.has('view')) {
      state.nav.mode = p.get('view') || 'overview';
      state.nav.bucket = null;
      state.nav.prefix = '';
      state.nav.projectId = null;
    } else {
      state.nav.mode = 'overview';
      state.nav.bucket = null;
      state.nav.prefix = '';
      state.nav.projectId = null;
    }

    state.pendingFileKey = p.get('file') || null;
    state.typeFilter = p.get('type') || 'all';
    state.reviewFilter = p.get('review') || 'all';
    state.search = p.get('q') || '';
    el.globalSearch.value = state.search;
    if (el.reviewFilterSelect) el.reviewFilterSelect.value = state.reviewFilter;
    el.btnClearSearch.classList.toggle('hidden', state.search.length === 0);
    el.typeFilters.querySelectorAll('.filter-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.type === state.typeFilter);
    });
  } finally {
    state.suppressHashSync = false;
  }
}

// ---------------------------------------------------------------------------
// 2. Carregamento & Estado Principal
// ---------------------------------------------------------------------------
async function loadOverview(forceRefresh = false) {
  setConnectionState('info', forceRefresh ? 'Sincronizando…' : 'Conectando…');
  try {
    state.overview = await fetchOverview(forceRefresh);
    if (state.nav.mode === 'shares') {
      const sh = await fetchShares().catch(() => ({ shares: [] }));
      state.shares = sh.shares || [];
    }
    setConnectionState('success', 'Online • Garage S3');
    populateBucketSelects();
    renderAll();
    if (state.pendingFileKey && state.nav.bucket) {
      const key = state.pendingFileKey;
      state.pendingFileKey = null;
      selectFile(state.nav.bucket, key);
    }
    if (!forceRefresh) {
      maybeAutoStartTour({ onOpenQuickGuide: () => openModal('modal-help') });
    }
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

async function openSharesTab() {
  state.nav.mode = 'shares';
  state.nav.bucket = null;
  state.nav.prefix = '';
  state.nav.projectId = null;
  syncUrlHash(true);
  try {
    const res = await fetchShares();
    state.shares = res.shares || [];
    if (state.overview) {
      state.overview.sharesCount = state.shares.filter((s) => !s.expired).length;
    }
  } catch (err) {
    toast(err.message, 'error');
  }
  renderAll();
}

function populateBucketSelects() {
  if (!state.overview) return;
  const opts = state.overview.buckets
    .map((b) => `<option value="${escapeHtml(b.name)}">${escapeHtml(b.name)} (${formatBytes(b.totalBytes)})</option>`)
    .join('');
  el.uploadBucket.innerHTML = opts;
  el.moveTargetBucket.innerHTML = opts;
  el.bulkMoveBucket.innerHTML = opts;
  el.shareDropBucket.innerHTML = opts;

  const suggestions = new Set();
  for (const obj of state.overview.objects) {
    const parts = obj.key.split('/');
    if (parts.length >= 2) suggestions.add(`${parts[0]}/`);
    if (parts.length >= 3) suggestions.add(`${parts[0]}/${parts[1]}/`);
  }
  el.prefixSuggestions.innerHTML = Array.from(suggestions)
    .sort()
    .slice(0, 120)
    .map((s) => `<option value="${escapeHtml(s)}"></option>`)
    .join('');
}

function applyFiltersAndSort(files) {
  const q = state.search.trim().toLowerCase();
  let list = files;

  if (state.typeFilter !== 'all') {
    list = list.filter((f) => f.category === state.typeFilter);
  }
  if (state.reviewFilter !== 'all') {
    if (state.reviewFilter === 'comments') {
      list = list.filter((f) => (f.openCommentsCount || 0) > 0);
    } else {
      list = list.filter((f) => (f.reviewStatus || 'none') === state.reviewFilter);
    }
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

function ensureProjectAncestorsExpanded(projectId, relPath = '') {
  if (!projectId) return;
  state.expandedTreeNodes.add(`proj::${projectId}`);
  if (relPath) {
    const segs = String(relPath).split('/').filter(Boolean);
    let acc = '';
    for (const s of segs) {
      acc += `${s}/`;
      state.expandedTreeNodes.add(`node::${projectId}::${acc}`);
    }
  }
  saveExpandedTree(state.expandedTreeNodes);
}

function getDefaultUploadTarget() {
  if (state.nav.mode === 'bucket' && state.nav.bucket) {
    return { bucket: state.nav.bucket, prefix: state.nav.prefix || '' };
  }
  if (state.nav.mode === 'project' && state.overview) {
    const p = state.overview.projects.find((item) => item.id === state.nav.projectId);
    if (p && p.buckets.length > 0) {
      const pFiles = state.overview.objects.filter((o) => o.projectId === p.id);
      const tree = buildProjectTree(p, pFiles, state.overview.folderMarkers || []);
      const curNode = findProjectTreeNode(tree, state.nav.projectPath || '');
      if (curNode && curNode.bucket) {
        return { bucket: curNode.bucket, prefix: curNode.s3Prefix || '' };
      }
      const preferredBucket = state.nav.projectBucketFilter !== 'all' ? state.nav.projectBucketFilter : p.buckets[0];
      const matchingPrefix = (p.prefixes || []).find((pr) => pr.startsWith(`${preferredBucket}/`));
      const prefix = matchingPrefix ? matchingPrefix.slice(preferredBucket.length + 1) : '';
      return { bucket: preferredBucket, prefix };
    }
  }
  if (!isAdminUser() && getHome()) {
    return { bucket: getHome().bucket, prefix: getHome().prefix };
  }
  const preferred =
    state.overview?.buckets.find((b) => b.name === 'mac-backups')?.name ||
    state.overview?.buckets[0]?.name ||
    '';
  return { bucket: preferred, prefix: '' };
}

// ---------------------------------------------------------------------------
// 3. Seleção Múltipla & Barra de Ações em Lote
// ---------------------------------------------------------------------------
function getSelectedObjects() {
  if (!state.overview || state.selectedKeys.size === 0) return [];
  return state.overview.objects.filter((o) => state.selectedKeys.has(makeFileId(o.bucket, o.key)));
}

function renderBulkBar() {
  const selected = getSelectedObjects();
  if (selected.length === 0) {
    el.bulkBar.classList.add('hidden');
    return;
  }
  const totalBytes = selected.reduce((a, b) => a + (b.size || 0), 0);
  el.bulkCountBadge.textContent = formatNumber(selected.length);
  el.bulkSummaryText.textContent = `selecionado(s) • ${formatBytes(totalBytes)}`;
  el.bulkBar.classList.remove('hidden');
}

function clearMultiSelection() {
  if (state.selectedKeys.size === 0) return;
  state.selectedKeys.clear();
  state.lastCheckedIdx = null;
  renderAll();
}

function selectAllVisible() {
  if (!state.currentVisibleFiles.length) return;
  const allAlready = state.currentVisibleFiles.every((f) => state.selectedKeys.has(makeFileId(f.bucket, f.key)));
  if (allAlready) {
    for (const f of state.currentVisibleFiles) state.selectedKeys.delete(makeFileId(f.bucket, f.key));
  } else {
    for (const f of state.currentVisibleFiles) state.selectedKeys.add(makeFileId(f.bucket, f.key));
  }
  renderAll();
}

// ---------------------------------------------------------------------------
// 4. Renderização Principal
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 3B. Conta, Meu Espaço e permissões no cliente (o servidor sempre revalida)
// ---------------------------------------------------------------------------
function isAdminUser() {
  return state.me?.role === 'admin';
}

function getHome() {
  return state.overview?.workspace?.home || state.me?.home || null;
}

function getInitials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] || '?').slice(0, 2);
  return letters.toUpperCase();
}

function findGrantForLocation(bucket, prefix) {
  const shared = state.overview?.workspace?.sharedWithMe || [];
  return shared
    .filter((g) => grantKindOf(g) !== 'file' && g.bucket === bucket && String(prefix || '').startsWith(g.prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0] || null;
}

// Nome amigável de uma pasta recebida ("Espaço de Fulano" quando é o espaço pessoal inteiro)
function grantLabel(g) {
  const kind = grantKindOf(g);
  if (kind === 'file') return g.prefix.split('/').pop();
  if (kind === 'bucket') return `Bucket ${g.bucket}`;
  const home = getHome();
  const segs = g.prefix.split('/').filter(Boolean);
  if (home && g.bucket === home.bucket && segs.length === 1) return `Espaço de ${String(g.ownerName).split(' ')[0]}`;
  return segs.pop() || g.bucket;
}

function isInHome(bucket, prefix) {
  const home = getHome();
  return Boolean(home && bucket === home.bucket && String(prefix || '').startsWith(home.prefix));
}

function canWriteLocation(bucket, prefix) {
  if (isAdminUser()) return true;
  if (isInHome(bucket, prefix)) return true;
  return findGrantForLocation(bucket, prefix)?.permission === 'write';
}

function canShareWithPeople(bucket, prefix) {
  if (!state.me) return false;
  if (isAdminUser()) return true;
  return isInHome(bucket, prefix);
}

function goHome() {
  const home = getHome();
  if (home) navigateTo({ mode: 'bucket', bucket: home.bucket, prefix: home.prefix });
}

function renderUserChip() {
  if (!state.me) return;
  document.body.classList.toggle('is-admin', isAdminUser());
  document.getElementById('user-avatar').textContent = getInitials(state.me.name);
  document.getElementById('user-name').textContent = state.me.name;
  document.getElementById('user-role').textContent = isAdminUser() ? `Administrador • @${state.me.username}` : `@${state.me.username}`;
  document.getElementById('btn-open-password').textContent = state.me.hasPassword === false ? 'Criar senha' : 'Trocar senha';
}

function renderWorkspaceNav() {
  const ws = state.overview?.workspace;
  const list = document.getElementById('sidebar-shared-with-me');
  if (!ws || !list) return;
  const inHomeNow = state.nav.mode === 'bucket' && isInHome(state.nav.bucket, state.nav.prefix);
  document.getElementById('nav-my-space').classList.toggle('active', inHomeNow);

  const shared = ws.sharedWithMe || [];
  if (shared.length === 0) {
    list.innerHTML = `<div class="nav-empty-hint">Nada compartilhado com você ainda.</div>`;
    return;
  }
  list.innerHTML = shared
    .map((g) => {
      const label = grantLabel(g);
      const isFile = grantKindOf(g) === 'file';
      const openPrefix = isFile ? fileDir(g.prefix) : g.prefix;
      const active = isFile
        ? state.selectedFile?.bucket === g.bucket && state.selectedFile?.key === g.prefix
        : state.nav.mode === 'bucket' && state.nav.bucket === g.bucket && (state.nav.prefix || '').startsWith(g.prefix);
      return `
        <button class="nav-item${active ? ' active' : ''}" data-open-folder-bucket="${escapeHtml(g.bucket)}" data-open-folder-prefix="${escapeHtml(openPrefix)}"${isFile ? ` data-open-file-key="${escapeHtml(g.prefix)}"` : ''} type="button" title="${escapeHtml(label)} • de ${escapeHtml(g.ownerName)} (${g.permission === 'write' ? 'pode editar' : 'somente leitura'})">
          <span class="nav-icon" aria-hidden="true">${isFile ? categoryIconSvg('document', 15) : folderIconSvg(15)}</span>
          <span class="nav-text">${escapeHtml(label)}</span>
          <span class="nav-owner">${escapeHtml(String(g.ownerName).split(' ')[0])}</span>
        </button>
      `;
    })
    .join('');
}

function renderPersonalHome() {
  const home = getHome();
  const ws = state.overview.workspace || {};
  const homeObjects = state.overview.objects.filter((o) => o.bucket === home.bucket);
  const { folders, directFiles } = splitIntoVirtualFolders(home.bucket, home.prefix, homeObjects);
  const mineBytes = homeObjects.filter((o) => o.key.startsWith(home.prefix)).reduce((a, o) => a + o.size, 0);
  const shared = ws.sharedWithMe || [];
  const sharedFolders = shared.map((g) => {
    const objs = state.overview.objects.filter((o) => o.bucket === g.bucket && o.key.startsWith(g.prefix));
    return {
      bucket: g.bucket,
      prefix: g.prefix,
      name: grantLabel(g),
      count: objs.length,
      bytes: objs.reduce((a, o) => a + o.size, 0),
    };
  });
  const recent = state.overview.objects.slice(0, 10);
  state.currentVisibleFiles = applyFiltersAndSort(directFiles);
  const firstName = String(state.me.name || '').split(' ')[0];

  return `
    <div class="page-header">
      <div class="page-title-block">
        <h1>Olá, ${escapeHtml(firstName)}</h1>
        <p class="page-subtitle">Este é o seu espaço pessoal. Só você vê o que está aqui, a não ser que compartilhe uma pasta.</p>
        <div class="brand-dual-bar" aria-hidden="true"><span></span><span></span></div>
      </div>
      <div class="page-actions">
        <button class="btn-secondary" data-open-agent-prompt type="button" title="Gera um prompt para sua IA criar uma skill de envio organizado e backup">✦ Prompt para IA</button>
        <button class="btn-secondary" id="btn-open-new-folder" type="button">+ Nova Pasta</button>
        <button class="btn-primary-navy" id="btn-hero-upload" type="button">+ Enviar Arquivos</button>
      </div>
    </div>

    <section class="kpi-grid" aria-label="Resumo do seu espaço">
      <div class="kpi-card">
        <div class="kpi-label">Meu Espaço</div>
        <div class="kpi-value">${formatBytes(mineBytes)}</div>
        <div class="kpi-meta">${formatNumber(homeObjects.filter((o) => o.key.startsWith(home.prefix)).length)} arquivos</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Compartilhados comigo</div>
        <div class="kpi-value">${formatNumber(shared.length)}</div>
        <div class="kpi-meta">pastas de outras pessoas</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Que compartilhei</div>
        <div class="kpi-value">${formatNumber((ws.sharedByMe || []).length)}</div>
        <div class="kpi-meta">acessos concedidos</div>
      </div>
    </section>

    <section class="section-block">
      <div class="section-heading">
        <div class="section-heading-left">
          <span class="section-num">01</span>
          <h2>Minhas Pastas</h2>
        </div>
        <button class="text-btn" data-open-home type="button">Abrir meu espaço →</button>
      </div>
      ${
        folders.length || directFiles.length
          ? `${renderFoldersSection(folders, canShareWithPeople)}${directFiles.length ? renderFilesCollection(state.currentVisibleFiles, state) : ''}`
          : `<div class="empty-state"><h3>Seu espaço está vazio</h3><p>Crie uma pasta ou arraste arquivos para cá para começar.</p></div>`
      }
    </section>

    <section class="section-block">
      <div class="section-heading">
        <div class="section-heading-left">
          <span class="section-num">02</span>
          <h2>Compartilhados comigo</h2>
        </div>
        <span class="section-sub">Pastas que outras pessoas abriram para você</span>
      </div>
      ${
        sharedFolders.length
          ? renderFoldersSection(sharedFolders)
          : `<p class="section-sub">Quando alguém compartilhar uma pasta com você, ela aparece aqui e na barra lateral.</p>`
      }
    </section>

    ${
      recent.length
        ? `<section class="section-block">
      <div class="section-heading">
        <div class="section-heading-left">
          <span class="section-num">03</span>
          <h2>Recentes</h2>
        </div>
        <button class="text-btn" data-nav="recent" type="button">Ver todos os recentes →</button>
      </div>
      ${renderFilesCollection(recent, state)}
    </section>`
        : ''
    }
  `;
}

function renderAll() {
  if (!state.overview) return;
  renderSidebar(state, el);
  renderWorkspaceNav();
  renderBulkBar();

  el.btnViewGrid.classList.toggle('active', state.viewMode === 'grid');
  el.btnViewList.classList.toggle('active', state.viewMode === 'list');

  const q = state.search.trim();
  const hasGlobalFilter = q.length > 0 || state.typeFilter !== 'all' || state.reviewFilter !== 'all';

  if (state.nav.mode === 'shares') {
    state.currentVisibleFiles = [];
    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: 'Links Compartilhados (/s/)',
        subtitle: 'Gerencie páginas públicas de entrega e links de recebimento de arquivos sem expor sua senha do Drive.',
        breadcrumbsHtml: `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button><span class="crumb-sep">›</span><span class="crumb-btn current">Links Compartilhados</span>`,
        actionsHtml: `<button class="btn-primary-navy" id="btn-hero-drop-link" type="button">+ Novo Link de Recebimento</button>`,
      })}
      ${renderSharesView(state.shares)}
    `;
    return;
  }

  if (state.nav.mode === 'overview' && !hasGlobalFilter) {
    if (!isAdminUser() && getHome()) {
      el.workspace.innerHTML = renderPersonalHome();
      return;
    }
    state.currentVisibleFiles = state.overview.objects.slice(0, 12);
    el.workspace.innerHTML = renderOverview(state);
    return;
  }

  if (state.nav.mode === 'overview' && hasGlobalFilter) {
    const filtered = applyFiltersAndSort(state.overview.objects);
    state.currentVisibleFiles = filtered;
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
    state.currentVisibleFiles = filtered;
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
    const favObjects = state.overview.objects.filter((o) => state.favorites.has(makeFileId(o.bucket, o.key)));
    const filtered = applyFiltersAndSort(favObjects);
    state.currentVisibleFiles = filtered;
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

    const allProjFiles = state.overview.objects.filter((o) => o.projectId === project.id);
    const tree = buildProjectTree(project, allProjFiles, state.overview.folderMarkers || []);
    const curNode = findProjectTreeNode(tree, state.nav.projectPath || '');
    const activeRel = curNode.relPath || '';
    if (activeRel !== (state.nav.projectPath || '')) {
      state.nav.projectPath = activeRel;
    }

    // Breadcrumbs interativos do Projeto + Pastas & Subpastas
    const crumbs = [
      `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button>`,
      `<span class="crumb-sep">›</span>`,
      `<button class="crumb-btn${!activeRel ? ' current' : ''}" data-open-project="${escapeHtml(project.id)}" type="button">${escapeHtml(project.name)}</button>`,
    ];
    if (activeRel) {
      const segs = activeRel.split('/').filter(Boolean);
      let acc = '';
      segs.forEach((seg, idx) => {
        acc += `${seg}/`;
        const isLast = idx === segs.length - 1;
        crumbs.push(`<span class="crumb-sep">›</span>`);
        crumbs.push(
          `<button class="crumb-btn${isLast ? ' current' : ''}" data-open-proj-node="${escapeHtml(project.id)}" data-proj-rel="${escapeHtml(acc)}" type="button">${escapeHtml(seg)}</button>`
        );
      });
    }

    const hasSubtreeFolders = tree.children.length > 0;
    const modeStripHtml = hasSubtreeFolders
      ? `
        <div class="subfilter-strip">
          <span class="subfilter-label">Modo do projeto:</span>
          <button class="filter-pill${!state.projectFlatMode ? ' active' : ''}" data-proj-view-mode="tree" type="button">📁 Pastas &amp; Subpastas</button>
          <button class="filter-pill${state.projectFlatMode ? ' active' : ''}" data-proj-view-mode="flat" type="button">📄 Todos os arquivos (${formatNumber(allProjFiles.length)})</button>
        </div>
      `
      : '';

    const actionsHtml = `
      <button class="btn-secondary" id="btn-briefing-current-project" type="button" title="Gerar prompt de ajustes pendentes para IA ou editor">Briefing IA</button>
      <button class="btn-secondary" id="btn-zip-current-project" type="button">Baixar .zip</button>
      <button class="btn-secondary" id="btn-share-current-project" type="button">Compartilhar (/s/)</button>
      ${curNode.bucket ? `<button class="btn-secondary" id="btn-open-new-folder" type="button">+ Nova Pasta</button>` : ''}
      <button class="btn-primary-navy" id="btn-hero-upload" type="button">+ Enviar aqui</button>
    `;

    const scopedAllInNode = curNode.allFiles || allProjFiles;

    if (state.projectFlatMode || hasGlobalFilter || !hasSubtreeFolders) {
      const filtered = applyFiltersAndSort(scopedAllInNode);
      state.currentVisibleFiles = filtered;
      el.workspace.innerHTML = `
        ${renderExplorerHeader({
          title: activeRel ? curNode.name : project.name,
          subtitle: `${project.description} • ${formatNumber(filtered.length)} arquivo(s) (${formatBytes(filtered.reduce((a, b) => a + b.size, 0))})`,
          breadcrumbsHtml: crumbs.join(''),
          actionsHtml,
          subfiltersHtml: modeStripHtml,
        })}
        ${renderFilesCollection(filtered, state)}
      `;
      return;
    }

    const sortedDirect = applyFiltersAndSort(curNode.directFiles || []);
    state.currentVisibleFiles = sortedDirect;

    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: activeRel ? curNode.name : project.name,
        subtitle: `${formatNumber(curNode.children.length)} pasta(s) • ${formatNumber(sortedDirect.length)} arquivo(s) neste nível • Total no ramo: ${formatBytes(curNode.bytes)}`,
        breadcrumbsHtml: crumbs.join(''),
        actionsHtml,
        subfiltersHtml: modeStripHtml,
      })}
      ${renderProjectFoldersSection(project.id, curNode.children)}
      ${sortedDirect.length > 0 || curNode.children.length === 0 ? renderFilesCollection(sortedDirect, state) : ''}
    `;
    return;
  }

  if (state.nav.mode === 'bucket') {
    const bucketName = state.nav.bucket;
    const prefix = state.nav.prefix || '';
    const bucketMeta = state.overview.buckets.find((b) => b.name === bucketName);
    const bucketObjects = state.overview.objects.filter((o) => o.bucket === bucketName);

    // Dentro do espaço pessoal ou de uma pasta recebida, a trilha começa na raiz acessível
    const home = getHome();
    const grantHere = !isAdminUser() ? findGrantForLocation(bucketName, prefix) : null;
    let crumbRootPrefix = '';
    let crumbRootLabel = bucketName;
    if (isInHome(bucketName, prefix)) {
      crumbRootPrefix = home.prefix;
      crumbRootLabel = 'Minhas Pastas';
    } else if (grantHere) {
      crumbRootPrefix = grantHere.prefix;
      crumbRootLabel = grantLabel(grantHere);
    }
    const crumbs = [
      `<button class="crumb-btn" data-nav="overview" type="button">Meu Drive</button>`,
      `<span class="crumb-sep">›</span>`,
      `<button class="crumb-btn${prefix === crumbRootPrefix ? ' current' : ''}" data-open-folder-bucket="${escapeHtml(bucketName)}" data-open-folder-prefix="${escapeHtml(crumbRootPrefix)}" type="button">${escapeHtml(crumbRootLabel)}</button>`,
    ];
    if (prefix && prefix !== crumbRootPrefix) {
      const segs = prefix.slice(crumbRootPrefix.length).split('/').filter(Boolean);
      let acc = crumbRootPrefix;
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
    const folderLabel = prefix === crumbRootPrefix ? crumbRootLabel : prefix ? prefix.split('/').filter(Boolean).pop() : bucketName;
    const writable = canWriteLocation(bucketName, prefix);
    const shareablePeople = canShareWithPeople(bucketName, prefix) && (isAdminUser() || prefix !== '');
    const grantBanner = grantHere
      ? `<div class="home-banner">Pasta compartilhada por <strong>${escapeHtml(grantHere.ownerName)}</strong> • ${grantHere.permission === 'write' ? 'você pode editar e enviar arquivos' : 'somente leitura'}</div>`
      : '';
    const actionsHtml = `
      ${
        shareablePeople
          ? `<button class="btn-secondary" data-share-user-bucket="${escapeHtml(bucketName)}" data-share-user-prefix="${escapeHtml(prefix)}" data-share-user-name="${escapeHtml(folderLabel)}" data-share-user-kind="${prefix ? 'folder' : 'bucket'}" type="button" title="Dar acesso ${prefix ? 'a esta pasta' : 'ao bucket inteiro'} para outras pessoas do Drive">${prefix ? 'Compartilhar com pessoas' : 'Compartilhar bucket'}</button>`
          : ''
      }
      <button class="btn-secondary" id="btn-briefing-current-folder" type="button" title="Gerar prompt de ajustes pendentes desta pasta">Briefing IA</button>
      <a class="btn-secondary" href="${escapeHtml(getFolderZipUrl(bucketName, prefix))}" style="text-decoration:none">Baixar .zip</a>
      <button
        class="btn-secondary"
        data-share-folder-bucket="${escapeHtml(bucketName)}"
        data-share-folder-prefix="${escapeHtml(prefix)}"
        data-share-folder-name="${escapeHtml(folderLabel)}"
        type="button"
      >
        Compartilhar (/s/)
      </button>
      ${isAdminUser() ? `<button class="btn-secondary" data-copy-text="${escapeHtml(s3PrefixUri)}" data-copy-label="URI S3 da pasta" type="button">URI S3</button>` : ''}
      ${writable ? `<button class="btn-secondary" id="btn-open-new-folder" type="button">+ Nova Pasta</button>` : ''}
      ${writable ? `<button class="btn-primary-navy" id="btn-hero-upload" type="button">+ Enviar Aqui</button>` : ''}
    `;

    if (hasGlobalFilter) {
      const scoped = bucketObjects.filter((o) => o.key.startsWith(prefix));
      const filtered = applyFiltersAndSort(scoped);
      state.currentVisibleFiles = filtered;
      el.workspace.innerHTML = `
        ${renderExplorerHeader({
          title: folderLabel,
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
    state.currentVisibleFiles = sortedDirect;

    const subtitleParts = [
      `${formatNumber(folders.length)} pastas`,
      `${formatNumber(sortedDirect.length)} arquivos neste nível`,
      bucketMeta ? `Total no bucket: ${formatBytes(bucketMeta.totalBytes)}` : '',
    ].filter(Boolean);

    el.workspace.innerHTML = `
      ${renderExplorerHeader({
        title: folderLabel,
        subtitle: subtitleParts.join(' • '),
        breadcrumbsHtml: crumbs.join(''),
        actionsHtml,
      })}
      ${grantBanner}
      ${renderFoldersSection(folders, canShareWithPeople)}
      ${sortedDirect.length > 0 || folders.length === 0 ? renderFilesCollection(sortedDirect, state) : ''}
    `;
  }
}

// ---------------------------------------------------------------------------
// 5. Preview Drawer, Navegação por Setas e Inspetor de Backups
// ---------------------------------------------------------------------------
function getPreviewNavInfo(file) {
  if (!file || !state.currentVisibleFiles.length) return null;
  const idx = state.currentVisibleFiles.findIndex((f) => f.bucket === file.bucket && f.key === file.key);
  if (idx === -1) return null;
  return { index: idx, total: state.currentVisibleFiles.length };
}

function syncFileReviewSummaryLocal(bucket, key, review) {
  if (!state.overview) return;
  const target = state.overview.objects.find((o) => o.bucket === bucket && o.key === key);
  if (target) {
    target.reviewStatus = review.status;
    target.commentsCount = review.commentsCount;
    target.openCommentsCount = review.openCommentsCount;
  }
}

function bindDrawerMediaTimeline(preserveSec = null) {
  const mediaEl = document.getElementById('drawer-media-el');
  const pinLabel = document.getElementById('drawer-pin-ts-label');
  const commentInput = document.getElementById('drawer-comment-input');

  const updateTs = (sec) => {
    state.drawerCapturedSec = Math.max(0, Number(sec) || 0);
    if (pinLabel) pinLabel.textContent = `⏱ ${formatMediaTimestamp(state.drawerCapturedSec)}`;
    if (el.drawerTimelineProgress && state.drawerMediaDuration > 0) {
      el.drawerTimelineProgress.style.width = `${Math.min(100, (state.drawerCapturedSec / state.drawerMediaDuration) * 100).toFixed(2)}%`;
    }
  };

  if (mediaEl) {
    const refreshPins = () => {
      state.drawerMediaDuration = mediaEl.duration || 0;
      if (preserveSec !== null && preserveSec > 0) {
        mediaEl.currentTime = Math.min(preserveSec, state.drawerMediaDuration || preserveSec);
      }
      if (el.drawerTimelinePins) {
        el.drawerTimelinePins.innerHTML = renderDrawerTimelinePins(state.drawerReview?.comments || [], state.drawerMediaDuration);
      }
      updateTs(mediaEl.currentTime || 0);
    };
    if (mediaEl.readyState >= 1) refreshPins();
    else mediaEl.addEventListener('loadedmetadata', refreshPins, { once: true });

    mediaEl.addEventListener('timeupdate', () => updateTs(mediaEl.currentTime || 0));
    mediaEl.addEventListener('seeked', () => updateTs(mediaEl.currentTime || 0));
  }

  if (commentInput && mediaEl) {
    commentInput.addEventListener('focus', () => {
      if (!mediaEl.paused) mediaEl.pause();
      updateTs(mediaEl.currentTime || 0);
    });
  }
}

function refreshDrawerReviewUi(preserveSec = null) {
  if (!state.selectedFile) return;
  const savedName = localStorage.getItem(REVIEWER_NAME_KEY) || '';
  renderPreviewReviewSection(el.previewReviewSection, state.selectedFile, state.drawerReview, savedName);
  if (el.drawerTimelinePins && state.drawerMediaDuration > 0) {
    el.drawerTimelinePins.innerHTML = renderDrawerTimelinePins(state.drawerReview?.comments || [], state.drawerMediaDuration);
  }
  const commentInput = document.getElementById('drawer-comment-input');
  const mediaEl = document.getElementById('drawer-media-el');
  if (commentInput && mediaEl) {
    commentInput.addEventListener('focus', () => {
      if (!mediaEl.paused) mediaEl.pause();
      state.drawerCapturedSec = Math.max(0, mediaEl.currentTime || 0);
      const pinLabel = document.getElementById('drawer-pin-ts-label');
      if (pinLabel) pinLabel.textContent = `⏱ ${formatMediaTimestamp(state.drawerCapturedSec)}`;
    });
  }
  const pinLabel = document.getElementById('drawer-pin-ts-label');
  if (pinLabel) {
    const t = preserveSec !== null ? preserveSec : mediaEl?.currentTime || 0;
    pinLabel.textContent = `⏱ ${formatMediaTimestamp(t)}`;
  }

  const form = document.getElementById('drawer-comment-form');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = state.selectedFile;
    if (!f) return;
    const author = (document.getElementById('drawer-reviewer-name')?.value || 'Time').trim();
    const text = (document.getElementById('drawer-comment-input')?.value || '').trim();
    if (!text) return;
    localStorage.setItem(REVIEWER_NAME_KEY, author);
    const pinCheck = document.getElementById('drawer-pin-ts-check');
    const tsVal = pinCheck && pinCheck.checked && mediaEl ? state.drawerCapturedSec : null;
    try {
      const res = await addFileReviewCommentApi(f.bucket, f.key, { author, text, timestampSec: tsVal });
      state.drawerReview = res.review;
      syncFileReviewSummaryLocal(f.bucket, f.key, res.review);
      renderAll();
      refreshDrawerReviewUi(tsVal);
      toast(tsVal !== null ? `Comentário salvo em ${formatMediaTimestamp(tsVal)}!` : 'Comentário adicionado!', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

async function openBriefingModal(items, title) {
  if (!items || items.length === 0) {
    toast('Nenhum arquivo neste contexto para gerar briefing.', 'info');
    return;
  }
  try {
    const res = await generateReviewBriefing({ items, title });
    el.briefingSummaryHint.textContent = `${res.filesWithFeedback} arquivo(s) com ajustes pendentes • ${res.totalOpenComments} comentário(s) aberto(s) • ${res.approvedCount} aprovado(s).`;
    el.briefingMarkdownOutput.value = res.markdown;
    openModal('modal-briefing');
    await copyText(res.markdown, 'Briefing de ajustes');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function selectFile(bucket, key) {
  const file = state.overview?.objects.find((o) => o.bucket === bucket && o.key === key);
  if (!file) return;
  state.selectedFile = file;
  state.drawerReview = null;
  state.drawerMediaDuration = 0;
  state.drawerCapturedSec = 0;
  renderAll();

  const navInfo = getPreviewNavInfo(file);
  const ext = getExtension(file.key);
  const isTextLike = file.category === 'code' || ['csv', 'tsv', 'txt', 'md', 'json'].includes(ext);

  renderPreviewDrawer(file, el, null, navInfo);
  decorateDrawerIntegrations(file);
  refreshDrawerReviewUi(0);
  bindDrawerMediaTimeline(0);

  const id = makeFileId(file.bucket, file.key);
  fetchFileReview(file.bucket, file.key)
    .then((res) => {
      if (!state.selectedFile || makeFileId(state.selectedFile.bucket, state.selectedFile.key) !== id) return;
      state.drawerReview = res.review;
      syncFileReviewSummaryLocal(file.bucket, file.key, res.review);
      refreshDrawerReviewUi();
    })
    .catch(() => {});
  if (file.inspectableArchive) {
    state.archiveInspector = { fileId: id, loading: true, error: null, data: null, filter: '' };
    renderArchiveInspector(el.previewInspector, file, state.archiveInspector);
    fetchArchiveListing(file.bucket, file.key, file.etag)
      .then((listing) => {
        if (!state.selectedFile || makeFileId(state.selectedFile.bucket, state.selectedFile.key) !== id) return;
        state.archiveInspector = { fileId: id, loading: false, error: null, data: listing, filter: '' };
        renderArchiveInspector(el.previewInspector, file, state.archiveInspector);
      })
      .catch((err) => {
        if (!state.selectedFile || makeFileId(state.selectedFile.bucket, state.selectedFile.key) !== id) return;
        state.archiveInspector = { fileId: id, loading: false, error: err.message, data: null, filter: '' };
        renderArchiveInspector(el.previewInspector, file, state.archiveInspector);
      });
  } else {
    renderArchiveInspector(el.previewInspector, null, state.archiveInspector);
  }

  if (isTextLike) {
    try {
      const text = await fetchTextPreview(file.bucket, file.key);
      if (state.selectedFile && state.selectedFile.bucket === file.bucket && state.selectedFile.key === file.key) {
        renderPreviewDrawer(file, el, text, getPreviewNavInfo(file));
        decorateDrawerIntegrations(file);
      }
    } catch (err) {
      renderPreviewDrawer(file, el, `Erro ao carregar prévia: ${err.message}`, getPreviewNavInfo(file));
      decorateDrawerIntegrations(file);
    }
  }
}

function stepPreviewFile(delta) {
  if (!state.selectedFile || state.currentVisibleFiles.length <= 1) return;
  const idx = state.currentVisibleFiles.findIndex(
    (f) => f.bucket === state.selectedFile.bucket && f.key === state.selectedFile.key
  );
  if (idx === -1) return;
  const nextIdx = (idx + delta + state.currentVisibleFiles.length) % state.currentVisibleFiles.length;
  const next = state.currentVisibleFiles[nextIdx];
  selectFile(next.bucket, next.key);
}

// ---------------------------------------------------------------------------
// 6. Bandeja de Upload em 2º Plano + Drag & Drop Recursivo + Cmd+V
// ---------------------------------------------------------------------------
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
  openModal('modal-upload');
}

function renderUploadTray() {
  const items = state.trayItems;
  if (items.length === 0) {
    el.uploadTray.classList.add('hidden');
    return;
  }

  el.uploadTray.classList.remove('hidden');
  el.uploadTrayBody.classList.toggle('hidden', state.trayMinimized);
  el.btnTrayToggle.textContent = state.trayMinimized ? '□' : '—';

  const doneCount = items.filter((i) => i.status === 'done').length;
  const errCount = items.filter((i) => i.status === 'error').length;
  const activeCount = items.filter((i) => i.status === 'pending' || i.status === 'uploading').length;

  const totalBytes = items.reduce((a, b) => a + (b.file.size || 1), 0);
  const sentBytes = items.reduce((a, b) => a + ((b.file.size || 1) * (b.progress || 0)) / 100, 0);
  const overallPct = Math.min(100, Math.round((sentBytes / (totalBytes || 1)) * 100));
  el.uploadTrayOverallFill.style.width = `${overallPct}%`;

  if (activeCount > 0) {
    el.uploadTrayTitle.textContent = `Enviando ${doneCount + 1} de ${items.length} (${overallPct}%)`;
  } else if (errCount > 0) {
    el.uploadTrayTitle.textContent = `Concluído com ${errCount} erro(s)`;
  } else {
    el.uploadTrayTitle.textContent = `${doneCount} arquivo(s) enviado(s)`;
  }

  el.uploadTrayBody.innerHTML = items
    .slice()
    .reverse()
    .map((item) => {
      let statusHtml = `<span class="tray-status">${item.progress}%</span>`;
      if (item.status === 'done') {
        statusHtml = `
          <button
            class="tray-share-btn"
            data-share-file-bucket="${escapeHtml(item.bucket)}"
            data-share-file-key="${escapeHtml(item.key)}"
            data-share-file-name="${escapeHtml(item.file.name)}"
            type="button"
          >
            Link /s/
          </button>
        `;
      } else if (item.status === 'error') {
        statusHtml = `<span class="tray-status err" title="${escapeHtml(item.error || '')}">Erro</span>`;
      }
      return `
        <div class="tray-item">
          <div class="tray-item-row">
            <span class="tray-item-name" title="s3://${escapeHtml(item.bucket)}/${escapeHtml(item.key)}">${escapeHtml(item.relPath)}</span>
            ${statusHtml}
          </div>
          <div class="queue-bar-track">
            <div class="queue-bar-fill" style="width:${item.progress}%"></div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function pumpUploadWorkers() {
  while (state.activeUploadWorkers < UPLOAD_CONCURRENCY) {
    const next = state.trayItems.find((i) => i.status === 'pending');
    if (!next) break;
    next.status = 'uploading';
    next.progress = 1;
    state.activeUploadWorkers += 1;
    renderUploadTray();

    (async () => {
      try {
        await uploadFileWithProgress(next.bucket, next.key, next.file, (pct) => {
          next.progress = pct;
          renderUploadTray();
        });
        next.status = 'done';
        next.progress = 100;
        if (next.autoCreateShare) {
          const sh = await createShare({
            kind: 'file',
            bucket: next.bucket,
            key: next.key,
            title: next.file.name,
            expiresIn: '7d',
          });
          await copyText(sh.shareUrl, 'Print enviado! Link curto (7 dias)');
        }
      } catch (err) {
        next.status = 'error';
        next.error = err.message;
        toast(`Falha ao enviar ${next.relPath}: ${err.message}`, 'error');
      } finally {
        state.activeUploadWorkers -= 1;
        renderUploadTray();
        if (state.trayItems.every((i) => i.status === 'done' || i.status === 'error')) {
          await loadOverview(true);
        } else {
          pumpUploadWorkers();
        }
      }
    })();
  }
}

function enqueueBackgroundUploads(fileEntries, targetBucket, rawPrefix = '', { autoShareSingle = false } = {}) {
  if (!fileEntries || fileEntries.length === 0) return;
  let prefix = String(rawPrefix || '').trim().replace(/^\/+/, '');
  if (prefix && !prefix.endsWith('/')) prefix += '/';

  fileEntries.forEach((entry, index) => {
    const relPath = (entry.relPath || entry.file.webkitRelativePath || entry.file.name).replace(/^\/+/, '');
    const key = `${prefix}${relPath}`;
    state.trayItems.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      file: entry.file,
      relPath,
      bucket: targetBucket,
      key,
      status: 'pending',
      progress: 0,
      error: null,
      autoCreateShare: Boolean(autoShareSingle && index === 0 && fileEntries.length === 1),
    });
  });

  state.trayMinimized = false;
  closeModal('modal-upload');
  renderUploadTray();
  pumpUploadWorkers();
}

async function readDirectoryRecursive(dirEntry, basePath = '') {
  const reader = dirEntry.createReader();
  const collected = [];
  while (true) {
    const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
    if (!batch || batch.length === 0) break;
    collected.push(...batch);
  }
  const results = [];
  for (const entry of collected) {
    const rel = basePath ? `${basePath}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
      if (file) results.push({ file, relPath: rel });
    } else if (entry.isDirectory) {
      const sub = await readDirectoryRecursive(entry, rel);
      results.push(...sub);
    }
  }
  return results;
}

async function extractDroppedFileEntries(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const webkitEntries = items.map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null)).filter(Boolean);

  if (webkitEntries.length > 0) {
    const out = [];
    for (const entry of webkitEntries) {
      if (entry.isFile) {
        const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
        if (file) out.push({ file, relPath: entry.name });
      } else if (entry.isDirectory) {
        const sub = await readDirectoryRecursive(entry, entry.name);
        out.push(...sub);
      }
    }
    if (out.length > 0) return out;
  }

  return Array.from(dataTransfer?.files || []).map((file) => ({
    file,
    relPath: file.webkitRelativePath || file.name,
  }));
}

// ---------------------------------------------------------------------------
// 7. Links Curtos (/s/:code) & Command Palette (Cmd+K)
// ---------------------------------------------------------------------------
function openShareModal(draft) {
  state.shareDraft = draft;
  el.shareResultBox.classList.add('hidden');
  el.btnSubmitShare.classList.remove('hidden');
  el.shareNoteInput.value = '';
  el.shareExpiresSelect.value = '7d';
  el.shareAllowUpload.checked = false;
  if (el.shareAllowReview) el.shareAllowReview.checked = true;

  const isDrop = draft.kind === 'drop';
  const isFolder = draft.kind === 'folder';

  el.modalShareKicker.textContent = isDrop ? 'LINK DE RECEBIMENTO (DROP REQUEST)' : 'ENTREGA & COMPARTILHAMENTO';
  el.modalShareTitle.textContent = isDrop ? 'Receber arquivos de terceiros' : 'Criar Link Curto (/s/)';
  el.shareDropFields.classList.toggle('hidden', !isDrop);
  el.shareAllowUploadRow.classList.toggle('hidden', !isFolder);
  el.shareAllowReviewRow?.classList.toggle('hidden', isDrop);

  if (isDrop) {
    const target = getDefaultUploadTarget();
    el.shareDropBucket.value = draft.bucket || target.bucket;
    const stamp = new Date().toISOString().slice(0, 10);
    el.shareDropPrefix.value = draft.prefix || `${target.prefix}recebidos-${stamp}/`;
    el.shareTitleInput.value = draft.title || `Envio de Arquivos (${stamp})`;
    el.shareTargetSummary.textContent = 'Qualquer pessoa com este link poderá enviar arquivos grandes direto para esta pasta, sem ver o restante do seu Drive.';
  } else if (draft.kind === 'file') {
    el.shareTitleInput.value = draft.title || draft.key.split('/').pop();
    el.shareTargetSummary.textContent = `Arquivo: s3://${draft.bucket}/${draft.key}`;
  } else if (draft.kind === 'folder') {
    el.shareTitleInput.value = draft.title || draft.bucket;
    el.shareTargetSummary.textContent = `Pasta completa: s3://${draft.bucket}/${draft.prefix || ''}`;
  } else if (draft.kind === 'collection') {
    el.shareTitleInput.value = draft.title || `${draft.items.length} arquivos selecionados`;
    el.shareTargetSummary.textContent = `Coleção com ${formatNumber(draft.items.length)} arquivo(s) selecionado(s).`;
  }

  openModal('modal-share');
  setTimeout(() => el.shareTitleInput.select(), 40);
}

function buildPaletteCandidates(query) {
  if (!state.overview) return [];
  const q = query.trim().toLowerCase();
  const list = [];

  const actions = [
    { kind: 'action', title: 'Iniciar Tour Guiado (Como Usar)', sub: 'Passo a passo interativo na tela', run: () => startGuidedTour({ onOpenQuickGuide: () => openModal('modal-help') }) },
    { kind: 'action', title: 'Abrir Guia Rápido & Atalhos', sub: 'Resumo visual das funções', run: () => openModal('modal-help') },
    { kind: 'action', title: 'Novo Upload de Arquivos ou Pasta', sub: 'Enviar em segundo plano', run: () => openUploadModal() },
    { kind: 'action', title: 'Criar Link de Recebimento (Drop Request)', sub: 'Receber arquivos pesados de terceiros', run: () => openShareModal({ kind: 'drop' }) },
    { kind: 'action', title: 'Gerenciar Links Compartilhados (/s/)', sub: 'Ver acessos e revogar links', run: () => openSharesTab() },
    { kind: 'action', title: 'Ir para Meu Drive (Visão Geral)', sub: 'Painel inicial', run: () => navigateTo({ mode: 'overview' }) },
    { kind: 'action', title: 'Ir para Favoritos', sub: 'Arquivos com estrela', run: () => navigateTo({ mode: 'favorites' }) },
    ...(isAdminUser() ? [{ kind: 'action', title: 'Criar Novo Bucket S3', sub: 'Garage S3', run: () => openModal('modal-bucket') }] : []),
    { kind: 'action', title: 'Sincronizar / Atualizar S3', sub: 'Recarregar inventário', run: () => loadOverview(true) },
  ];

  for (const a of actions) {
    if (!q || a.title.toLowerCase().includes(q) || a.sub.toLowerCase().includes(q)) list.push(a);
  }

  for (const p of state.overview.projects) {
    if (!q || p.name.toLowerCase().includes(q) || p.tag.toLowerCase().includes(q)) {
      list.push({
        kind: 'project',
        title: p.name,
        sub: `Projeto • ${formatNumber(p.objectCount)} arquivos (${formatBytes(p.totalBytes)})`,
        color: p.color,
        run: () => navigateTo({ mode: 'project', projectId: p.id }),
      });
    }
  }

  for (const b of state.overview.buckets) {
    if (!q || b.name.toLowerCase().includes(q)) {
      list.push({
        kind: 'bucket',
        title: b.name,
        sub: `Bucket S3 • ${formatNumber(b.objectCount)} objetos (${formatBytes(b.totalBytes)})`,
        run: () => navigateTo({ mode: 'bucket', bucket: b.name, prefix: '' }),
      });
    }
  }

  // Pastas descobertas
  const seenFolders = new Set();
  for (const obj of state.overview.objects) {
    const parts = obj.key.split('/');
    if (parts.length > 1) {
      let acc = '';
      for (let i = 0; i < Math.min(parts.length - 1, 3); i += 1) {
        acc += `${parts[i]}/`;
        const fk = `${obj.bucket}::${acc}`;
        if (seenFolders.has(fk)) continue;
        seenFolders.add(fk);
        if (q && `${obj.bucket}/${acc}`.toLowerCase().includes(q)) {
          list.push({
            kind: 'folder',
            title: acc.replace(/\/$/, ''),
            sub: `Pasta em ${obj.bucket}`,
            run: () => navigateTo({ mode: 'bucket', bucket: obj.bucket, prefix: acc }),
          });
        }
      }
    }
  }

  // Arquivos
  let matchedFiles = 0;
  for (const f of state.overview.objects) {
    if (matchedFiles >= 20) break;
    if (!q && matchedFiles >= 6) break;
    if (!q || f.name.toLowerCase().includes(q) || f.key.toLowerCase().includes(q)) {
      matchedFiles += 1;
      list.push({
        kind: 'file',
        category: f.category,
        title: f.name,
        sub: `${f.bucket}/${f.key} • ${formatBytes(f.size)}`,
        run: () => {
          const prefix = f.key.includes('/') ? f.key.slice(0, f.key.lastIndexOf('/') + 1) : '';
          navigateTo({ mode: 'bucket', bucket: f.bucket, prefix });
          selectFile(f.bucket, f.key);
        },
      });
    }
  }

  return list.slice(0, 35);
}

function renderPalette() {
  const items = state.paletteItems;
  if (items.length === 0) {
    el.paletteResults.innerHTML = `<div style="padding:20px;text-align:center;color:var(--brand-slate)">Nenhum resultado encontrado.</div>`;
    return;
  }

  el.paletteResults.innerHTML = items
    .map((it, idx) => {
      let icon = '⚡';
      if (it.kind === 'project') icon = `<span class="nav-dot" style="background:${escapeHtml(it.color || '#00DEFE')}"></span>`;
      else if (it.kind === 'bucket' || it.kind === 'folder') icon = `<span style="color:var(--brand-navy)">${folderIconSvg(16)}</span>`;
      else if (it.kind === 'file') icon = `<span style="color:var(--brand-navy)">${categoryIconSvg(it.category || 'other', 16)}</span>`;

      return `
        <button class="palette-item${idx === state.paletteActiveIdx ? ' active' : ''}" data-palette-idx="${idx}" type="button">
          <span class="palette-item-icon">${icon}</span>
          <span class="palette-item-body">
            <span class="palette-item-title">${escapeHtml(it.title)}</span>
            <span class="palette-item-sub">${escapeHtml(it.sub)}</span>
          </span>
          <span class="palette-item-kind">${escapeHtml(CATEGORY_LABELS[it.category] || it.kind)}</span>
        </button>
      `;
    })
    .join('');

  el.paletteResults.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
}

function openCommandPalette() {
  el.paletteInput.value = '';
  state.paletteActiveIdx = 0;
  state.paletteItems = buildPaletteCandidates('');
  renderPalette();
  openModal('modal-palette');
  setTimeout(() => el.paletteInput.focus(), 20);
}

function navigateTo({ mode, projectId = null, projectPath = '', bucket = null, prefix = '' }) {
  state.nav.mode = mode;
  state.nav.projectId = projectId;
  state.nav.projectPath = projectPath || '';
  state.nav.projectBucketFilter = 'all';
  state.nav.bucket = bucket;
  state.nav.prefix = prefix;
  state.lastCheckedIdx = null;
  if (mode === 'project' && projectId) {
    ensureProjectAncestorsExpanded(projectId, projectPath);
  }
  el.sidebar.classList.remove('open');
  syncUrlHash(true);
  renderAll();
}

function getActiveProjectSubtreeFiles() {
  if (!state.overview || state.nav.mode !== 'project') return [];
  const project = state.overview.projects.find((p) => p.id === state.nav.projectId);
  if (!project) return [];
  const allProjFiles = state.overview.objects.filter((o) => o.projectId === project.id);
  const tree = buildProjectTree(project, allProjFiles, state.overview.folderMarkers || []);
  const curNode = findProjectTreeNode(tree, state.nav.projectPath || '');
  return curNode.allFiles || allProjFiles;
}

// ---------------------------------------------------------------------------
// 8. Eventos Globais
// ---------------------------------------------------------------------------
function bindEvents() {
  window.addEventListener('hashchange', () => {
    applyStateFromHash();
    if (state.nav.mode === 'shares') {
      openSharesTab();
    } else {
      renderAll();
      if (state.pendingFileKey && state.nav.bucket && state.overview) {
        const key = state.pendingFileKey;
        state.pendingFileKey = null;
        selectFile(state.nav.bucket, key);
      }
    }
  });

  el.btnToggleSidebar.addEventListener('click', () => el.sidebar.classList.toggle('open'));
  el.btnOpenPalette.addEventListener('click', openCommandPalette);
  el.btnNewDropLink.addEventListener('click', () => openShareModal({ kind: 'drop' }));
  document.getElementById('btn-start-tour')?.addEventListener('click', () => {
    startGuidedTour({ onOpenQuickGuide: () => openModal('modal-help') });
  });
  document.getElementById('btn-restart-tour-from-help')?.addEventListener('click', () => {
    closeModal('modal-help');
    startGuidedTour({ onOpenQuickGuide: () => openModal('modal-help') });
  });

  el.globalSearch.addEventListener('input', (e) => {
    state.search = e.target.value;
    el.btnClearSearch.classList.toggle('hidden', state.search.length === 0);
    syncUrlHash(false);
    renderAll();
  });

  el.btnClearSearch.addEventListener('click', () => {
    state.search = '';
    el.globalSearch.value = '';
    el.btnClearSearch.classList.add('hidden');
    syncUrlHash(false);
    renderAll();
  });

  // Filtro ao vivo dentro do Inspetor de Backups
  el.previewInspector.addEventListener('input', (e) => {
    if (e.target.id === 'archive-filter-input' && state.selectedFile) {
      state.archiveInspector.filter = e.target.value;
      const pos = e.target.selectionStart;
      renderArchiveInspector(el.previewInspector, state.selectedFile, state.archiveInspector);
      const nextInput = document.getElementById('archive-filter-input');
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(pos, pos);
      }
    }
  });

  // Command Palette input & teclas
  el.paletteInput.addEventListener('input', () => {
    state.paletteActiveIdx = 0;
    state.paletteItems = buildPaletteCandidates(el.paletteInput.value);
    renderPalette();
  });

  el.paletteInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (state.paletteItems.length) {
        state.paletteActiveIdx = (state.paletteActiveIdx + 1) % state.paletteItems.length;
        renderPalette();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (state.paletteItems.length) {
        state.paletteActiveIdx = (state.paletteActiveIdx - 1 + state.paletteItems.length) % state.paletteItems.length;
        renderPalette();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = state.paletteItems[state.paletteActiveIdx];
      if (chosen) {
        closeModal('modal-palette');
        chosen.run();
      }
    }
  });

  el.paletteResults.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-palette-idx]');
    if (!btn) return;
    const chosen = state.paletteItems[Number(btn.dataset.paletteIdx)];
    if (chosen) {
      closeModal('modal-palette');
      chosen.run();
    }
  });

  // Atalhos globais de teclado (Cmd+K, Cmd+A, Setas no Preview, Esc)
  document.addEventListener('keydown', (e) => {
    const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName || '');

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (el.modalPalette.classList.contains('hidden')) openCommandPalette();
      else closeModal('modal-palette');
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && !inField) {
      if (state.currentVisibleFiles.length > 0) {
        e.preventDefault();
        selectAllVisible();
      }
      return;
    }

    if (e.key === 'Escape') {
      const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
      if (openModals.length > 0) {
        openModals.forEach((m) => m.classList.add('hidden'));
        return;
      }
      if (state.selectedKeys.size > 0) {
        clearMultiSelection();
        return;
      }
      if (state.selectedFile) {
        state.selectedFile = null;
        renderPreviewDrawer(null, el);
        renderAll();
        return;
      }
      el.sidebar.classList.remove('open');
      return;
    }

    if (!inField && state.selectedFile && document.querySelectorAll('.modal-backdrop:not(.hidden)').length === 0) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        stepPreviewFile(1);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        stepPreviewFile(-1);
      }
    }
  });

  // Colar (Cmd+V / Ctrl+V) print ou arquivo direto no Drive!
  window.addEventListener('paste', (e) => {
    const tag = document.activeElement?.tagName || '';
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length === 0) return;
    if (['INPUT', 'TEXTAREA'].includes(tag) && e.clipboardData?.getData('text/plain')) return;

    e.preventDefault();
    const target = getDefaultUploadTarget();
    const prefix = target.prefix || (state.nav.mode === 'overview' ? 'colados/' : '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

    const prepared = files.map((f, i) => {
      let name = f.name;
      if (!name || name === 'image.png' || name === 'blob') {
        const ext = (f.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
        name = `captura-${stamp}${files.length > 1 ? `-${i + 1}` : ''}.${ext}`;
      }
      const renamed = new File([f], name, { type: f.type });
      return { file: renamed, relPath: name };
    });

    toast(`Enviando ${prepared.length} item(ns) colado(s) para s3://${target.bucket}/${prefix}…`, 'info');
    enqueueBackgroundUploads(prepared, target.bucket, prefix, { autoShareSingle: prepared.length === 1 });
  });

  el.typeFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-pill[data-type]');
    if (!btn) return;
    state.typeFilter = btn.dataset.type;
    el.typeFilters.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('active', p === btn));
    syncUrlHash(false);
    renderAll();
  });

  el.reviewFilterSelect?.addEventListener('change', (e) => {
    state.reviewFilter = e.target.value;
    syncUrlHash(false);
    renderAll();
  });

  el.btnCopyBriefing?.addEventListener('click', () => {
    if (el.briefingMarkdownOutput.value) copyText(el.briefingMarkdownOutput.value, 'Briefing de ajustes');
  });

  el.btnBulkBriefing?.addEventListener('click', () => {
    const selected = getSelectedObjects();
    openBriefingModal(
      selected.map((o) => ({ bucket: o.bucket, key: o.key })),
      `${selected.length} arquivos selecionados`
    );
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

  el.btnPrevFile.addEventListener('click', () => stepPreviewFile(-1));
  el.btnNextFile.addEventListener('click', () => stepPreviewFile(1));
  el.btnClosePreview.addEventListener('click', () => {
    state.selectedFile = null;
    renderPreviewDrawer(null, el);
    renderAll();
  });

  // Bulk Bar buttons
  el.btnBulkSelectAll.addEventListener('click', selectAllVisible);
  el.btnBulkClear.addEventListener('click', clearMultiSelection);

  el.btnBulkZip.addEventListener('click', () => {
    const selected = getSelectedObjects();
    if (!selected.length) return;
    triggerStreamingZipDownload({
      filename: `selecao-${selected.length}-arquivos.zip`,
      items: selected.map((o) => ({ bucket: o.bucket, key: o.key, archivePath: o.name })),
    });
    toast(`Gerando download .zip com ${selected.length} arquivo(s)…`, 'info');
  });

  el.btnBulkShare.addEventListener('click', () => {
    const selected = getSelectedObjects();
    if (!selected.length) return;
    if (selected.length === 1) {
      openShareModal({ kind: 'file', bucket: selected[0].bucket, key: selected[0].key, title: selected[0].name });
    } else {
      openShareModal({
        kind: 'collection',
        items: selected.map((o) => ({ bucket: o.bucket, key: o.key })),
        title: `Pacote com ${selected.length} arquivos`,
      });
    }
  });

  el.btnBulkLinks.addEventListener('click', async () => {
    const selected = getSelectedObjects();
    if (!selected.length) return;
    try {
      const res = await bulkPresignObjects(
        selected.map((o) => ({ bucket: o.bucket, key: o.key })),
        86400
      );
      const joined = (res.links || []).map((l) => l.url).join('\n');
      await copyText(joined, `${res.links.length} link(s) temporário(s)`);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnBulkMove.addEventListener('click', () => {
    const selected = getSelectedObjects();
    if (!selected.length) return;
    const target = getDefaultUploadTarget();
    el.bulkMoveBucket.value = target.bucket;
    el.bulkMovePrefix.value = target.prefix;
    el.bulkMoveHint.textContent = `${formatNumber(selected.length)} arquivo(s) serão movidos mantendo seus nomes originais.`;
    openModal('modal-bulk-move');
  });

  el.btnBulkDelete.addEventListener('click', () => {
    const selected = getSelectedObjects();
    if (!selected.length) return;
    const totalBytes = selected.reduce((a, b) => a + (b.size || 0), 0);
    state.pendingDelete = {
      mode: 'bulk',
      items: selected.map((o) => ({ bucket: o.bucket, key: o.key })),
    };
    el.deleteMessage.textContent = `Tem certeza que deseja excluir definitivamente ${selected.length} arquivo(s) (${formatBytes(totalBytes)}) do Garage S3?`;
    el.deleteTargetBox.textContent = selected
      .slice(0, 8)
      .map((o) => `s3://${o.bucket}/${o.key}`)
      .concat(selected.length > 8 ? [`… e mais ${selected.length - 8} arquivo(s)`] : [])
      .join('\n');
    openModal('modal-delete');
  });

  // Upload tray controls
  el.btnTrayToggle.addEventListener('click', () => {
    state.trayMinimized = !state.trayMinimized;
    renderUploadTray();
  });

  el.btnTrayClose.addEventListener('click', () => {
    state.trayItems = state.trayItems.filter((i) => i.status === 'pending' || i.status === 'uploading');
    renderUploadTray();
  });

  // Modal close backdrop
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

  // Delegated workspace/sidebar clicks
  document.addEventListener('click', async (e) => {
    const checkAll = e.target.closest('[data-check-all-visible]');
    if (checkAll) {
      e.stopPropagation();
      selectAllVisible();
      return;
    }

    const checkBtn = e.target.closest('[data-toggle-check]');
    if (checkBtn) {
      e.stopPropagation();
      const id = checkBtn.dataset.toggleCheck;
      const idx = Number(checkBtn.dataset.visibleIdx);
      if (e.shiftKey && state.lastCheckedIdx !== null && !Number.isNaN(idx) && state.currentVisibleFiles.length) {
        const start = Math.min(state.lastCheckedIdx, idx);
        const end = Math.max(state.lastCheckedIdx, idx);
        const shouldSelect = !state.selectedKeys.has(id);
        for (let i = start; i <= end; i += 1) {
          const item = state.currentVisibleFiles[i];
          if (!item) continue;
          const fid = makeFileId(item.bucket, item.key);
          if (shouldSelect) state.selectedKeys.add(fid);
          else state.selectedKeys.delete(fid);
        }
      } else {
        if (state.selectedKeys.has(id)) state.selectedKeys.delete(id);
        else state.selectedKeys.add(id);
      }
      if (!Number.isNaN(idx)) state.lastCheckedIdx = idx;
      renderAll();
      return;
    }

    const shareFileBtn = e.target.closest('[data-share-file-bucket]');
    if (shareFileBtn) {
      e.stopPropagation();
      openShareModal({
        kind: 'file',
        bucket: shareFileBtn.dataset.shareFileBucket,
        key: shareFileBtn.dataset.shareFileKey,
        title: shareFileBtn.dataset.shareFileName,
      });
      return;
    }

    const shareFolderBtn = e.target.closest('[data-share-folder-bucket]');
    if (shareFolderBtn) {
      e.stopPropagation();
      openShareModal({
        kind: 'folder',
        bucket: shareFolderBtn.dataset.shareFolderBucket,
        prefix: shareFolderBtn.dataset.shareFolderPrefix || '',
        title: shareFolderBtn.dataset.shareFolderName || shareFolderBtn.dataset.shareFolderBucket,
      });
      return;
    }

    const revokeBtn = e.target.closest('[data-revoke-share]');
    if (revokeBtn) {
      e.stopPropagation();
      try {
        await revokeShare(revokeBtn.dataset.revokeShare);
        toast('Link compartilhado revogado imediatamente.', 'success');
        await openSharesTab();
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const seekDrawerBtn = e.target.closest('[data-drawer-seek]');
    if (seekDrawerBtn) {
      e.stopPropagation();
      const mediaEl = document.getElementById('drawer-media-el');
      if (mediaEl) {
        mediaEl.currentTime = Number(seekDrawerBtn.dataset.drawerSeek) || 0;
        mediaEl.play().catch(() => {});
      }
      return;
    }

    const drawerStatusBtn = e.target.closest('[data-drawer-status]');
    if (drawerStatusBtn && state.selectedFile) {
      e.stopPropagation();
      const f = state.selectedFile;
      const author = (document.getElementById('drawer-reviewer-name')?.value || localStorage.getItem(REVIEWER_NAME_KEY) || 'Time').trim();
      const keepSec = document.getElementById('drawer-media-el')?.currentTime ?? null;
      try {
        const res = await setFileReviewStatusApi(f.bucket, f.key, drawerStatusBtn.dataset.drawerStatus, author);
        state.drawerReview = res.review;
        syncFileReviewSummaryLocal(f.bucket, f.key, res.review);
        renderAll();
        refreshDrawerReviewUi(keepSec);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const drawerResolveBtn = e.target.closest('[data-drawer-resolve]');
    if (drawerResolveBtn && state.selectedFile) {
      e.stopPropagation();
      const f = state.selectedFile;
      const keepSec = document.getElementById('drawer-media-el')?.currentTime ?? null;
      try {
        const res = await toggleFileReviewCommentApi(
          f.bucket,
          f.key,
          drawerResolveBtn.dataset.drawerResolve,
          drawerResolveBtn.dataset.nextResolved === '1'
        );
        state.drawerReview = res.review;
        syncFileReviewSummaryLocal(f.bucket, f.key, res.review);
        renderAll();
        refreshDrawerReviewUi(keepSec);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const drawerDelBtn = e.target.closest('[data-drawer-del-comment]');
    if (drawerDelBtn && state.selectedFile) {
      e.stopPropagation();
      const f = state.selectedFile;
      const keepSec = document.getElementById('drawer-media-el')?.currentTime ?? null;
      try {
        const res = await deleteFileReviewCommentApi(f.bucket, f.key, drawerDelBtn.dataset.drawerDelComment);
        state.drawerReview = res.review;
        syncFileReviewSummaryLocal(f.bucket, f.key, res.review);
        renderAll();
        refreshDrawerReviewUi(keepSec);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    if (e.target.closest('[data-stop-prop="1"]')) return;

    if (e.target.closest('#btn-reset-filters')) {
      state.search = '';
      state.typeFilter = 'all';
      state.reviewFilter = 'all';
      el.globalSearch.value = '';
      if (el.reviewFilterSelect) el.reviewFilterSelect.value = 'all';
      el.btnClearSearch.classList.add('hidden');
      el.typeFilters.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('active', p.dataset.type === 'all'));
      syncUrlHash(false);
      renderAll();
      return;
    }

    if (e.target.closest('#btn-briefing-current-project')) {
      const proj = state.overview.projects.find((p) => p.id === state.nav.projectId);
      const targetFiles = getActiveProjectSubtreeFiles();
      await openBriefingModal(
        targetFiles.map((f) => ({ bucket: f.bucket, key: f.key })),
        state.nav.projectPath ? `${proj?.name} / ${state.nav.projectPath}` : proj?.name || 'Projeto'
      );
      return;
    }

    if (e.target.closest('#btn-briefing-current-folder')) {
      const bName = state.nav.bucket;
      const pref = state.nav.prefix || '';
      const scoped = state.overview.objects
        .filter((o) => o.bucket === bName && o.key.startsWith(pref))
        .map((o) => ({ bucket: o.bucket, key: o.key }));
      await openBriefingModal(scoped, `${bName}/${pref}`);
      return;
    }

    if (e.target.closest('#btn-hero-upload')) {
      openUploadModal();
      return;
    }
    if (e.target.closest('#btn-hero-drop-link')) {
      openShareModal({ kind: 'drop' });
      return;
    }
    if (e.target.closest('#btn-hero-new-bucket')) {
      el.inputBucketName.value = '';
      openModal('modal-bucket');
      setTimeout(() => el.inputBucketName.focus(), 50);
      return;
    }
    if (e.target.closest('#btn-zip-current-project')) {
      const targetFiles = getActiveProjectSubtreeFiles();
      if (targetFiles.length) {
        const proj = state.overview.projects.find((p) => p.id === state.nav.projectId);
        const label = state.nav.projectPath
          ? state.nav.projectPath.replace(/\/+$/, '').split('/').pop()
          : proj?.id || 'projeto';
        triggerStreamingZipDownload({
          filename: `${label}.zip`,
          items: targetFiles.map((f) => ({ bucket: f.bucket, key: f.key, archivePath: f.key })),
        });
      }
      return;
    }
    if (e.target.closest('#btn-share-current-project')) {
      const targetFiles = getActiveProjectSubtreeFiles();
      if (targetFiles.length) {
        const proj = state.overview.projects.find((p) => p.id === state.nav.projectId);
        const label = state.nav.projectPath
          ? `${proj?.name} — ${state.nav.projectPath.replace(/\/+$/, '').split('/').pop()}`
          : proj?.name || 'Projeto';
        openShareModal({
          kind: 'collection',
          items: targetFiles.map((f) => ({ bucket: f.bucket, key: f.key })),
          title: label,
        });
      }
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
        await copyText(res.url, 'Link S3 temporário (24h)');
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
      state.pendingDelete = { mode: 'single', bucket: delBtn.dataset.deleteBucket, key: delBtn.dataset.deleteKey };
      el.deleteMessage.textContent = 'Tem certeza que deseja remover definitivamente este objeto do Garage S3?';
      el.deleteTargetBox.textContent = `s3://${state.pendingDelete.bucket}/${state.pendingDelete.key}`;
      openModal('modal-delete');
      return;
    }

    const navBtn = e.target.closest('[data-nav]');
    if (navBtn) {
      if (navBtn.dataset.nav === 'shares') {
        await openSharesTab();
      } else {
        navigateTo({ mode: navBtn.dataset.nav });
      }
      return;
    }

    const projBucketBtn = e.target.closest('[data-project-bucket]');
    if (projBucketBtn) {
      state.nav.projectBucketFilter = projBucketBtn.dataset.projectBucket;
      syncUrlHash(false);
      renderAll();
      return;
    }

    const toggleTreeBtn = e.target.closest('[data-toggle-tree]');
    if (toggleTreeBtn) {
      e.stopPropagation();
      const key = toggleTreeBtn.dataset.toggleTree;
      if (state.expandedTreeNodes.has(key)) state.expandedTreeNodes.delete(key);
      else state.expandedTreeNodes.add(key);
      saveExpandedTree(state.expandedTreeNodes);
      renderSidebar(state, el);
      return;
    }

    if (e.target.closest('#btn-toggle-all-proj-trees')) {
      e.stopPropagation();
      if (!state.overview) return;
      const projKeys = state.overview.projects.map((p) => `proj::${p.id}`);
      const anyOpen = projKeys.some((k) => state.expandedTreeNodes.has(k));
      if (anyOpen) {
        state.expandedTreeNodes.clear();
      } else {
        projKeys.forEach((k) => state.expandedTreeNodes.add(k));
      }
      saveExpandedTree(state.expandedTreeNodes);
      renderSidebar(state, el);
      return;
    }

    const projViewModeBtn = e.target.closest('[data-proj-view-mode]');
    if (projViewModeBtn) {
      state.projectFlatMode = projViewModeBtn.dataset.projViewMode === 'flat';
      renderAll();
      return;
    }

    const projNodeTarget = e.target.closest('[data-open-proj-node]');
    if (projNodeTarget) {
      state.projectFlatMode = false;
      navigateTo({
        mode: 'project',
        projectId: projNodeTarget.dataset.openProjNode,
        projectPath: projNodeTarget.dataset.projRel || '',
      });
      return;
    }

    const projTarget = e.target.closest('[data-open-project]');
    if (projTarget) {
      state.projectFlatMode = false;
      navigateTo({ mode: 'project', projectId: projTarget.dataset.openProject, projectPath: '' });
      return;
    }

    const folderTarget = e.target.closest('[data-open-folder-bucket]');
    if (folderTarget) {
      navigateTo({
        mode: 'bucket',
        bucket: folderTarget.dataset.openFolderBucket,
        prefix: folderTarget.dataset.openFolderPrefix || '',
      });
      // arquivo compartilhado: abre a pasta dele e já mostra a prévia
      if (folderTarget.dataset.openFileKey) selectFile(folderTarget.dataset.openFolderBucket, folderTarget.dataset.openFileKey);
      return;
    }

    const bucketTarget = e.target.closest('[data-open-bucket]');
    if (bucketTarget) {
      navigateTo({ mode: 'bucket', bucket: bucketTarget.dataset.openBucket, prefix: '' });
      return;
    }

    const fileTarget = e.target.closest('[data-select-bucket]');
    if (fileTarget) {
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        const id = makeFileId(fileTarget.dataset.selectBucket, fileTarget.dataset.selectKey);
        const idx = Number(fileTarget.dataset.visibleIdx);
        if (e.shiftKey && state.lastCheckedIdx !== null && !Number.isNaN(idx)) {
          const start = Math.min(state.lastCheckedIdx, idx);
          const end = Math.max(state.lastCheckedIdx, idx);
          for (let i = start; i <= end; i += 1) {
            const it = state.currentVisibleFiles[i];
            if (it) state.selectedKeys.add(makeFileId(it.bucket, it.key));
          }
        } else if (state.selectedKeys.has(id)) {
          state.selectedKeys.delete(id);
        } else {
          state.selectedKeys.add(id);
        }
        if (!Number.isNaN(idx)) state.lastCheckedIdx = idx;
        renderAll();
        return;
      }
      selectFile(fileTarget.dataset.selectBucket, fileTarget.dataset.selectKey);
    }
  });

  // Upload modal inputs -> envia imediatamente para a bandeja em 2º plano!
  el.btnPickFiles.addEventListener('click', () => el.inputFiles.click());
  el.btnPickFolder.addEventListener('click', () => el.inputFolder.click());
  el.inputFiles.addEventListener('change', (e) => {
    const entries = Array.from(e.target.files || []).map((file) => ({ file, relPath: file.name }));
    enqueueBackgroundUploads(entries, el.uploadBucket.value, el.uploadPrefix.value);
    e.target.value = '';
  });
  el.inputFolder.addEventListener('change', (e) => {
    const entries = Array.from(e.target.files || []).map((file) => ({
      file,
      relPath: file.webkitRelativePath || file.name,
    }));
    enqueueBackgroundUploads(entries, el.uploadBucket.value, el.uploadPrefix.value);
    e.target.value = '';
  });

  el.uploadDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.uploadDropzone.classList.add('dragover');
  });
  el.uploadDropzone.addEventListener('dragleave', () => el.uploadDropzone.classList.remove('dragover'));
  el.uploadDropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    el.uploadDropzone.classList.remove('dragover');
    const entries = await extractDroppedFileEntries(e.dataTransfer);
    enqueueBackgroundUploads(entries, el.uploadBucket.value, el.uploadPrefix.value);
  });

  // Global fullscreen Drag & Drop (suporta pastas recursivas direto na tela!)
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    if (!el.modalUpload.classList.contains('hidden')) return;
    dragDepth += 1;
    const target = getDefaultUploadTarget();
    el.dropOverlayTarget.textContent = `Destino automático: s3://${target.bucket}/${target.prefix}`;
    el.dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', async (e) => {
    dragDepth = 0;
    el.dropOverlay.classList.add('hidden');
    if (!el.modalUpload.classList.contains('hidden')) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      const entries = await extractDroppedFileEntries(e.dataTransfer);
      if (entries.length > 0) {
        const target = getDefaultUploadTarget();
        enqueueBackgroundUploads(entries, target.bucket, target.prefix);
      }
    }
  });

  // Share form submit
  el.formShare.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.shareDraft) return;
    const d = state.shareDraft;
    const payload = {
      kind: d.kind,
      title: el.shareTitleInput.value.trim(),
      note: el.shareNoteInput.value.trim(),
      expiresIn: el.shareExpiresSelect.value,
      bucket: d.kind === 'drop' ? el.shareDropBucket.value : d.bucket,
      key: d.key || null,
      prefix: d.kind === 'drop' ? el.shareDropPrefix.value.trim() : d.prefix ?? null,
      items: d.items || null,
      allowUpload: d.kind === 'drop' ? true : el.shareAllowUpload.checked,
      allowReview: d.kind === 'drop' ? false : el.shareAllowReview ? el.shareAllowReview.checked : true,
    };

    try {
      const res = await createShare(payload);
      el.shareResultUrl.value = res.shareUrl;
      el.btnOpenCreatedShare.href = res.shareUrl;
      el.shareResultBox.classList.remove('hidden');
      el.btnSubmitShare.classList.add('hidden');
      await copyText(res.shareUrl, 'Link curto (/s/)');
      await loadOverview(false);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnCopyCreatedShare.addEventListener('click', () => {
    if (el.shareResultUrl.value) copyText(el.shareResultUrl.value, 'Link curto');
  });

  // Bulk Move form submit
  el.formBulkMove.addEventListener('submit', async (e) => {
    e.preventDefault();
    const selected = getSelectedObjects();
    if (!selected.length) return;
    const targetBucket = el.bulkMoveBucket.value;
    const targetPrefix = el.bulkMovePrefix.value.trim();
    try {
      const res = await bulkMoveObjects(
        selected.map((o) => ({ bucket: o.bucket, key: o.key })),
        targetBucket,
        targetPrefix
      );
      closeModal('modal-bulk-move');
      state.selectedKeys.clear();
      toast(`${res.moved} arquivo(s) movido(s) com sucesso.`, 'success');
      await loadOverview(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Folder / Bucket / Single Move / Delete forms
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
      navigateTo({ mode: 'bucket', bucket: target.bucket, prefix: `${fullPath}/` });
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
      navigateTo({ mode: 'bucket', bucket: name, prefix: '' });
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
    try {
      if (state.pendingDelete.mode === 'bulk') {
        const res = await bulkDeleteObjects(state.pendingDelete.items);
        closeModal('modal-delete');
        state.selectedKeys.clear();
        state.selectedFile = null;
        renderPreviewDrawer(null, el);
        toast(`${res.deleted} arquivo(s) excluído(s) do Garage S3.`, 'success');
      } else {
        const { bucket, key } = state.pendingDelete;
        await deleteObject(bucket, key, false);
        closeModal('modal-delete');
        toast(`Excluído: s3://${bucket}/${key}`, 'success');
        state.selectedKeys.delete(makeFileId(bucket, key));
        if (state.selectedFile && state.selectedFile.bucket === bucket && state.selectedFile.key === key) {
          state.selectedFile = null;
          renderPreviewDrawer(null, el);
        }
      }
      await loadOverview(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// 9. Conta, Usuários e Compartilhamento interno de pastas
// ---------------------------------------------------------------------------
const shareUserState = { bucket: null, prefix: '', name: '', kind: 'folder', people: [], selected: new Set() };
const SHARE_KIND_TEXT = {
  file: { title: 'Compartilhar arquivo com pessoas', label: 'Arquivo', noun: 'Arquivo', hint: 'As pessoas escolhidas veem só este arquivo em “Compartilhados comigo”.' },
  folder: { title: 'Compartilhar pasta com pessoas', label: 'Pasta', noun: 'Pasta', hint: 'As pessoas escolhidas veem esta pasta (com subpastas) em “Compartilhados comigo”, cada uma no próprio ambiente.' },
  bucket: { title: 'Compartilhar bucket inteiro', label: 'Bucket', noun: 'Bucket', hint: 'As pessoas escolhidas passam a ver o bucket inteiro, com todas as pastas e arquivos. Use com cuidado.' },
};

function grantKindOf(g) {
  return g.kind || (g.prefix ? 'folder' : 'bucket');
}

function renderPeoplePicker() {
  const q = (document.getElementById('share-user-search').value || '').trim().toLowerCase();
  const already = new Set(
    (state.overview?.workspace?.sharedByMe || [])
      .filter((g) => g.bucket === shareUserState.bucket && g.prefix === shareUserState.prefix)
      .map((g) => g.grantee)
  );
  const people = shareUserState.people.filter(
    (u) => !q || u.name.toLowerCase().includes(q) || u.username.includes(q)
  );
  const list = document.getElementById('share-user-list');
  if (shareUserState.people.length === 0) {
    list.innerHTML = `<div class="people-empty">Ainda não há outras pessoas ativas no Drive.${isAdminUser() ? ' Adicione usuários em “Gerenciar usuários”.' : ''}</div>`;
    return;
  }
  list.innerHTML = people.length
    ? people
        .map(
          (u) => `
        <label class="people-row">
          <input type="checkbox" value="${escapeHtml(u.username)}" ${shareUserState.selected.has(u.username) ? 'checked' : ''} />
          <span class="user-avatar" aria-hidden="true">${escapeHtml(getInitials(u.name))}</span>
          <span>
            <span class="people-name">${escapeHtml(u.name)}</span>
            <span class="people-handle">@${escapeHtml(u.username)}${already.has(u.username) ? ' • já tem acesso' : ''}</span>
          </span>
        </label>`
        )
        .join('')
    : `<div class="people-empty">Ninguém encontrado para “${escapeHtml(q)}”.</div>`;
}

async function renderCurrentGrantsInShareModal() {
  const box = document.getElementById('share-user-current');
  try {
    const { grants } = await fetchGrants();
    const here = grants.filter((g) => g.bucket === shareUserState.bucket && g.prefix === shareUserState.prefix && grantKindOf(g) === shareUserState.kind);
    box.innerHTML = here.length
      ? `<span class="field-label">Quem já tem acesso</span>${here.map(renderGrantRow).join('')}`
      : '';
  } catch {
    box.innerHTML = '';
  }
}

function renderGrantRow(g, { showFolder = false, showOwner = false } = {}) {
  const kind = grantKindOf(g);
  const folderName = `${kind === 'file' ? '📄 ' : kind === 'bucket' ? '🗄 Bucket ' : ''}${g.prefix.replace(/\/+$/, '').split('/').pop() || g.bucket}`;
  const title = showFolder ? folderName : g.granteeName;
  const subParts = [];
  if (showFolder) subParts.push(`com ${g.granteeName} (@${g.grantee})`);
  else subParts.push(`@${g.grantee}`);
  if (showOwner) subParts.push(`por ${g.ownerName}`);
  if (showFolder) subParts.push(`s3://${g.bucket}/${g.prefix}`);
  return `
    <div class="grant-row">
      <div class="grant-row-main">
        <div class="grant-row-title">${escapeHtml(title)}</div>
        <div class="grant-row-sub">${escapeHtml(subParts.join(' • '))}</div>
      </div>
      <span class="perm-pill${g.permission === 'write' ? ' write' : ''}">${g.permission === 'write' ? 'Pode editar' : 'Somente leitura'}</span>
      <button class="btn-link-danger" data-revoke-grant="${escapeHtml(g.id)}" type="button">Remover</button>
    </div>
  `;
}

// kind: 'file' (prefix = chave do arquivo), 'folder' ou 'bucket' (prefix vazio)
async function openShareUserModal(bucket, prefix, name, kind = '') {
  shareUserState.bucket = bucket;
  shareUserState.prefix = prefix || '';
  shareUserState.kind = kind || (prefix ? 'folder' : 'bucket');
  shareUserState.name = name;
  shareUserState.selected = new Set();
  const text = SHARE_KIND_TEXT[shareUserState.kind];
  document.getElementById('modal-share-user-title').textContent = text.title;
  document.getElementById('share-user-search').value = '';
  document.getElementById('share-user-target').innerHTML = `${text.noun} <strong>${escapeHtml(name)}</strong>. ${text.hint}`;
  document.querySelector('input[name="share-user-permission"][value="read"]').checked = true;
  document.getElementById('share-user-list').innerHTML = `<div class="people-empty">Carregando pessoas…</div>`;
  document.getElementById('share-user-current').innerHTML = '';
  openModal('modal-share-user');
  try {
    const { users } = await fetchUserDirectory();
    shareUserState.people = users;
  } catch (err) {
    shareUserState.people = [];
    toast(err.message, 'error');
  }
  renderPeoplePicker();
  renderCurrentGrantsInShareModal();
  document.getElementById('share-user-search').focus();
}

async function openMyGrantsModal() {
  const body = document.getElementById('my-grants-body');
  body.innerHTML = `<p class="modal-hint">Carregando…</p>`;
  openModal('modal-my-grants');
  try {
    const { grants } = await fetchGrants();
    const mine = grants.filter((g) => g.owner === state.me.username);
    const received = grants.filter((g) => g.grantee === state.me.username);
    const others = isAdminUser() ? grants.filter((g) => g.owner !== state.me.username && g.grantee !== state.me.username) : [];
    const block = (title, list, opts) =>
      list.length ? `<h3 class="grant-section-title">${title}</h3><div class="share-current">${list.map((g) => renderGrantRow(g, opts)).join('')}</div>` : '';
    body.innerHTML =
      block('Pastas que você compartilhou', mine, { showFolder: true }) +
      block('Compartilhadas com você (remover = sair da pasta)', received, { showFolder: true, showOwner: true }) +
      block('Outros compartilhamentos (visão do administrador)', others, { showFolder: true, showOwner: true }) ||
      `<div class="empty-state"><h3>Nenhuma pasta compartilhada</h3><p>Abra uma pasta do seu espaço e use “Compartilhar com pessoas”.</p></div>`;
  } catch (err) {
    body.innerHTML = `<p class="modal-hint">${escapeHtml(err.message)}</p>`;
  }
}

function generatePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

async function refreshPendingBadge() {
  if (!isAdminUser()) return;
  try {
    const res = await fetchAdminUsers();
    const pending = res.users.filter((u) => u.status === 'pending').length;
    const badge = document.getElementById('pending-users-badge');
    badge.textContent = String(pending);
    badge.classList.toggle('hidden', pending === 0);
    return res;
  } catch {
    return null;
  }
}

async function renderUsersPanel() {
  const table = document.getElementById('users-table');
  const res = await refreshPendingBadge();
  if (!res) {
    table.innerHTML = `<p class="modal-hint">Não foi possível carregar os usuários.</p>`;
    return;
  }
  const { users, signupMode } = res;
  const modeText = {
    approval: 'Cadastro público ligado: novas contas ficam pendentes até você aprovar aqui.',
    open: 'Cadastro público aberto: qualquer pessoa com o link cria conta já ativa.',
    closed: 'Cadastro público desligado: só você adiciona pessoas por aqui.',
  };
  document.getElementById('users-signup-hint').textContent = `${modeText[signupMode] || ''} (ajuste em DRIVE_SIGNUP_MODE)`;
  const statusLabel = { active: 'Ativo', pending: 'Aguardando aprovação', disabled: 'Desativado' };
  table.innerHTML = users
    .map((u) => {
      const isSelf = u.username === state.me.username;
      const actions = [];
      if (u.status === 'pending') {
        actions.push(`<button class="btn-primary-navy" data-user-action="approve" data-username="${escapeHtml(u.username)}" type="button">Aprovar</button>`);
        actions.push(`<button class="btn-secondary" data-user-action="delete" data-username="${escapeHtml(u.username)}" type="button">Recusar</button>`);
      } else if (!isSelf) {
        actions.push(
          u.status === 'active'
            ? `<button class="btn-secondary" data-user-action="disable" data-username="${escapeHtml(u.username)}" type="button">Desativar</button>`
            : `<button class="btn-secondary" data-user-action="approve" data-username="${escapeHtml(u.username)}" type="button">Reativar</button>`
        );
        actions.push(
          `<button class="btn-secondary" data-user-action="${u.role === 'admin' ? 'demote' : 'promote'}" data-username="${escapeHtml(u.username)}" type="button">${u.role === 'admin' ? 'Tirar admin' : 'Tornar admin'}</button>`
        );
        actions.push(`<button class="btn-secondary" data-user-action="reset" data-username="${escapeHtml(u.username)}" type="button">Nova senha</button>`);
        actions.push(`<button class="btn-link-danger" data-user-action="delete" data-username="${escapeHtml(u.username)}" type="button">Excluir</button>`);
      }
      return `
        <div class="user-row${u.status === 'pending' ? ' pending' : ''}">
          <div class="user-row-id">
            <span class="user-avatar" aria-hidden="true">${escapeHtml(getInitials(u.name))}</span>
            <div style="min-width:0">
              <div class="grant-row-title">${escapeHtml(u.name)}${isSelf ? ' (você)' : ''}</div>
              <div class="grant-row-sub">@${escapeHtml(u.username)}${u.email ? ` • ${escapeHtml(u.email)}` : ''} • ${u.role === 'admin' ? 'Administrador' : 'Usuário'}${u.lastLoginAt ? ` • último acesso ${new Date(u.lastLoginAt).toLocaleDateString('pt-BR')}` : ''}</div>
            </div>
          </div>
          <span class="status-tag ${escapeHtml(u.status)}">${statusLabel[u.status] || u.status}</span>
          <div class="user-row-actions">${actions.join('')}</div>
        </div>
      `;
    })
    .join('');
}

function bindAccountEvents() {
  const menuBtn = document.getElementById('btn-user-menu');
  const menu = document.getElementById('user-menu');
  const closeMenu = () => {
    menu.classList.add('hidden');
    menuBtn.setAttribute('aria-expanded', 'false');
  };
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !open);
    menuBtn.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('.user-menu-item:not(.hidden)')?.focus();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#sidebar-user')) closeMenu();
  });
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeMenu();
      menuBtn.focus();
    }
  });

  document.getElementById('btn-logout').addEventListener('click', async () => {
    await logout().catch(() => {});
    window.location.href = '/login';
  });
  document.getElementById('btn-open-password').addEventListener('click', () => {
    closeMenu();
    document.getElementById('form-password').reset();
    const hasPassword = state.me.hasPassword !== false;
    document.getElementById('pw-current-field').classList.toggle('hidden', !hasPassword);
    document.getElementById('pw-current').required = hasPassword;
    document.getElementById('modal-password-title').textContent = hasPassword ? 'Trocar senha' : 'Criar senha';
    openModal('modal-password');
    document.getElementById(hasPassword ? 'pw-current' : 'pw-new').focus();
  });
  document.getElementById('btn-open-my-shares').addEventListener('click', () => {
    closeMenu();
    openMyGrantsModal();
  });
  document.getElementById('btn-open-users').addEventListener('click', () => {
    closeMenu();
    openModal('modal-users');
    document.getElementById('users-table').innerHTML = `<p class="modal-hint">Carregando…</p>`;
    renderUsersPanel();
  });

  document.getElementById('form-password').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await changeOwnPassword(document.getElementById('pw-current').value, document.getElementById('pw-new').value);
      closeModal('modal-password');
      toast('Senha alterada com sucesso.', 'success');
      state.me.hasPassword = true;
      renderUserChip();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('btn-gen-password').addEventListener('click', () => {
    document.getElementById('new-user-password').value = generatePassword();
  });

  document.getElementById('new-user-username').addEventListener('input', (e) => {
    const cleaned = e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (cleaned !== e.target.value) e.target.value = cleaned;
  });

  document.getElementById('form-new-user').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = document.getElementById('new-user-username').value.trim();
    const password = document.getElementById('new-user-password').value;
    try {
      const created = await createUserAdmin({
        name: document.getElementById('new-user-name').value.trim(),
        username,
        email: document.getElementById('new-user-email').value.trim(),
        password,
        role: document.getElementById('new-user-admin').checked ? 'admin' : 'user',
        sendInvite: document.getElementById('new-user-invite').checked,
      });
      if (created.inviteSent) {
        toast(`Usuário @${username} criado e convite enviado para ${created.user.email}.`, 'success');
      } else {
        await copyText(`Usuário: ${username}\nSenha: ${password}\nAcesso: ${window.location.origin}/login`, 'Dados de acesso');
        toast(`Usuário @${username} criado. Os dados de acesso foram copiados${created.inviteError ? ` (convite não enviado: ${created.inviteError})` : ''}.`, created.inviteError ? 'error' : 'success');
      }
      document.getElementById('form-new-user').reset();
      document.getElementById('new-user-details').open = false;
      renderUsersPanel();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('users-table').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-user-action]');
    if (!btn) return;
    const { userAction, username } = btn.dataset;
    try {
      if (userAction === 'approve') await updateUserAdmin(username, { status: 'active' });
      if (userAction === 'disable') await updateUserAdmin(username, { status: 'disabled' });
      if (userAction === 'promote') await updateUserAdmin(username, { role: 'admin' });
      if (userAction === 'demote') await updateUserAdmin(username, { role: 'user' });
      if (userAction === 'reset') {
        const password = generatePassword();
        await updateUserAdmin(username, { password });
        await copyText(`Usuário: ${username}\nNova senha: ${password}\nAcesso: ${window.location.origin}/login`, 'Nova senha');
        toast(`Senha de @${username} redefinida e copiada.`, 'success');
      }
      if (userAction === 'delete') {
        if (btn.dataset.confirming !== '1') {
          btn.dataset.confirming = '1';
          btn.textContent = 'Confirmar?';
          setTimeout(() => {
            btn.dataset.confirming = '';
            btn.textContent = btn.closest('.user-row')?.classList.contains('pending') ? 'Recusar' : 'Excluir';
          }, 4000);
          return;
        }
        await deleteUserAdmin(username);
        toast(`Acesso de @${username} removido. Os arquivos dele continuam no bucket.`, 'success');
      }
      if (userAction === 'approve') toast(`@${username} pode entrar no Drive agora.`, 'success');
      await renderUsersPanel();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('share-user-search').addEventListener('input', renderPeoplePicker);
  document.getElementById('share-user-list').addEventListener('change', (e) => {
    if (e.target.type !== 'checkbox') return;
    if (e.target.checked) shareUserState.selected.add(e.target.value);
    else shareUserState.selected.delete(e.target.value);
  });

  document.getElementById('form-share-user').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (shareUserState.selected.size === 0) {
      toast('Escolha ao menos uma pessoa.', 'error');
      return;
    }
    const permission = document.querySelector('input[name="share-user-permission"]:checked')?.value || 'read';
    try {
      const isFile = shareUserState.kind === 'file';
      const res = await createGrant({
        bucket: shareUserState.bucket,
        prefix: isFile ? '' : shareUserState.prefix,
        key: isFile ? shareUserState.prefix : undefined,
        grantees: Array.from(shareUserState.selected),
        permission,
      });
      closeModal('modal-share-user');
      toast(`${SHARE_KIND_TEXT[shareUserState.kind].label} “${shareUserState.name}” compartilhado com ${res.grants.length} pessoa(s).`, 'success');
      await loadOverview(false);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.addEventListener('click', async (e) => {
    if (e.target.closest('[data-open-home]')) {
      e.preventDefault();
      goHome();
      return;
    }

    const shareUserBtn = e.target.closest('[data-share-user-bucket]');
    if (shareUserBtn) {
      e.preventDefault();
      e.stopPropagation();
      openShareUserModal(shareUserBtn.dataset.shareUserBucket, shareUserBtn.dataset.shareUserPrefix, shareUserBtn.dataset.shareUserName, shareUserBtn.dataset.shareUserKind || '');
      return;
    }

    const revokeBtn = e.target.closest('[data-revoke-grant]');
    if (revokeBtn) {
      e.preventDefault();
      try {
        await revokeGrant(revokeBtn.dataset.revokeGrant);
        toast('Acesso removido.', 'success');
        if (!document.getElementById('modal-share-user').classList.contains('hidden')) renderCurrentGrantsInShareModal();
        if (!document.getElementById('modal-my-grants').classList.contains('hidden')) openMyGrantsModal();
        await loadOverview(false);
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  }, true);
}

// ---------------------------------------------------------------------------
// Google Drive: conexão da conta e sincronizações (Google Drive -> Garage)
// ---------------------------------------------------------------------------
const GOOGLE_ROOTS = [
  { id: 'root', name: 'Meu Drive' },
  { id: 'shared', name: 'Compartilhados comigo' },
  { id: 'drives', name: 'Drives compartilhados' },
];
const GOOGLE_RETURN_MESSAGES = {
  connected: ['Google Drive conectado.', 'success'],
  youtube: ['YouTube conectado. Abra um vídeo e use “Publicar no YouTube”.', 'success'],
  'no-youtube-scope': ['Para publicar, marque a permissão de envio de vídeos ao YouTube na tela do Google.', 'error'],
  cancelled: ['Conexão com o Google cancelada.', 'info'],
  expired: ['A conexão com o Google expirou. Tente de novo.', 'error'],
  failed: ['Não foi possível conectar ao Google. Tente de novo.', 'error'],
  disabled: ['A integração com o Google não está configurada neste servidor.', 'error'],
  'no-scope': ['Para sincronizar, marque a permissão de acesso ao Google Drive na tela do Google.', 'error'],
  'no-refresh': ['O Google não liberou acesso contínuo. Remova o app em myaccount.google.com/permissions e conecte de novo.', 'error'],
};
const googleState = { status: null, trail: [GOOGLE_ROOTS[0]], picked: null, pickerItems: null, prefixTouched: false, pollTimer: null, wasRunning: false };

function isGoogleModalOpen() {
  return !document.getElementById('modal-google').classList.contains('hidden');
}

async function openGoogleModal() {
  openModal('modal-google');
  document.getElementById('google-connection').innerHTML = `<p class="modal-hint">Carregando…</p>`;
  document.getElementById('google-syncs').innerHTML = '';
  await refreshGoogleStatus();
}

async function refreshGoogleStatus() {
  clearTimeout(googleState.pollTimer);
  try {
    googleState.status = await fetchGoogleStatus();
  } catch (err) {
    document.getElementById('google-connection').innerHTML = `<p class="modal-hint">${escapeHtml(err.message)}</p>`;
    return;
  }
  renderGoogleConnection();
  renderGoogleSyncs();
  renderYouTubePanel();
  const conn = googleState.status.connection;
  state.integrations.googleDrive = Boolean(conn?.drive && conn.status === 'ok');
  state.integrations.youtube = Boolean(conn?.youtube && conn.status === 'ok');
  document.getElementById('btn-open-picker').classList.toggle('hidden', !googleState.status.pickerEnabled);

  const running = googleState.status.syncs.some((s) => s.progress) || (googleState.status.youtubeJobs || []).some((j) => j.status === 'queued' || j.status === 'uploading');
  if (googleState.wasRunning && !running) loadOverview(false);
  googleState.wasRunning = running;
  if (running && isGoogleModalOpen()) googleState.pollTimer = setTimeout(refreshGoogleStatus, 2500);
}

function renderGoogleConnection() {
  const s = googleState.status;
  const box = document.getElementById('google-connection');
  const newSync = document.getElementById('google-new-sync');
  const usable = s.enabled && s.connected && s.connection.status === 'ok' && s.connection.drive;
  newSync.classList.toggle('hidden', !usable);

  if (!s.enabled) {
    box.innerHTML = `<p class="modal-hint">A integração com o Google ainda não foi configurada neste servidor. Peça ao administrador para definir GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET.</p>`;
    return;
  }
  const connectBtn = (label) => `<a class="btn-primary-navy" href="/api/auth/google/start?mode=drive">${label}</a>`;
  if (!s.connected) {
    box.innerHTML = `
      <div class="google-card">
        <div class="google-card-main">
          <strong>Conecte sua conta do Google</strong>
          <span>Escolha pastas do seu Google Drive para copiar para o seu espaço aqui. O acesso é somente leitura: nada é alterado no Google Drive.</span>
        </div>
        ${connectBtn('Conectar Google Drive')}
      </div>`;
    return;
  }
  const c = s.connection;
  if (c.status === 'ok' && !c.drive) {
    box.innerHTML = `
      <div class="google-card">
        <div class="google-card-main">
          <strong>Conecte o Google Drive</strong>
          <span>${escapeHtml(c.email)} já está ligado ao YouTube. Autorize também o Google Drive (somente leitura) para sincronizar pastas.</span>
        </div>
        ${connectBtn('Conectar Google Drive')}
      </div>`;
    return;
  }
  if (c.status !== 'ok') {
    box.innerHTML = `
      <div class="google-card attention">
        <div class="google-card-main">
          <strong>Acesso ao Google Drive expirou</strong>
          <span>${escapeHtml(c.email)} • as sincronizações estão pausadas até você conectar de novo.</span>
        </div>
        ${connectBtn('Reconectar')}
      </div>`;
    return;
  }
  box.innerHTML = `
    <div class="google-card ok">
      <div class="google-card-main">
        <strong>Conectado como ${escapeHtml(c.email)}</strong>
        <span>Desde ${escapeHtml(formatDate(c.connectedAt))}${s.loginLinked ? ' • também entra com Google na tela de login' : ''}</span>
      </div>
      <button class="btn-secondary" data-google-action="disconnect" type="button">Desconectar</button>
    </div>`;
}

function describeGoogleSync(sync) {
  const p = sync.progress;
  if (p) {
    if (p.phase === 'queued') return 'Na fila para sincronizar…';
    if (p.phase === 'scan') return `Lendo o Google Drive… ${formatNumber(p.total)} arquivo(s) encontrados`;
    return `Copiando ${formatNumber(p.done)} de ${formatNumber(p.total)} • ${formatBytes(p.bytes)}${p.failed ? ` • ${p.failed} com erro` : ''}`;
  }
  const r = sync.lastRun;
  if (!r) return 'Ainda não sincronizada';
  if (r.status === 'error') return `Falhou ${formatRelativeDate(r.finishedAt)}: ${r.error}`;
  const parts = [`${formatNumber(r.copied)} copiado(s)`, `${formatNumber(r.skipped)} sem mudança`];
  if (r.failed) parts.push(`${formatNumber(r.failed)} com erro`);
  return `Última sincronização ${formatRelativeDate(r.finishedAt)}: ${parts.join(', ')}${r.copied ? ` (${formatBytes(r.bytes)})` : ''}`;
}

function renderGoogleSyncs() {
  const s = googleState.status;
  const box = document.getElementById('google-syncs');
  if (!s.enabled || !s.connected || s.syncs.length === 0) {
    box.innerHTML = s.enabled && s.connected ? `<p class="modal-hint">Nenhuma pasta sincronizada ainda. Use “Nova sincronização” abaixo.</p>` : '';
    return;
  }
  const autoHint = s.autoSyncMinutes > 0 ? `a cada ${s.autoSyncMinutes >= 60 ? `${Math.round(s.autoSyncMinutes / 60)} h` : `${s.autoSyncMinutes} min`}` : 'desativada no servidor';
  box.innerHTML = `<span class="field-label">Pastas sincronizadas</span>${s.syncs
    .map((sync) => {
      const failedList = !sync.progress && sync.lastRun?.errors?.length
        ? `<details class="gsync-errors"><summary>Ver arquivos com erro</summary><ul>${sync.lastRun.errors.map((e) => `<li><strong>${escapeHtml(e.file)}</strong>: ${escapeHtml(e.error)}</li>`).join('')}</ul></details>`
        : '';
      const pillClass = sync.progress ? ' running' : sync.lastRun?.status === 'error' ? ' error' : sync.lastRun?.status === 'partial' ? ' partial' : '';
      return `
        <div class="grant-row gsync-row">
          <div class="grant-row-main">
            <div class="grant-row-title">${sync.oneShot ? '<span class="perm-pill">Importação</span> ' : ''}${escapeHtml(sync.driveFolderName)} → ${escapeHtml(sync.prefix.replace(/\/+$/, '').split('/').pop() || sync.bucket)}</div>
            <div class="grant-row-sub">s3://${escapeHtml(sync.bucket)}/${escapeHtml(sync.prefix)}</div>
            <div class="gsync-status${pillClass}">${escapeHtml(describeGoogleSync(sync))}</div>
            ${failedList}
          </div>
          ${sync.oneShot ? '' : `<label class="checkbox-inline gsync-auto" title="Sincronizar automaticamente ${autoHint}">
            <input type="checkbox" data-gsync-auto="${escapeHtml(sync.id)}" ${sync.autoSync ? 'checked' : ''} /> Automática
          </label>`}
          <button class="btn-secondary" data-gsync-open="${escapeHtml(sync.id)}" type="button">Abrir</button>
          <button class="btn-secondary" data-gsync-run="${escapeHtml(sync.id)}" type="button" ${sync.progress ? 'disabled' : ''}>${sync.oneShot ? 'Importar de novo' : 'Sincronizar agora'}</button>
          <button class="btn-link-danger" data-gsync-delete="${escapeHtml(sync.id)}" type="button">Remover</button>
        </div>`;
    })
    .join('')}`;
  document.getElementById('gsync-auto-label').textContent = `Sincronizar automaticamente (${autoHint})`;
}

function fillGoogleSyncBuckets() {
  const select = document.getElementById('gsync-bucket');
  const home = getHome();
  const names = isAdminUser() ? (state.overview?.buckets || []).map((b) => b.name) : home ? [home.bucket] : [];
  select.innerHTML = names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
  if (home && names.includes(home.bucket)) select.value = home.bucket;
}

function suggestGoogleSyncPrefix() {
  if (googleState.prefixTouched || !googleState.picked) return;
  const home = getHome();
  const folder = googleState.picked.name.replace(/[\\/]/g, '-');
  const bucket = document.getElementById('gsync-bucket').value;
  const base = home && bucket === home.bucket ? home.prefix : '';
  document.getElementById('gsync-prefix').value = `${base}Google Drive/${folder}/`;
}

async function loadGoogleFolders() {
  const current = googleState.trail[googleState.trail.length - 1];
  const rootId = googleState.trail[0].id;
  document.getElementById('gdrive-crumbs').innerHTML = `
    <div class="gdrive-roots">${GOOGLE_ROOTS.map((r) => `<button type="button" class="gdrive-root${r.id === rootId ? ' active' : ''}" data-gdrive-root="${r.id}">${escapeHtml(r.name)}</button>`).join('')}</div>
    ${googleState.trail.length > 1 ? `<div class="gdrive-path">${googleState.trail.map((t, i) => `<button type="button" data-gdrive-crumb="${i}">${escapeHtml(t.name)}</button>`).join('<span aria-hidden="true">›</span>')}</div>` : ''}`;

  // "Compartilhados comigo" e "Drives compartilhados" são só listas: é preciso entrar em uma pasta
  googleState.pickerItems = null;
  document.getElementById('btn-create-gsync').textContent = 'Sincronizar esta pasta';
  document.getElementById('gsync-auto').closest('label').classList.remove('hidden');
  googleState.picked = ['shared', 'drives'].includes(current.id) ? null : current;
  document.getElementById('btn-create-gsync').disabled = !googleState.picked;
  document.getElementById('gdrive-picked').innerHTML = googleState.picked
    ? `Pasta escolhida: <strong>${escapeHtml(googleState.picked.name)}</strong> (com todas as subpastas). Clique em uma subpasta para escolher só ela.`
    : 'Entre em uma pasta para escolher o que sincronizar.';
  suggestGoogleSyncPrefix();

  const list = document.getElementById('gdrive-folders');
  list.innerHTML = `<div class="people-empty">Carregando pastas…</div>`;
  try {
    const { folders } = await fetchGoogleFolders(current.id);
    list.innerHTML = folders.length
      ? folders.map((f) => `<button type="button" class="gdrive-folder" data-gdrive-folder="${escapeHtml(f.id)}" data-gdrive-name="${escapeHtml(f.name)}">${folderIconSvg(16)}<span>${escapeHtml(f.name)}</span></button>`).join('')
      : `<div class="people-empty">Nenhuma subpasta aqui.</div>`;
  } catch (err) {
    list.innerHTML = `<div class="people-empty">${escapeHtml(err.message)}</div>`;
  }
}

function bindGoogleEvents() {
  document.getElementById('btn-open-google').addEventListener('click', () => {
    document.getElementById('user-menu').classList.add('hidden');
    openGoogleModal();
  });

  document.getElementById('google-new-sync').addEventListener('toggle', (e) => {
    if (!e.target.open) return;
    googleState.trail = [GOOGLE_ROOTS[0]];
    googleState.prefixTouched = false;
    fillGoogleSyncBuckets();
    loadGoogleFolders();
  });
  document.getElementById('gsync-prefix').addEventListener('input', () => {
    googleState.prefixTouched = true;
  });
  document.getElementById('gsync-bucket').addEventListener('change', suggestGoogleSyncPrefix);

  document.getElementById('form-google-sync').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!googleState.picked) return;
    const btn = document.getElementById('btn-create-gsync');
    btn.disabled = true;
    try {
      const bucket = document.getElementById('gsync-bucket').value;
      const prefix = document.getElementById('gsync-prefix').value.trim();
      if (googleState.pickerItems) {
        await createGoogleImport({ items: googleState.pickerItems.map(({ id, name }) => ({ id, name })), bucket, prefix });
        toast('Importação iniciada.', 'success');
      } else {
        await createGoogleSync({ driveFolderId: googleState.picked.id, bucket, prefix, autoSync: document.getElementById('gsync-auto').checked });
        toast('Sincronização criada. A primeira cópia já começou.', 'success');
      }
      document.getElementById('google-new-sync').open = false;
      await refreshGoogleStatus();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = !googleState.picked;
    }
  });

  document.getElementById('modal-google').addEventListener('click', async (e) => {
    const root = e.target.closest('[data-gdrive-root]');
    const crumb = e.target.closest('[data-gdrive-crumb]');
    const folder = e.target.closest('[data-gdrive-folder]');
    if (root || crumb || folder) {
      if (root) googleState.trail = [GOOGLE_ROOTS.find((r) => r.id === root.dataset.gdriveRoot)];
      if (crumb) googleState.trail = googleState.trail.slice(0, Number(crumb.dataset.gdriveCrumb) + 1);
      if (folder) googleState.trail.push({ id: folder.dataset.gdriveFolder, name: folder.dataset.gdriveName });
      googleState.prefixTouched = false;
      loadGoogleFolders();
      return;
    }

    const openBtn = e.target.closest('[data-gsync-open]');
    if (openBtn) {
      const sync = googleState.status.syncs.find((s) => s.id === openBtn.dataset.gsyncOpen);
      closeModal('modal-google');
      if (sync) navigateTo({ mode: 'bucket', bucket: sync.bucket, prefix: sync.prefix });
      return;
    }

    try {
      if (e.target.closest('[data-google-action="disconnect"]')) {
        await disconnectGoogle();
        toast('Google Drive desconectado. As sincronizações ficam pausadas.', 'success');
      } else if (e.target.closest('[data-gsync-run]')) {
        await runGoogleSync(e.target.closest('[data-gsync-run]').dataset.gsyncRun);
        toast('Sincronização iniciada.', 'success');
      } else if (e.target.closest('[data-gsync-delete]')) {
        await deleteGoogleSync(e.target.closest('[data-gsync-delete]').dataset.gsyncDelete);
        toast('Sincronização removida. Os arquivos já copiados continuam aqui.', 'success');
      } else {
        return;
      }
      await refreshGoogleStatus();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('google-syncs').addEventListener('change', async (e) => {
    const toggle = e.target.closest('[data-gsync-auto]');
    if (!toggle) return;
    try {
      await updateGoogleSync(toggle.dataset.gsyncAuto, { autoSync: toggle.checked });
    } catch (err) {
      toggle.checked = !toggle.checked;
      toast(err.message, 'error');
    }
  });
}

// Volta do Google (/?google=...): avisa o resultado e reabre a janela do Google Drive
function handleGoogleReturn() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('google');
  if (!code) return;
  params.delete('google');
  const qs = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
  const [message, type] = GOOGLE_RETURN_MESSAGES[code] || GOOGLE_RETURN_MESSAGES.failed;
  toast(message, type);
  openGoogleModal();
}

// ---------------------------------------------------------------------------
// Google Picker, YouTube, Resumo com IA (Gemini) e Notificações (Firebase)
// ---------------------------------------------------------------------------
function integrationOn(name) {
  return Boolean(state.integrations?.[name]);
}

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Não foi possível carregar o script do Google.'));
    document.head.appendChild(s);
  });
}

async function openGooglePicker() {
  try {
    const cfg = await fetchPickerConfig();
    await loadScriptOnce('https://apis.google.com/js/api.js');
    await new Promise((resolve) => window.gapi.load('picker', resolve));
    const { picker } = window.google;
    const myDrive = new picker.DocsView(picker.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(true).setParent('root');
    const sharedDrives = new picker.DocsView(picker.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(true).setEnableDrives(true);
    const recent = new picker.DocsView(picker.ViewId.RECENTLY_PICKED);
    new picker.PickerBuilder()
      .setAppId(cfg.appId)
      .setDeveloperKey(cfg.apiKey)
      .setOAuthToken(cfg.accessToken)
      .setLocale('pt-BR')
      .addView(myDrive)
      .addView(sharedDrives)
      .addView(recent)
      .enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .enableFeature(picker.Feature.SUPPORT_DRIVES)
      .setCallback((data) => {
        if (data.action !== picker.Action.PICKED) return;
        const docs = (data.docs || []).map((d) => ({ id: d.id, name: d.name, folder: d.mimeType === 'application/vnd.google-apps.folder' }));
        applyPickerSelection(docs);
      })
      .build()
      .setVisible(true);
  } catch (err) {
    toast(err.message, 'error');
  }
}

// Uma pasta só = vira sincronização contínua. Arquivos soltos ou várias pastas = importação única.
function applyPickerSelection(docs) {
  if (!docs.length) return;
  googleState.prefixTouched = false;
  if (docs.length === 1 && docs[0].folder) {
    googleState.pickerItems = null;
    googleState.trail = [GOOGLE_ROOTS[0], { id: docs[0].id, name: docs[0].name }];
    loadGoogleFolders();
    return;
  }
  googleState.pickerItems = docs;
  googleState.picked = { id: '', name: docs.length === 1 ? docs[0].name.replace(/\.[^.]+$/, '') : 'Importação' };
  document.getElementById('gdrive-picked').innerHTML = `Selecionados no Picker: <strong>${docs.map((d) => escapeHtml(d.name)).join(', ')}</strong>. Será uma importação única (sem sincronização automática).`;
  document.getElementById('btn-create-gsync').textContent = `Importar ${docs.length} ${docs.length === 1 ? 'item' : 'itens'} agora`;
  document.getElementById('btn-create-gsync').disabled = false;
  document.getElementById('gsync-auto').closest('label').classList.add('hidden');
  suggestGoogleSyncPrefix();
}

function renderYouTubePanel() {
  const s = googleState.status;
  const box = document.getElementById('youtube-connection');
  const jobsBox = document.getElementById('youtube-jobs');
  if (!s.enabled) {
    box.innerHTML = '';
    jobsBox.innerHTML = '';
    return;
  }
  const on = s.connection?.youtube;
  box.innerHTML = on
    ? `<div class="google-card ok"><div class="google-card-main"><strong>YouTube conectado</strong><span>Abra um vídeo e use “Publicar no YouTube”. O envio sai direto do servidor, sem baixar no seu computador.</span></div></div>`
    : `<div class="google-card"><div class="google-card-main"><strong>Publicar vídeos no YouTube</strong><span>Conecte o canal para enviar vídeos aprovados direto daqui (cota do YouTube: cerca de 6 envios por dia).</span></div><a class="btn-primary-navy" href="/api/auth/google/start?mode=youtube">Conectar YouTube</a></div>`;
  const jobs = s.youtubeJobs || [];
  jobsBox.innerHTML = jobs.length
    ? `<span class="field-label">Envios recentes ao YouTube</span>${jobs
        .map((j) => {
          const pct = j.size ? Math.round((j.bytes / j.size) * 100) : 0;
          const statusText = {
            queued: 'Na fila…',
            uploading: `Enviando ${pct}% • ${formatBytes(j.bytes)} de ${formatBytes(j.size)}`,
            done: `Publicado ${formatRelativeDate(j.finishedAt)} • ${{ private: 'privado', unlisted: 'não listado', public: 'público' }[j.privacy]}`,
            error: `Falhou: ${j.error}`,
          }[j.status];
          const cls = j.status === 'error' ? ' error' : j.status === 'done' ? '' : ' running';
          return `
            <div class="grant-row">
              <div class="grant-row-main">
                <div class="grant-row-title">${escapeHtml(j.title)}</div>
                <div class="grant-row-sub">s3://${escapeHtml(j.bucket)}/${escapeHtml(j.key)}</div>
                <div class="gsync-status${cls}">${escapeHtml(statusText)}</div>
              </div>
              ${j.url ? `<a class="btn-secondary" href="${escapeHtml(j.url)}" target="_blank" rel="noopener noreferrer">Abrir ↗</a>` : ''}
            </div>`;
        })
        .join('')}`
    : '';
}

function decorateDrawerIntegrations(file) {
  const actions = document.getElementById('preview-actions');
  const aiBox = document.getElementById('preview-ai');
  actions.querySelectorAll('[data-integration-btn]').forEach((n) => n.remove());
  aiBox.classList.add('hidden');
  aiBox.innerHTML = '';
  if (!file) return;

  const buttons = [];
  if (canShareWithPeople(file.bucket, file.key)) buttons.push(`<button class="btn-secondary" data-integration-btn data-share-user-bucket="${escapeHtml(file.bucket)}" data-share-user-prefix="${escapeHtml(file.key)}" data-share-user-name="${escapeHtml(file.name)}" data-share-user-kind="file" type="button">Compartilhar com pessoa</button>`);
  if (canEditFile(file)) buttons.push(`<button class="btn-primary-navy" data-integration-btn data-edit-file type="button">✎ Editar</button>`);
  if (isAdminUser()) buttons.push(`<button class="btn-secondary" data-integration-btn data-notify-file type="button">Notificar time</button>`);
  if (integrationOn('gemini')) buttons.push(`<button class="btn-secondary" data-integration-btn data-ai-summary type="button">✦ Resumo com IA</button>`);
  if (file.category === 'video' && integrationOn('googleLogin')) buttons.push(`<button class="btn-secondary" data-integration-btn data-youtube-publish type="button">Publicar no YouTube</button>`);
  if (buttons.length) actions.insertAdjacentHTML('afterbegin', buttons.join(''));
  enhancePreview(file);

  if (integrationOn('gemini')) {
    const id = makeFileId(file.bucket, file.key);
    fetchAiSummary(file.bucket, file.key)
      .then(({ summary }) => {
        if (summary && state.selectedFile && makeFileId(state.selectedFile.bucket, state.selectedFile.key) === id) renderAiSummary(summary);
      })
      .catch(() => {});
  }
}

function renderAiSummary(summary, loading = false) {
  const aiBox = document.getElementById('preview-ai');
  aiBox.classList.remove('hidden');
  if (loading) {
    aiBox.innerHTML = `<div class="ai-head">✦ Resumo com IA</div><p class="modal-hint">Lendo o arquivo com o Gemini…</p>`;
    return;
  }
  aiBox.innerHTML = `
    <div class="ai-head">✦ Resumo com IA <span class="ai-model">${escapeHtml(summary.model || '')}</span></div>
    <p class="ai-text">${escapeHtml(summary.summary)}</p>
    ${summary.tags?.length ? `<div class="ai-tags">${summary.tags.map((t) => `<span>${escapeHtml(t)}</span>`).join('')}</div>` : ''}
    ${summary.suggestedName ? `<div class="ai-suggest">Nome sugerido: <button class="link-inline" data-copy-text="${escapeHtml(summary.suggestedName)}" data-copy-label="Nome sugerido" type="button">${escapeHtml(summary.suggestedName)}</button></div>` : ''}
  `;
}

async function runAiSummary(file) {
  renderAiSummary(null, true);
  try {
    const { summary } = await generateAiSummary(file.bucket, file.key);
    if (state.selectedFile?.key === file.key) renderAiSummary(summary);
    return summary;
  } catch (err) {
    document.getElementById('preview-ai').innerHTML = `<div class="ai-head">✦ Resumo com IA</div><p class="modal-hint">${escapeHtml(err.message)}</p>`;
    return null;
  }
}

async function openYouTubeModal(file) {
  if (!integrationOn('youtube')) {
    toast('Conecte o YouTube no painel do Google primeiro.', 'info');
    openGoogleModal();
    return;
  }
  state.youtubeFile = file;
  document.getElementById('form-youtube').reset();
  document.getElementById('youtube-target').innerHTML = `Vídeo <strong>${escapeHtml(file.name)}</strong> (${formatBytes(file.size)}).`;
  document.getElementById('yt-title').value = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').slice(0, 100);
  document.getElementById('btn-yt-ai').classList.toggle('hidden', !integrationOn('gemini'));
  openModal('modal-youtube');
  document.getElementById('yt-title').focus();
}

// Notificações push: Firebase Cloud Messaging com service worker na raiz do site
const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/10.12.5';
async function enablePushNotifications() {
  if (!('serviceWorker' in navigator) || !('Notification' in window)) {
    toast('Este navegador não suporta notificações.', 'error');
    return;
  }
  try {
    const cfg = await fetchPushConfig();
    if (!cfg.enabled) throw new Error('Notificações não configuradas neste servidor.');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('Permissão de notificação negada no navegador.');
    const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
    const { initializeApp } = await import(`${FIREBASE_SDK}/firebase-app.js`);
    const { getMessaging, getToken, onMessage } = await import(`${FIREBASE_SDK}/firebase-messaging.js`);
    const messaging = getMessaging(initializeApp(cfg.firebase));
    const token = await getToken(messaging, { vapidKey: cfg.vapidKey, serviceWorkerRegistration: registration });
    await subscribePush(token);
    onMessage(messaging, (payload) => toast(`${payload.notification?.title || 'Aviso'} — ${payload.notification?.body || ''}`, 'info'));
    await sendTestPush();
    document.getElementById('btn-enable-push').textContent = 'Notificações ativadas ✓';
    try {
      localStorage.setItem('gd-push-enabled', '1');
    } catch {
      // armazenamento indisponível
    }
    toast('Notificações ativadas neste navegador.', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function bindIntegrationEvents() {
  const pushBtn = document.getElementById('btn-enable-push');
  pushBtn.classList.toggle('hidden', !integrationOn('push'));
  if (integrationOn('push') && 'Notification' in window && Notification.permission === 'granted') {
    pushBtn.textContent = 'Notificações ativadas ✓';
    // renova o token silenciosamente (o Firebase pode trocá-lo)
    let wasOn = false;
    try {
      wasOn = localStorage.getItem('gd-push-enabled') === '1';
    } catch {
      // armazenamento indisponível
    }
    if (wasOn) enablePushNotifications().catch(() => {});
  }
  pushBtn.addEventListener('click', () => {
    document.getElementById('user-menu').classList.add('hidden');
    enablePushNotifications();
  });

  document.getElementById('btn-open-picker').addEventListener('click', openGooglePicker);

  document.getElementById('preview-actions').addEventListener('click', (e) => {
    const file = state.selectedFile;
    if (!file) return;
    if (e.target.closest('[data-ai-summary]')) runAiSummary(file);
    if (e.target.closest('[data-youtube-publish]')) openYouTubeModal(file);
  });

  document.getElementById('btn-yt-ai').addEventListener('click', async (e) => {
    const file = state.youtubeFile;
    if (!file) return;
    e.target.disabled = true;
    e.target.textContent = 'Gerando…';
    const summary = await runAiSummary(file);
    if (summary) {
      if (summary.youtubeTitle) document.getElementById('yt-title').value = summary.youtubeTitle;
      document.getElementById('yt-description').value = summary.youtubeDescription || summary.summary;
    }
    e.target.disabled = false;
    e.target.textContent = 'Sugerir com IA';
  });

  document.getElementById('form-youtube').addEventListener('submit', async (e) => {
    e.preventDefault();
    const file = state.youtubeFile;
    try {
      await publishToYouTube({
        bucket: file.bucket,
        key: file.key,
        title: document.getElementById('yt-title').value.trim(),
        description: document.getElementById('yt-description').value.trim(),
        privacy: document.getElementById('yt-privacy').value,
      });
      closeModal('modal-youtube');
      toast('Envio ao YouTube iniciado. Acompanhe em Google Drive e YouTube, no menu da conta.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// Painel do time, avisos diretos, SMTP, prévias ricas (md, docx, planilhas) e editor
// ---------------------------------------------------------------------------
const LIBS = {
  marked: 'https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.2/marked.min.js',
  purify: 'https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.6/purify.min.js',
  mammoth: 'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js',
  xlsx: 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
};
const EDITABLE_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'yml', 'yaml', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'py', 'sql', 'sh', 'env', 'log', 'ini', 'toml']);
const SHEET_EXT = new Set(['xlsx', 'xls', 'ods', 'csv', 'tsv']);
const RICH_PREVIEW_MAX = 15 * 1024 * 1024;
const REVIEW_LABELS = { pending: 'Em revisão', changes: 'Ajustes', approved: 'Aprovados', none: 'Sem revisão' };
const teamState = { report: null, notifyFile: null };
const editorState = { file: null, etag: '', dirty: false };
const richPreviewCache = new Map();

async function sanitizeHtml(html) {
  await loadScriptOnce(LIBS.purify);
  return window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

async function renderMarkdown(text) {
  await loadScriptOnce(LIBS.marked);
  return sanitizeHtml(window.marked.parse(text, { gfm: true, breaks: false }));
}

function fileDir(key) {
  return key.includes('/') ? key.slice(0, key.lastIndexOf('/') + 1) : '';
}

function canEditFile(file) {
  const fileGrant = (state.overview?.workspace?.sharedWithMe || []).some((g) => grantKindOf(g) === 'file' && g.bucket === file.bucket && g.prefix === file.key && g.permission === 'write');
  return EDITABLE_EXT.has(getExtension(file.key)) && file.size <= 5 * 1024 * 1024 && (fileGrant || canWriteLocation(file.bucket, fileDir(file.key)));
}

// Prévia rica no painel lateral: Markdown renderizado, Word (.docx) e planilhas (xlsx/xls/ods/csv)
async function enhancePreview(file) {
  const ext = getExtension(file.key);
  const kind = ext === 'md' || ext === 'markdown' ? 'md' : ext === 'docx' ? 'docx' : SHEET_EXT.has(ext) ? 'sheet' : '';
  if (!kind || file.size > RICH_PREVIEW_MAX) return;
  const id = `${makeFileId(file.bucket, file.key)}|${file.etag || file.lastModified}`;
  const stage = document.getElementById('preview-stage');
  const stillHere = () => state.selectedFile && makeFileId(state.selectedFile.bucket, state.selectedFile.key) === makeFileId(file.bucket, file.key);
  try {
    let html = richPreviewCache.get(id);
    if (!html) {
      if (kind === 'md') {
        const { text } = await fetchFullText(file.bucket, file.key);
        html = `<div class="md-render">${await renderMarkdown(text)}</div>`;
      } else if (kind === 'docx') {
        await loadScriptOnce(LIBS.mammoth);
        const out = await window.mammoth.convertToHtml({ arrayBuffer: await fetchObjectArrayBuffer(file.bucket, file.key) });
        html = `<div class="md-render docx-render">${await sanitizeHtml(out.value)}</div>`;
      } else {
        await loadScriptOnce(LIBS.xlsx);
        const wb = window.XLSX.read(new Uint8Array(await fetchObjectArrayBuffer(file.bucket, file.key)), { type: 'array', sheetRows: 500 });
        const sheets = await Promise.all(
          wb.SheetNames.slice(0, 8).map(async (name, i) => `<div class="sheet-pane${i ? ' hidden' : ''}" data-sheet-pane="${i}">${await sanitizeHtml(window.XLSX.utils.sheet_to_html(wb.Sheets[name], { header: '', footer: '' }))}</div>`)
        );
        const tabs = wb.SheetNames.length > 1 ? `<div class="sheet-tabs">${wb.SheetNames.slice(0, 8).map((n, i) => `<button type="button" class="${i ? '' : 'active'}" data-sheet-tab="${i}">${escapeHtml(n)}</button>`).join('')}</div>` : '';
        html = `<div class="sheet-render">${tabs}${sheets.join('')}<p class="modal-hint">Prévia das primeiras 500 linhas.</p></div>`;
      }
      richPreviewCache.set(id, html);
    }
    if (stillHere()) stage.innerHTML = html;
  } catch (err) {
    if (stillHere() && kind !== 'md') stage.insertAdjacentHTML('beforeend', `<p class="modal-hint">Não foi possível gerar a prévia: ${escapeHtml(err.message)}</p>`);
  }
}

async function openEditor(file) {
  editorState.file = file;
  editorState.dirty = false;
  const isMd = ['md', 'markdown'].includes(getExtension(file.key));
  document.getElementById('modal-editor-title').textContent = file.name;
  document.getElementById('editor-kicker').textContent = isMd ? 'EDITAR MARKDOWN' : 'EDITAR ARQUIVO';
  document.querySelector('.editor-body').classList.toggle('with-preview', isMd);
  const area = document.getElementById('editor-text');
  area.value = 'Carregando…';
  area.disabled = true;
  setEditorStatus('');
  openModal('modal-editor');
  try {
    const { text, etag } = await fetchFullText(file.bucket, file.key);
    editorState.etag = etag;
    area.value = text;
    area.disabled = false;
    area.focus();
    if (isMd) document.getElementById('editor-preview').innerHTML = await renderMarkdown(text);
  } catch (err) {
    area.value = '';
    toast(err.message, 'error');
  }
}

function setEditorStatus(text, kind = '') {
  const node = document.getElementById('editor-status');
  node.textContent = text;
  node.className = `editor-status ${kind}`;
}

async function saveEditor() {
  const file = editorState.file;
  if (!file) return;
  try {
    setEditorStatus('Salvando…');
    const out = await saveTextFile(file.bucket, file.key, document.getElementById('editor-text').value, editorState.etag);
    editorState.etag = out.etag;
    editorState.dirty = false;
    setEditorStatus(`Salvo ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`, 'ok');
    await loadOverview(false);
    if (state.selectedFile?.key === file.key) selectFile(file.bucket, file.key);
  } catch (err) {
    setEditorStatus('Não salvo', 'error');
    toast(err.message, 'error');
  }
}

function renderTeamPanel() {
  const r = teamState.report;
  const maxBytes = Math.max(1, ...r.members.map((m) => m.usage.bytes));
  document.getElementById('team-summary').innerHTML = `
    <div class="team-kpi"><span>Pessoas</span><strong>${formatNumber(r.members.filter((m) => m.status === 'active').length)}</strong><small>${r.members.filter((m) => m.status === 'pending').length} aguardando aprovação</small></div>
    <div class="team-kpi"><span>Espaço dos membros</span><strong>${formatBytes(r.totals.bytes)}</strong><small>${formatNumber(r.totals.files)} arquivos</small></div>
    <div class="team-kpi"><span>E-mail</span><strong>${r.emailReady ? 'Ativo' : 'Desligado'}</strong><small>${r.emailReady ? 'avisos e convites por SMTP' : 'configure o SMTP no menu'}</small></div>
    <div class="team-kpi"><span>Push</span><strong>${r.pushReady ? 'Ativo' : 'Desligado'}</strong><small>${r.members.filter((m) => m.pushDevices).length} pessoa(s) com navegador ativo</small></div>`;
  document.getElementById('team-list').innerHTML = r.members
    .map((m) => {
      const pct = Math.round((m.usage.bytes / maxBytes) * 100);
      const chips = ['pending', 'changes', 'approved']
        .map((k) => `<span class="team-chip ${k}${m.review[k] ? '' : ' zero'}">${REVIEW_LABELS[k]} <strong>${m.review[k] || 0}</strong></span>`)
        .join('');
      const statusPill = m.status === 'active' ? '' : `<span class="perm-pill${m.status === 'pending' ? ' write' : ''}">${m.status === 'pending' ? 'Aguardando aprovação' : 'Desativado'}</span>`;
      const recent = m.recent.length
        ? m.recent
            .map((f) => `<button type="button" class="team-file" data-team-file-bucket="${escapeHtml(f.bucket)}" data-team-file-key="${escapeHtml(f.key)}"><span class="team-file-name">${escapeHtml(f.name)}</span><span class="team-file-meta">${formatBytes(f.size)} • ${formatRelativeDate(f.lastModified)}${f.reviewStatus !== 'none' ? ` • ${REVIEW_LABELS[f.reviewStatus]}` : ''}</span></button>`)
            .join('')
        : '<div class="people-empty">Nenhum arquivo ainda.</div>';
      const signals = [
        m.email ? `✉ ${escapeHtml(m.email)}${m.emailNotifications ? '' : ' (silenciado)'}` : 'sem e-mail',
        m.googleConnected ? 'Google conectado' : '',
        m.pushDevices ? `${m.pushDevices} navegador(es) com push` : '',
        `último acesso ${m.lastLoginAt ? formatRelativeDate(m.lastLoginAt) : 'nunca'}`,
      ].filter(Boolean);
      return `
        <article class="team-card">
          <header class="team-card-head">
            <span class="user-avatar team-avatar" aria-hidden="true">${escapeHtml(getInitials(m.name))}</span>
            <div class="team-card-id">
              <strong>${escapeHtml(m.name)} ${m.role === 'admin' ? '<span class="perm-pill">Admin</span>' : ''} ${statusPill}</strong>
              <small>@${escapeHtml(m.username)} • ${signals.join(' • ')}</small>
            </div>
            <div class="team-card-actions">
              <button class="btn-secondary" data-team-open="${escapeHtml(m.username)}" type="button">Ver arquivos</button>
              <button class="btn-primary-navy" data-team-notify="${escapeHtml(m.username)}" type="button" ${m.status === 'active' ? '' : 'disabled'}>Notificar</button>
            </div>
          </header>
          <div class="team-usage">
            <div class="team-usage-bar"><span style="width:${pct}%"></span></div>
            <span class="team-usage-text"><strong>${formatBytes(m.usage.bytes)}</strong> • ${formatNumber(m.usage.files)} arquivo(s)${m.openComments ? ` • ${m.openComments} comentário(s) abertos` : ''}</span>
          </div>
          <div class="team-chips">${chips}<span class="team-chip">Compartilhou <strong>${m.grantsGiven}</strong></span><span class="team-chip">Recebeu <strong>${m.grantsReceived}</strong></span></div>
          <details class="team-recent"><summary>Últimos arquivos</summary><div>${recent}</div></details>
        </article>`;
    })
    .join('');
}

async function openTeamPanel() {
  openModal('modal-team');
  document.getElementById('team-list').innerHTML = `<p class="modal-hint">Calculando o espaço de cada pessoa…</p>`;
  try {
    teamState.report = await fetchTeamReport();
    renderTeamPanel();
  } catch (err) {
    document.getElementById('team-list').innerHTML = `<p class="modal-hint">${escapeHtml(err.message)}</p>`;
  }
}

async function openNotifyModal({ usernames = [], file = null } = {}) {
  if (!teamState.report) {
    try {
      teamState.report = await fetchTeamReport();
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
  }
  teamState.notifyFile = file;
  document.getElementById('form-notify').reset();
  const active = teamState.report.members.filter((m) => m.status === 'active' && m.username !== state.me.username);
  document.getElementById('notify-people').innerHTML = active.length
    ? active
        .map((m) => `<label class="people-row"><input type="checkbox" value="${escapeHtml(m.username)}" ${usernames.includes(m.username) ? 'checked' : ''} /> <span><span class="people-name">${escapeHtml(m.name)}</span><span class="people-handle">@${escapeHtml(m.username)}${m.email ? '' : ' • sem e-mail'}</span></span></label>`)
        .join('')
    : `<div class="people-empty">Nenhuma outra pessoa ativa no time.</div>`;
  const fileBox = document.getElementById('notify-file');
  fileBox.classList.toggle('hidden', !file);
  fileBox.innerHTML = file ? `Anexando o arquivo <strong>${escapeHtml(file.name)}</strong>: o e-mail leva link e prévia.` : '';
  if (file) document.getElementById('notify-title').value = `Dá uma olhada: ${file.name}`;
  document.getElementById('notify-email').disabled = !teamState.report.emailReady;
  document.getElementById('notify-email').checked = teamState.report.emailReady;
  document.getElementById('notify-push').disabled = !teamState.report.pushReady;
  document.getElementById('notify-push').checked = teamState.report.pushReady;
  openModal('modal-notify');
  document.getElementById('notify-title').focus();
}

async function openSmtpModal() {
  openModal('modal-smtp');
  try {
    const { smtp } = await fetchSmtpSettings();
    document.getElementById('smtp-host').value = smtp.host;
    document.getElementById('smtp-port').value = smtp.port || 465;
    document.getElementById('smtp-user').value = smtp.user;
    document.getElementById('smtp-pass').value = '';
    document.getElementById('smtp-pass').placeholder = smtp.hasPassword ? '•••••••• (mantida)' : '';
    document.getElementById('smtp-from').value = smtp.fromEmail;
    document.getElementById('smtp-from-name').value = smtp.fromName || '';
    document.getElementById('smtp-test-to').value = state.me.email || '';
    document.getElementById('smtp-source').textContent = smtp.configured
      ? `Configuração atual vem ${smtp.source === 'env' ? 'do arquivo .env do servidor. Ao salvar aqui, ela passa a valer no lugar do .env.' : 'deste painel.'}`
      : 'Nenhum servidor de e-mail configurado ainda.';
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderEmailToggle() {
  const on = state.me.emailNotifications !== false;
  document.getElementById('btn-toggle-email-notif').textContent = `Notificações por e-mail: ${on ? 'ligadas' : 'desligadas'}`;
}

function bindTeamEvents() {
  const closeMenu = () => document.getElementById('user-menu').classList.add('hidden');
  renderEmailToggle();
  document.getElementById('btn-open-team').addEventListener('click', () => {
    closeMenu();
    openTeamPanel();
  });
  document.getElementById('btn-open-smtp').addEventListener('click', () => {
    closeMenu();
    openSmtpModal();
  });
  document.getElementById('btn-toggle-email-notif').addEventListener('click', async () => {
    try {
      const { user } = await updatePreferences({ emailNotifications: state.me.emailNotifications === false });
      state.me.emailNotifications = user.emailNotifications;
      renderEmailToggle();
      toast(user.emailNotifications ? 'Você volta a receber avisos por e-mail.' : 'Avisos automáticos por e-mail desligados.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('btn-team-add').addEventListener('click', () => {
    closeModal('modal-team');
    openModal('modal-users');
    renderUsersPanel();
    document.getElementById('new-user-details').open = true;
    document.getElementById('new-user-name').focus();
  });
  document.getElementById('btn-team-notify-all').addEventListener('click', () => openNotifyModal());

  document.getElementById('team-list').addEventListener('click', (e) => {
    const open = e.target.closest('[data-team-open]');
    const notify = e.target.closest('[data-team-notify]');
    const fileBtn = e.target.closest('[data-team-file-key]');
    if (open) {
      closeModal('modal-team');
      navigateTo({ mode: 'bucket', bucket: teamState.report.members.find((m) => m.username === open.dataset.teamOpen).home.bucket, prefix: `${open.dataset.teamOpen}/` });
    } else if (notify) {
      openNotifyModal({ usernames: [notify.dataset.teamNotify] });
    } else if (fileBtn) {
      const { teamFileBucket: bucket, teamFileKey: key } = fileBtn.dataset;
      closeModal('modal-team');
      navigateTo({ mode: 'bucket', bucket, prefix: fileDir(key) });
      setTimeout(() => selectFile(bucket, key), 150);
    }
  });

  document.getElementById('notify-all').addEventListener('change', (e) => {
    document.querySelectorAll('#notify-people input').forEach((i) => {
      i.checked = e.target.checked;
      i.disabled = e.target.checked;
    });
  });

  document.getElementById('form-notify').addEventListener('submit', async (e) => {
    e.preventDefault();
    const all = document.getElementById('notify-all').checked;
    const usernames = all ? 'all' : [...document.querySelectorAll('#notify-people input:checked')].map((i) => i.value);
    const btn = document.getElementById('btn-send-notify');
    btn.disabled = true;
    try {
      const out = await sendTeamNotification({
        usernames,
        title: document.getElementById('notify-title').value.trim(),
        message: document.getElementById('notify-message').value.trim(),
        file: teamState.notifyFile ? { bucket: teamState.notifyFile.bucket, key: teamState.notifyFile.key } : null,
        channels: { email: document.getElementById('notify-email').checked, push: document.getElementById('notify-push').checked },
      });
      const parts = [];
      if (out.emailed) parts.push(`${out.emailed} e-mail(s)`);
      if (out.pushed) parts.push(`${out.pushed} push`);
      toast(parts.length ? `Aviso enviado: ${parts.join(' e ')}.` : 'Nada foi enviado: ninguém tem e-mail ou push ativo.', parts.length ? 'success' : 'error');
      if (out.failures?.length) toast(`Sem e-mail: ${out.failures.map((f) => `@${f.username} (${f.error})`).join(', ')}`, 'error');
      closeModal('modal-notify');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('form-smtp').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await saveSmtpSettings({
        host: document.getElementById('smtp-host').value.trim(),
        port: Number(document.getElementById('smtp-port').value),
        user: document.getElementById('smtp-user').value.trim(),
        pass: document.getElementById('smtp-pass').value,
        fromEmail: document.getElementById('smtp-from').value.trim(),
        fromName: document.getElementById('smtp-from-name').value.trim(),
      });
      state.integrations.email = true;
      toast('Configuração de e-mail salva.', 'success');
      closeModal('modal-smtp');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('btn-smtp-test').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Enviando…';
    try {
      const out = await sendSmtpTest(document.getElementById('smtp-test-to').value.trim());
      toast(`E-mail de teste enviado para ${out.to}.`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      e.target.disabled = false;
      e.target.textContent = 'Enviar teste';
    }
  });

  // Painel lateral: editar, notificar e abas de planilha
  document.getElementById('preview-actions').addEventListener('click', (e) => {
    const file = state.selectedFile;
    if (!file) return;
    if (e.target.closest('[data-edit-file]')) openEditor(file);
    if (e.target.closest('[data-notify-file]')) openNotifyModal({ file });
  });
  document.getElementById('preview-stage').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-sheet-tab]');
    if (!tab) return;
    const stage = document.getElementById('preview-stage');
    stage.querySelectorAll('[data-sheet-tab]').forEach((b) => b.classList.toggle('active', b === tab));
    stage.querySelectorAll('[data-sheet-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.sheetPane !== tab.dataset.sheetTab));
  });

  const area = document.getElementById('editor-text');
  let previewTimer = null;
  area.addEventListener('input', () => {
    editorState.dirty = true;
    setEditorStatus('Alterações não salvas', 'dirty');
    if (!document.querySelector('.editor-body').classList.contains('with-preview')) return;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      document.getElementById('editor-preview').innerHTML = await renderMarkdown(area.value);
    }, 250);
  });
  area.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveEditor();
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      area.setRangeText('  ', area.selectionStart, area.selectionEnd, 'end');
      area.dispatchEvent(new Event('input'));
    }
  });
  document.getElementById('btn-editor-save').addEventListener('click', saveEditor);
}

// ---------------------------------------------------------------------------
// Prompt para IA: chave de API pessoal + prompt que cria a skill de envio e backup
// ---------------------------------------------------------------------------
async function renderAgentTokens() {
  const box = document.getElementById('agent-tokens');
  try {
    const { tokens } = await fetchAgentTokens();
    box.innerHTML = tokens.length
      ? `<span class="field-label">Suas chaves</span>${tokens
          .map(
            (t) => `
          <div class="grant-row">
            <div class="grant-row-main">
              <div class="grant-row-title">${escapeHtml(t.name)} <span class="agent-hint">${escapeHtml(t.hint)}</span></div>
              <div class="grant-row-sub">s3://${escapeHtml(t.bucket)}/${escapeHtml(t.prefix)} • criada ${formatRelativeDate(t.createdAt)} • ${t.lastUsedAt ? `último uso ${formatRelativeDate(t.lastUsedAt)}` : 'nunca usada'}</div>
            </div>
            <button class="btn-link-danger" data-revoke-agent="${escapeHtml(t.id)}" type="button">Revogar</button>
          </div>`
          )
          .join('')}`
      : '';
  } catch (err) {
    box.innerHTML = `<p class="modal-hint">${escapeHtml(err.message)}</p>`;
  }
}

function openAgentModal() {
  document.getElementById('user-menu').classList.add('hidden');
  document.getElementById('agent-result').classList.add('hidden');
  document.getElementById('agent-prompt').value = '';
  const home = getHome();
  const prefixInput = document.getElementById('agent-prefix');
  if (!prefixInput.value && home) prefixInput.value = home.prefix;
  openModal('modal-agent');
  renderAgentTokens();
}

function bindAgentEvents() {
  document.getElementById('btn-open-agent').addEventListener('click', openAgentModal);
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-agent-prompt]')) openAgentModal();
  });

  document.getElementById('form-agent').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-agent-create');
    btn.disabled = true;
    try {
      const home = getHome();
      const out = await createAgentToken({
        name: document.getElementById('agent-name').value.trim(),
        bucket: home?.bucket,
        prefix: document.getElementById('agent-prefix').value.trim(),
      });
      document.getElementById('agent-prompt').value = out.prompt;
      document.getElementById('agent-result').classList.remove('hidden');
      document.getElementById('agent-prompt').scrollTop = 0;
      document.getElementById('agent-prompt').select();
      await copyText(out.prompt, 'Prompt para a IA');
      renderAgentTokens();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-agent-copy').addEventListener('click', () => copyText(document.getElementById('agent-prompt').value, 'Prompt para a IA'));
  document.getElementById('btn-agent-download').addEventListener('click', () => {
    const blob = new Blob([document.getElementById('agent-prompt').value], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'prompt-skill-envio-e-backup.md';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  document.getElementById('agent-tokens').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-revoke-agent]');
    if (!btn) return;
    try {
      await revokeAgentToken(btn.dataset.revokeAgent);
      toast('Chave revogada. A IA que usava essa chave perdeu o acesso.', 'success');
      renderAgentTokens();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

async function bootApp() {
  try {
    const { user, integrations } = await fetchMe();
    state.me = user;
    state.integrations = integrations || {};
  } catch {
    return; // requestJson já redireciona para /login em caso de 401
  }
  scopeStorageToUser(state.me.username);
  renderUserChip();
  bindAccountEvents();
  bindGoogleEvents();
  bindIntegrationEvents();
  bindTeamEvents();
  bindAgentEvents();
  refreshPendingBadge();
  await loadOverview(false);
  handleGoogleReturn();
}

if (window.location.protocol === 'file:') {
  el.offlineBanner.classList.remove('hidden');
} else {
  applyStateFromHash();
  bindEvents();
  bootApp();
}
