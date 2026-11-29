/**
 * Renderização modular da interface Garage Drive
 */

import {
  CATEGORY_LABELS,
  categoryIconSvg,
  escapeHtml,
  folderIconSvg,
  formatBytes,
  formatDate,
  formatNumber,
  formatRelativeDate,
  getExtension,
  starIconSvg,
} from './format.js';
import { getObjectStreamUrl, getVideoThumbUrl } from './api.js';

export function renderSidebar(state, elements) {
  const { overview, nav, favorites } = state;
  if (!overview) return;

  if (overview.brand?.appName) {
    document.title = `${overview.brand.appName} — Repositório S3`;
    elements.brandFallback.textContent = overview.brand.appName;
  }
  if (overview.brand?.subtitle) {
    elements.brandKicker.textContent = overview.brand.subtitle;
  }

  elements.navCountRecent.textContent = formatNumber(Math.min(overview.objects.length, 50));
  elements.navCountFavorites.textContent = formatNumber(favorites.size);
  elements.navProjectsCount.textContent = formatNumber(overview.projects.length);

  const used = overview.totals.bytes;
  const cap = overview.server.capacityBytes || 1;
  const pct = Math.min(100, (used / cap) * 100);
  elements.storagePercent.textContent = `${pct.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  elements.storageBarFill.style.width = `${Math.max(pct, 1.2)}%`;
  elements.storageCaption.textContent = `${formatBytes(used)} usados de ${formatBytes(cap)}`;

  if (overview.server.webUi) {
    elements.linkGarageWebui.href = overview.server.webUi;
    elements.storageLinks.classList.remove('hidden');
  } else {
    elements.storageLinks.classList.add('hidden');
  }

  elements.sidebarProjects.innerHTML = overview.projects
    .map((p) => {
      const active = nav.mode === 'project' && nav.projectId === p.id ? ' active' : '';
      return `
        <button class="nav-item${active}" data-open-project="${escapeHtml(p.id)}" type="button" title="${escapeHtml(p.name)} (${formatBytes(p.totalBytes)})">
          <span class="nav-dot" style="background:${escapeHtml(p.color)}"></span>
          <span class="nav-text">${escapeHtml(p.name)}</span>
          <span class="nav-badge">${formatNumber(p.objectCount)}</span>
        </button>
      `;
    })
    .join('');

  elements.sidebarBuckets.innerHTML = overview.buckets
    .map((b) => {
      const active = nav.mode === 'bucket' && nav.bucket === b.name ? ' active' : '';
      return `
        <button class="nav-item${active}" data-open-bucket="${escapeHtml(b.name)}" type="button" title="${escapeHtml(b.name)} • ${formatBytes(b.totalBytes)}">
          <span class="nav-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>
          </span>
          <span class="nav-text">${escapeHtml(b.name)}</span>
          <span class="nav-badge">${formatBytes(b.totalBytes)}</span>
        </button>
      `;
    })
    .join('');

  document.querySelectorAll('.nav-item[data-nav]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === nav.mode);
  });
}

export function renderOverview(state) {
  const { overview } = state;
  const totalBytes = overview.totals.bytes || 1;
  const recentFiles = overview.objects.slice(0, 12);

  const projectCards = overview.projects
    .map((p) => {
      const topCats = Object.entries(p.categories || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `<span class="mini-chip">${escapeHtml(CATEGORY_LABELS[k] || k)}: ${formatNumber(v)}</span>`)
        .join('');
      const bucketChips = p.buckets
        .map((bn) => `<span class="mini-chip mono">${escapeHtml(bn)}</span>`)
        .join('');
      return `
        <article class="project-card" data-open-project="${escapeHtml(p.id)}">
          <div class="project-card-top">
            <div class="project-title-group">
              <div class="project-tag">${escapeHtml(p.tag)}</div>
              <h3 class="project-name">${escapeHtml(p.name)}</h3>
            </div>
            <span class="project-accent" style="background:${escapeHtml(p.color)}" aria-hidden="true"></span>
          </div>
          <p class="project-desc">${escapeHtml(p.description)}</p>
          <div class="chip-row">${bucketChips}${topCats}</div>
          <div class="project-card-footer">
            <span><strong>${formatNumber(p.objectCount)}</strong> arquivos • <strong>${formatBytes(p.totalBytes)}</strong></span>
            <span>${formatRelativeDate(p.latestModified)}</span>
          </div>
        </article>
      `;
    })
    .join('');

  const bucketCards = overview.buckets
    .map((b) => {
      const share = Math.max(2, Math.min(100, (b.totalBytes / totalBytes) * 100));
      const accessPill = b.isPublic
        ? `<span class="status-pill status-success"><span class="status-dot"></span>Público</span>`
        : `<span class="status-pill status-info"><span class="status-dot"></span>Privado</span>`;
      return `
        <article class="bucket-card" data-open-bucket="${escapeHtml(b.name)}">
          <div class="bucket-card-top">
            <span class="bucket-name">${escapeHtml(b.name)}</span>
            ${accessPill}
          </div>
          <div class="bucket-bar-track">
            <div class="bucket-bar-fill" style="width:${share.toFixed(1)}%"></div>
          </div>
          <div class="bucket-stats">
            <span><strong>${formatBytes(b.totalBytes)}</strong></span>
            <span>${formatNumber(b.objectCount)} objetos</span>
          </div>
          <div class="bucket-card-actions">
            <button class="btn-secondary" data-open-bucket="${escapeHtml(b.name)}" type="button">Abrir</button>
            <button class="btn-primary-navy" data-quick-upload-bucket="${escapeHtml(b.name)}" type="button">Enviar aqui</button>
          </div>
        </article>
      `;
    })
    .join('');

  return `
    <div class="page-header">
      <div class="page-title-block">
        <h1>Meu Drive S3</h1>
        <p class="page-subtitle">Todos os seus buckets e projetos do Garage S3 reunidos em um único painel.</p>
        <div class="brand-dual-bar" aria-hidden="true"><span></span><span></span></div>
      </div>
      <div class="page-actions">
        <button class="btn-secondary" id="btn-hero-new-bucket" type="button">+ Novo Bucket</button>
        <button class="btn-primary-navy" id="btn-hero-upload" type="button">+ Enviar Arquivos</button>
      </div>
    </div>

    <section class="kpi-grid" aria-label="Indicadores de armazenamento">
      <div class="kpi-card">
        <div class="kpi-label">Espaço Ocupado</div>
        <div class="kpi-value">${formatBytes(overview.totals.bytes)}</div>
        <div class="kpi-meta">de ${formatBytes(overview.server.capacityBytes)} configurados no Garage</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Buckets Conectados</div>
        <div class="kpi-value">${formatNumber(overview.totals.buckets)}</div>
        <div class="kpi-meta">${escapeHtml(overview.server.endpoint.replace(/^https?:\/\//, ''))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Projetos Agrupados</div>
        <div class="kpi-value">${formatNumber(overview.totals.projects)}</div>
        <div class="kpi-meta">Regras customizadas + detecção automática</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Arquivos Publicados</div>
        <div class="kpi-value">${formatNumber(overview.totals.objects)}</div>
        <div class="kpi-meta">${formatNumber(overview.totals.categories.video || 0)} vídeos • ${formatNumber(overview.totals.categories.image || 0)} imagens • ${formatNumber(overview.totals.categories.backup || 0)} backups</div>
      </div>
    </section>

    <section class="section-block">
      <div class="section-heading">
        <div class="section-heading-left">
          <span class="section-num">01</span>
          <h2>Projetos Agrupados</h2>
        </div>
        <span class="section-sub">Clique em um projeto para ver todos os arquivos dele, mesmo distribuídos entre buckets</span>
      </div>
      <div class="projects-grid">${projectCards}</div>
    </section>

    <section class="section-block">
      <div class="section-heading">
        <div class="section-heading-left">
          <span class="section-num">02</span>
          <h2>Todos os Buckets S3</h2>
        </div>
        <span class="section-sub">Navegação completa por pastas e upload direto</span>
      </div>
      <div class="buckets-grid">${bucketCards}</div>
    </section>

    <section class="section-block">
      <div class="section-heading">
        <div class="section-heading-left">
          <span class="section-num">03</span>
          <h2>Publicados Recentemente</h2>
        </div>
        <button class="text-btn" data-nav="recent" type="button">Ver todos os recentes →</button>
      </div>
      ${renderFileListTable(recentFiles, state)}
    </section>
  `;
}

export function renderExplorerHeader({ title, subtitle, breadcrumbsHtml, actionsHtml, subfiltersHtml = '' }) {
  return `
    ${breadcrumbsHtml ? `<nav class="breadcrumbs" aria-label="Caminho atual">${breadcrumbsHtml}</nav>` : ''}
    <div class="page-header">
      <div class="page-title-block">
        <h1>${escapeHtml(title)}</h1>
        ${subtitle ? `<p class="page-subtitle">${escapeHtml(subtitle)}</p>` : ''}
        <div class="brand-dual-bar" aria-hidden="true"><span></span><span></span></div>
      </div>
      <div class="page-actions">${actionsHtml}</div>
    </div>
    ${subfiltersHtml}
  `;
}

export function renderFoldersSection(folders) {
  if (!folders || folders.length === 0) return '';
  return `
    <div class="folders-grid">
      ${folders
        .map(
          (f) => `
          <div class="folder-tile" data-open-folder-bucket="${escapeHtml(f.bucket)}" data-open-folder-prefix="${escapeHtml(f.prefix)}">
            <span class="folder-icon">${folderIconSvg(22)}</span>
            <div class="folder-meta">
              <div class="folder-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
              <div class="folder-sub">${f.count !== undefined ? `${formatNumber(f.count)} itens • ${formatBytes(f.bytes || 0)}` : 'Pasta'}</div>
            </div>
          </div>
        `
        )
        .join('')}
    </div>
  `;
}

export function renderFilesCollection(files, state) {
  if (!files || files.length === 0) {
    return `
      <div class="empty-state">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
        </svg>
        <h3>Nenhum arquivo encontrado aqui</h3>
        <p>Arraste arquivos para esta janela ou clique em <strong>Novo Upload</strong> para enviar diretamente ao S3.</p>
      </div>
    `;
  }
  return state.viewMode === 'grid' ? renderFileGrid(files, state) : renderFileListTable(files, state);
}

function fileId(file) {
  return `${file.bucket}::${file.key}`;
}

export function renderFileGrid(files, state) {
  const selectedId = state.selectedFile ? fileId(state.selectedFile) : null;
  return `
    <div class="files-grid">
      ${files
        .map((f) => {
          const id = fileId(f);
          const isStarred = state.favorites.has(id);
          const isSelected = id === selectedId;
          const ext = getExtension(f.key) || 'arq';
          let thumbHtml = `<div class="file-type-art">${categoryIconSvg(f.category, 32)}<span class="file-ext-tag">.${escapeHtml(ext)}</span></div>`;
          if (f.category === 'image' && f.size < 15 * 1024 * 1024) {
            thumbHtml = `<img src="${escapeHtml(getObjectStreamUrl(f.bucket, f.key, false))}" alt="${escapeHtml(f.name)}" loading="lazy" />`;
          } else if (f.category === 'video') {
            const vThumb = getVideoThumbUrl(f.bucket, f.key, f.etag);
            thumbHtml = `
              <img
                src="${escapeHtml(vThumb)}"
                alt="Capa de ${escapeHtml(f.name)}"
                loading="lazy"
                class="video-cover-img"
                onerror="this.style.display='none'; this.nextElementSibling.classList.remove('hidden');"
              />
              <div class="file-type-art hidden">${categoryIconSvg('video', 32)}<span class="file-ext-tag">.${escapeHtml(ext)}</span></div>
              <span class="video-play-badge" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                <span>.${escapeHtml(ext)}</span>
              </span>
            `;
          }

          const folderPath = f.key.includes('/') ? f.key.slice(0, f.key.lastIndexOf('/')) : '/';
          return `
            <article class="file-card${isSelected ? ' selected' : ''}" data-select-bucket="${escapeHtml(f.bucket)}" data-select-key="${escapeHtml(f.key)}">
              <div class="file-thumb">
                ${thumbHtml}
                <button class="card-star-btn${isStarred ? ' starred' : ''}" data-toggle-star="${escapeHtml(id)}" type="button" title="${isStarred ? 'Remover dos favoritos' : 'Favoritar'}">
                  ${starIconSvg(isStarred, 14)}
                </button>
                <span class="card-bucket-badge">${escapeHtml(f.bucket)}</span>
              </div>
              <div class="file-card-body">
                <div class="file-card-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
                <div class="file-card-path" title="${escapeHtml(folderPath)}">${escapeHtml(folderPath)}</div>
                <div class="file-card-foot">
                  <span>${formatBytes(f.size)}</span>
                  <span>${formatRelativeDate(f.lastModified)}</span>
                </div>
              </div>
            </article>
          `;
        })
        .join('')}
    </div>
  `;
}

export function renderFileListTable(files, state) {
  const selectedId = state.selectedFile ? fileId(state.selectedFile) : null;
  return `
    <div class="table-wrap">
      <table class="drive-table">
        <thead>
          <tr>
            <th>Arquivo</th>
            <th>Projeto / Bucket</th>
            <th>Tipo</th>
            <th class="num">Tamanho</th>
            <th class="num">Modificado</th>
            <th class="num">Ações</th>
          </tr>
        </thead>
        <tbody>
          ${files
            .map((f) => {
              const id = fileId(f);
              const isStarred = state.favorites.has(id);
              const isSelected = id === selectedId;
              const folderPath = f.key.includes('/') ? f.key.slice(0, f.key.lastIndexOf('/')) : 'raiz';
              return `
                <tr class="${isSelected ? 'selected' : ''}" data-select-bucket="${escapeHtml(f.bucket)}" data-select-key="${escapeHtml(f.key)}">
                  <td>
                    <div class="cell-file">
                      ${
                        f.category === 'video'
                          ? `<div class="list-thumb-box"><img src="${escapeHtml(getVideoThumbUrl(f.bucket, f.key, f.etag))}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.classList.remove('hidden');" /><span class="list-thumb-fallback hidden">${categoryIconSvg('video', 16)}</span><span class="list-play-dot" aria-hidden="true">▶</span></div>`
                          : f.category === 'image' && f.size < 15 * 1024 * 1024
                          ? `<div class="list-thumb-box"><img src="${escapeHtml(getObjectStreamUrl(f.bucket, f.key, false))}" alt="" loading="lazy" /></div>`
                          : `<span style="color:var(--brand-navy);flex-shrink:0">${categoryIconSvg(f.category, 18)}</span>`
                      }
                      <div class="cell-file-text">
                        <div class="cell-file-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
                        <div class="cell-file-sub" title="${escapeHtml(f.key)}">${escapeHtml(folderPath)}</div>
                      </div>
                    </div>
                  </td>
                  <td>
                    <div class="chip-row">
                      ${f.projectName ? `<span class="mini-chip">${escapeHtml(f.projectName)}</span>` : ''}
                      <span class="mini-chip mono">${escapeHtml(f.bucket)}</span>
                    </div>
                  </td>
                  <td>${escapeHtml(CATEGORY_LABELS[f.category] || 'Arquivo')}</td>
                  <td class="num">${formatBytes(f.size)}</td>
                  <td class="num" title="${formatDate(f.lastModified)}">${formatRelativeDate(f.lastModified)}</td>
                  <td class="num">
                    <div class="row-actions">
                      <button class="row-icon-btn${isStarred ? ' starred' : ''}" data-toggle-star="${escapeHtml(id)}" type="button" title="Favoritar">
                        ${starIconSvg(isStarred, 14)}
                      </button>
                      <a class="row-icon-btn" href="${escapeHtml(getObjectStreamUrl(f.bucket, f.key, true))}" download="${escapeHtml(f.name)}" data-stop-prop="1" title="Baixar">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                      </a>
                      <button class="row-icon-btn" data-copy-presign-bucket="${escapeHtml(f.bucket)}" data-copy-presign-key="${escapeHtml(f.key)}" type="button" title="Copiar link temporário (24h)">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                      </button>
                      <button class="row-icon-btn danger" data-delete-bucket="${escapeHtml(f.bucket)}" data-delete-key="${escapeHtml(f.key)}" type="button" title="Excluir">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
                      </button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

export function renderPreviewDrawer(file, elements, textContent = null) {
  if (!file) {
    elements.previewDrawer.classList.add('hidden');
    return;
  }

  elements.previewDrawer.classList.remove('hidden');
  elements.previewBadge.textContent = CATEGORY_LABELS[file.category] || 'Arquivo';
  elements.previewFilename.textContent = file.name;

  const streamUrl = getObjectStreamUrl(file.bucket, file.key, false);
  const downloadUrl = getObjectStreamUrl(file.bucket, file.key, true);
  const ext = getExtension(file.key);

  if (file.category === 'video') {
    const posterUrl = getVideoThumbUrl(file.bucket, file.key, file.etag);
    elements.previewStage.innerHTML = `<video controls preload="metadata" poster="${escapeHtml(posterUrl)}" src="${escapeHtml(streamUrl)}"></video>`;
  } else if (file.category === 'image') {
    elements.previewStage.innerHTML = `<img src="${escapeHtml(streamUrl)}" alt="${escapeHtml(file.name)}" />`;
  } else if (file.category === 'audio') {
    elements.previewStage.innerHTML = `<audio controls preload="metadata" src="${escapeHtml(streamUrl)}"></audio>`;
  } else if (ext === 'pdf') {
    elements.previewStage.innerHTML = `<iframe src="${escapeHtml(streamUrl)}" title="${escapeHtml(file.name)}"></iframe>`;
  } else if (file.category === 'code' || ['csv', 'tsv', 'txt', 'md', 'json'].includes(ext)) {
    elements.previewStage.innerHTML =
      textContent !== null
        ? `<pre class="preview-code">${escapeHtml(textContent)}</pre>`
        : `<div class="preview-fallback"><div class="spinner" style="margin:0 auto 8px"></div><p>Carregando prévia de texto…</p></div>`;
  } else {
    elements.previewStage.innerHTML = `
      <div class="preview-fallback">
        <div style="color:var(--brand-navy);margin-bottom:8px">${categoryIconSvg(file.category, 40)}</div>
        <p style="margin:0"><strong>.${escapeHtml(ext || 'bin')}</strong> • ${formatBytes(file.size)}</p>
        <p style="margin:4px 0 0;font-size:12px">Use <strong>Baixar</strong> ou <strong>Link 24h</strong> abaixo.</p>
      </div>
    `;
  }

  const s3Uri = `s3://${file.bucket}/${file.key}`;
  const rcloneCmd = `rclone copyto "garage:${file.bucket}/${file.key}" "./${file.name}"`;

  elements.previewActions.innerHTML = `
    <a class="btn-primary-navy" href="${escapeHtml(downloadUrl)}" download="${escapeHtml(file.name)}">Baixar</a>
    <button class="btn-secondary" data-copy-presign-bucket="${escapeHtml(file.bucket)}" data-copy-presign-key="${escapeHtml(file.key)}" type="button">Link 24h</button>
    ${
      file.publicUrl
        ? `<a class="btn-secondary full" href="${escapeHtml(file.publicUrl)}" target="_blank" rel="noopener noreferrer">Abrir URL Pública ↗</a>`
        : ''
    }
    <button class="btn-secondary" data-copy-text="${escapeHtml(s3Uri)}" data-copy-label="URI S3" type="button">Copiar URI S3</button>
    <button class="btn-secondary" data-copy-text="${escapeHtml(rcloneCmd)}" data-copy-label="Comando rclone" type="button">Copiar rclone</button>
    <button class="btn-secondary" data-move-bucket="${escapeHtml(file.bucket)}" data-move-key="${escapeHtml(file.key)}" type="button">Mover / Renomear</button>
    <button class="btn-danger-outline" data-delete-bucket="${escapeHtml(file.bucket)}" data-delete-key="${escapeHtml(file.key)}" type="button">Excluir</button>
  `;

  elements.previewMeta.innerHTML = `
    <div class="meta-row">
      <span class="meta-label">Projeto</span>
      <span class="meta-value">${escapeHtml(file.projectName || '—')}</span>
    </div>
    <div class="meta-row">
      <span class="meta-label">Bucket</span>
      <span class="meta-value mono">${escapeHtml(file.bucket)}</span>
    </div>
    <div class="meta-row">
      <span class="meta-label">Tamanho</span>
      <span class="meta-value tabular">${formatBytes(file.size)} (${formatNumber(file.size)} bytes)</span>
    </div>
    <div class="meta-row">
      <span class="meta-label">Última modificação</span>
      <span class="meta-value tabular">${formatDate(file.lastModified)}</span>
    </div>
    <div class="meta-row">
      <span class="meta-label">Caminho completo no S3</span>
      <div class="code-box mono">${escapeHtml(s3Uri)}</div>
    </div>
    ${
      file.etag
        ? `<div class="meta-row"><span class="meta-label">ETag</span><div class="code-box mono">${escapeHtml(file.etag)}</div></div>`
        : ''
    }
  `;
}
