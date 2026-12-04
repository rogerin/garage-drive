/**
 * Renderização modular da interface Garage Drive v2.0
 * Inclui seleção em lote, botões de ZIP/Share em pastas, gerenciador de links curtos e inspetor de backups
 */

import {
  CATEGORY_LABELS,
  REVIEW_STATUS_META,
  categoryIconSvg,
  escapeHtml,
  folderIconSvg,
  formatBytes,
  formatDate,
  formatMediaTimestamp,
  formatNumber,
  formatRelativeDate,
  getExtension,
  starIconSvg,
} from './format.js';
import { getArchiveExtractUrl, getFolderZipUrl, getObjectStreamUrl, getVideoThumbUrl } from './api.js';

export function makeFileId(bucket, key) {
  return `${bucket}::${key}`;
}

export function buildProjectTree(project, projObjects, folderMarkers = []) {
  const multiBucket = (project.buckets || []).length > 1;

  // Quando o projeto usa 1 único bucket e todos os objetos compartilham uma raiz profunda (ex.: cliente/pasta/),
  // remove os níveis redundantes vazios para abrir direto nas pastas reais do projeto.
  let sharedBasePrefix = '';
  if (!multiBucket && projObjects.length > 0) {
    const dirSplits = projObjects.map((o) => {
      const parts = o.key.split('/');
      parts.pop();
      return parts;
    });
    const first = dirSplits[0] || [];
    let commonLen = first.length;
    for (let i = 1; i < dirSplits.length; i += 1) {
      const cur = dirSplits[i];
      commonLen = Math.min(commonLen, cur.length);
      for (let j = 0; j < commonLen; j += 1) {
        if (cur[j] !== first[j]) {
          commonLen = j;
          break;
        }
      }
    }
    if (commonLen > 0) {
      sharedBasePrefix = first.slice(0, commonLen).join('/') + '/';
    }
  }

  const root = {
    name: project.name,
    relPath: '',
    bucket: !multiBucket ? project.buckets[0] || '' : '',
    s3Prefix: sharedBasePrefix,
    count: projObjects.length,
    bytes: 0,
    childrenMap: new Map(),
    directFiles: [],
    allFiles: projObjects,
  };

  function ensureFolderPath(bucket, virtualDirSegs, addSize = 0, addCount = 0, fileObj = null) {
    let cursor = root;
    let accRel = '';
    for (let i = 0; i < virtualDirSegs.length; i += 1) {
      const seg = virtualDirSegs[i];
      accRel += `${seg}/`;
      if (!cursor.childrenMap.has(seg)) {
        let nodeBucket = bucket;
        let nodeS3Prefix = '';
        if (multiBucket) {
          const slashIdx = accRel.indexOf('/');
          nodeBucket = accRel.slice(0, slashIdx);
          nodeS3Prefix = accRel.slice(slashIdx + 1);
        } else {
          nodeBucket = bucket;
          nodeS3Prefix = `${sharedBasePrefix}${accRel}`;
        }
        cursor.childrenMap.set(seg, {
          name: seg,
          relPath: accRel,
          bucket: nodeBucket,
          s3Prefix: nodeS3Prefix,
          count: 0,
          bytes: 0,
          childrenMap: new Map(),
          directFiles: [],
          allFiles: [],
        });
      }
      const nextNode = cursor.childrenMap.get(seg);
      nextNode.count += addCount;
      nextNode.bytes += addSize;
      if (fileObj) nextNode.allFiles.push(fileObj);
      cursor = nextNode;
    }
    return cursor;
  }

  for (const obj of projObjects) {
    root.bytes += obj.size || 0;
    const virtualFull = multiBucket
      ? `${obj.bucket}/${obj.key}`
      : obj.key.startsWith(sharedBasePrefix)
      ? obj.key.slice(sharedBasePrefix.length)
      : obj.key;

    const segs = virtualFull.split('/').filter(Boolean);
    const fileName = segs.pop();
    const leafFolder = ensureFolderPath(obj.bucket, segs, obj.size || 0, 1, obj);
    if (fileName !== undefined) {
      leafFolder.directFiles.push(obj);
    }
  }

  // Inclui pastas vazias recém-criadas (.keep) pertencentes aos prefixos deste projeto
  const projBuckets = new Set(project.buckets || []);
  const projPrefixes = project.prefixes || [];
  for (const m of folderMarkers) {
    if (!projBuckets.has(m.bucket)) continue;
    const matchesProj =
      (!multiBucket && sharedBasePrefix && m.prefix.startsWith(sharedBasePrefix)) ||
      projPrefixes.some((pr) => `${m.bucket}/${m.prefix}`.startsWith(pr));
    if (!matchesProj) continue;

    const virtualMarker = multiBucket
      ? `${m.bucket}/${m.prefix}`
      : m.prefix.startsWith(sharedBasePrefix)
      ? m.prefix.slice(sharedBasePrefix.length)
      : m.prefix;
    const segs = virtualMarker.split('/').filter(Boolean);
    if (segs.length > 0) {
      ensureFolderPath(m.bucket, segs, 0, 0, null);
    }
  }

  function finalize(node) {
    const children = Array.from(node.childrenMap.values())
      .map(finalize)
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    return {
      name: node.name,
      relPath: node.relPath,
      bucket: node.bucket,
      s3Prefix: node.s3Prefix,
      count: node.count,
      bytes: node.bytes,
      children,
      directFiles: node.directFiles,
      allFiles: node.allFiles,
    };
  }

  return finalize(root);
}

export function findProjectTreeNode(treeRoot, relPath) {
  if (!relPath) return treeRoot;
  const segs = String(relPath).split('/').filter(Boolean);
  let cur = treeRoot;
  for (const seg of segs) {
    const next = (cur.children || []).find((c) => c.name === seg);
    if (!next) return treeRoot;
    cur = next;
  }
  return cur;
}

function renderSidebarSubtreeNodes(projectId, nodes, state, depth = 1) {
  if (!nodes || nodes.length === 0) return '';
  const expanded = state.expandedTreeNodes || new Set();
  const activeProj = state.nav.mode === 'project' && state.nav.projectId === projectId;
  const activePath = activeProj ? state.nav.projectPath || '' : null;

  return `
    <div class="tree-branch" role="group">
      ${nodes
        .map((n) => {
          const nodeKey = `node::${projectId}::${n.relPath}`;
          const hasSub = n.children && n.children.length > 0;
          const isOpen = hasSub && expanded.has(nodeKey);
          const isCurrent = activePath === n.relPath;
          const padLeft = 14 + depth * 13;

          return `
            <div class="tree-node-wrap">
              <div class="tree-row${isCurrent ? ' active' : ''}" style="padding-left:${padLeft}px">
                ${
                  hasSub
                    ? `<button class="tree-twisty${isOpen ? ' open' : ''}" data-toggle-tree="${escapeHtml(nodeKey)}" type="button" aria-label="${isOpen ? 'Recolher pasta' : 'Expandir pasta'}">▸</button>`
                    : `<span class="tree-twisty-spacer" aria-hidden="true"></span>`
                }
                <button
                  class="tree-label-btn"
                  data-open-proj-node="${escapeHtml(projectId)}"
                  data-proj-rel="${escapeHtml(n.relPath)}"
                  type="button"
                  title="${escapeHtml(n.name)} (${formatNumber(n.count)} itens • ${formatBytes(n.bytes)})"
                >
                  <span class="tree-folder-ico" aria-hidden="true">${folderIconSvg(13)}</span>
                  <span class="nav-text">${escapeHtml(n.name)}</span>
                  <span class="tree-mini-count">${formatNumber(n.count)}</span>
                </button>
              </div>
              ${isOpen ? renderSidebarSubtreeNodes(projectId, n.children, state, depth + 1) : ''}
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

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
  elements.navCountShares.textContent = formatNumber(overview.sharesCount || 0);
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

  const expanded = state.expandedTreeNodes || new Set();
  elements.sidebarProjects.innerHTML = overview.projects
    .map((p) => {
      const projFiles = overview.objects.filter((o) => o.projectId === p.id);
      const tree = buildProjectTree(p, projFiles, overview.folderMarkers || []);
      const hasSub = tree.children.length > 0;
      const rootKey = `proj::${p.id}`;
      const isOpen = hasSub && expanded.has(rootKey);
      const isProjActive = nav.mode === 'project' && nav.projectId === p.id && !nav.projectPath;

      return `
        <div class="tree-project-block">
          <div class="tree-project-row${isProjActive ? ' active' : ''}">
            ${
              hasSub
                ? `<button class="tree-twisty${isOpen ? ' open' : ''}" data-toggle-tree="${escapeHtml(rootKey)}" type="button" title="${isOpen ? 'Recolher pastas do projeto' : 'Expandir pastas e subpastas'}">▸</button>`
                : `<span class="tree-twisty-spacer" aria-hidden="true"></span>`
            }
            <button
              class="tree-project-btn"
              data-open-project="${escapeHtml(p.id)}"
              type="button"
              title="${escapeHtml(p.name)} (${formatBytes(p.totalBytes)})"
            >
              <span class="nav-dot" style="background:${escapeHtml(p.color)}"></span>
              <span class="nav-text">${escapeHtml(p.name)}</span>
              <span class="nav-badge">${formatNumber(p.objectCount)}</span>
            </button>
          </div>
          ${isOpen ? renderSidebarSubtreeNodes(p.id, tree.children, state, 1) : ''}
        </div>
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
        <span class="section-sub">Navegação completa por pastas, download em .zip e links curtos</span>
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

export function renderSharesView(shares) {
  if (!shares || shares.length === 0) {
    return `
      <div class="empty-state">
        <h3>Nenhum link curto criado ainda</h3>
        <p>Compartilhe qualquer arquivo, pasta ou seleção para gerar links limpos <code>/s/codigo</code> com validade configurável — ou clique em <strong>Receber Arquivos</strong> no topo.</p>
      </div>
    `;
  }

  const kindLabels = {
    file: 'Arquivo',
    folder: 'Pasta',
    collection: 'Coleção',
    drop: 'Recebimento (Drop)',
  };

  return `
    <div class="table-wrap">
      <table class="drive-table">
        <thead>
          <tr>
            <th>Entrega / Link</th>
            <th>Tipo &amp; Origem</th>
            <th>Validade</th>
            <th class="num">Acessos</th>
            <th class="num">Ações</th>
          </tr>
        </thead>
        <tbody>
          ${shares
            .map((s) => {
              const statusBadge = s.expired
                ? `<span class="status-pill status-error"><span class="status-dot"></span>Expirado</span>`
                : `<span class="status-pill status-success"><span class="status-dot"></span>Ativo</span>`;
              const targetDesc =
                s.kind === 'collection'
                  ? `${formatNumber((s.items || []).length)} itens selecionados`
                  : `s3://${s.bucket}/${s.key || s.prefix || ''}`;
              return `
                <tr>
                  <td>
                    <div class="cell-file-text">
                      <div class="cell-file-name">${escapeHtml(s.title)}</div>
                      <div class="cell-file-sub mono">${escapeHtml(s.shareUrl)}</div>
                    </div>
                  </td>
                  <td>
                    <div class="chip-row">
                      <span class="mini-chip">${escapeHtml(kindLabels[s.kind] || s.kind)}</span>
                      ${s.allowUpload && s.kind !== 'drop' ? `<span class="mini-chip">Upload ativo</span>` : ''}
                      <span class="mini-chip mono" title="${escapeHtml(targetDesc)}">${escapeHtml(targetDesc.slice(0, 42))}${targetDesc.length > 42 ? '…' : ''}</span>
                    </div>
                  </td>
                  <td>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      ${statusBadge}
                      <span style="font-size:12px;color:var(--brand-slate)">${s.expiresAt ? formatDate(s.expiresAt) : 'Permanente'}</span>
                    </div>
                  </td>
                  <td class="num">${formatNumber(s.views || 0)}</td>
                  <td class="num">
                    <div class="row-actions">
                      <button class="btn-secondary" style="padding:5px 10px;font-size:12px" data-copy-text="${escapeHtml(s.shareUrl)}" data-copy-label="Link curto" type="button">Copiar</button>
                      <a class="btn-secondary" style="padding:5px 10px;font-size:12px;text-decoration:none" href="${escapeHtml(s.shareUrl)}" target="_blank" rel="noopener noreferrer" data-stop-prop="1">Abrir ↗</a>
                      <button class="btn-danger-outline" style="padding:5px 10px;font-size:12px" data-revoke-share="${escapeHtml(s.code)}" type="button">Revogar</button>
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

export function renderProjectFoldersSection(projectId, childNodes) {
  if (!childNodes || childNodes.length === 0) return '';
  return `
    <div class="folders-grid">
      ${childNodes
        .map(
          (n) => `
          <div
            class="folder-tile"
            data-open-proj-node="${escapeHtml(projectId)}"
            data-proj-rel="${escapeHtml(n.relPath)}"
          >
            <span class="folder-icon">${folderIconSvg(22)}</span>
            <div class="folder-meta">
              <div class="folder-name" title="${escapeHtml(n.name)}">${escapeHtml(n.name)}</div>
              <div class="folder-sub">${formatNumber(n.count)} itens • ${formatBytes(n.bytes || 0)}</div>
            </div>
            ${
              n.bucket
                ? `<div class="folder-tile-actions" data-stop-prop="1">
                    <button
                      class="row-icon-btn"
                      data-share-folder-bucket="${escapeHtml(n.bucket)}"
                      data-share-folder-prefix="${escapeHtml(n.s3Prefix || '')}"
                      data-share-folder-name="${escapeHtml(n.name)}"
                      type="button"
                      title="Compartilhar pasta (/s/)"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
                    </button>
                    <a
                      class="row-icon-btn"
                      href="${escapeHtml(getFolderZipUrl(n.bucket, n.s3Prefix || ''))}"
                      title="Baixar pasta em .zip"
                      data-stop-prop="1"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                    </a>
                  </div>`
                : ''
            }
          </div>
        `
        )
        .join('')}
    </div>
  `;
}

export function renderFoldersSection(folders, canShareWithPeople = () => false) {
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
            <div class="folder-tile-actions" data-stop-prop="1">
              ${
                canShareWithPeople(f.bucket, f.prefix)
                  ? `<button
                class="row-icon-btn"
                data-share-user-bucket="${escapeHtml(f.bucket)}"
                data-share-user-prefix="${escapeHtml(f.prefix)}"
                data-share-user-name="${escapeHtml(f.name)}"
                type="button"
                title="Compartilhar pasta com pessoas do Drive"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/></svg>
              </button>`
                  : ''
              }
              <button
                class="row-icon-btn"
                data-share-folder-bucket="${escapeHtml(f.bucket)}"
                data-share-folder-prefix="${escapeHtml(f.prefix)}"
                data-share-folder-name="${escapeHtml(f.name)}"
                type="button"
                title="Compartilhar pasta (/s/)"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
              </button>
              <a
                class="row-icon-btn"
                href="${escapeHtml(getFolderZipUrl(f.bucket, f.prefix))}"
                title="Baixar pasta em .zip"
                data-stop-prop="1"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              </a>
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
        <p>Arraste arquivos ou pastas para esta janela, aperte <strong>⌘V</strong> para colar um print, ou clique em <strong>Novo Upload</strong>.</p>
      </div>
    `;
  }
  return state.viewMode === 'grid' ? renderFileGrid(files, state) : renderFileListTable(files, state);
}

export function renderFileGrid(files, state) {
  const activePreviewId = state.selectedFile ? makeFileId(state.selectedFile.bucket, state.selectedFile.key) : null;
  return `
    <div class="files-grid">
      ${files
        .map((f, idx) => {
          const id = makeFileId(f.bucket, f.key);
          const isStarred = state.favorites.has(id);
          const isPreviewed = id === activePreviewId;
          const isChecked = state.selectedKeys.has(id);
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
          const rMeta = REVIEW_STATUS_META[f.reviewStatus || 'none'] || REVIEW_STATUS_META.none;
          const openComms = f.openCommentsCount || 0;
          return `
            <article
              class="file-card${isPreviewed ? ' selected' : ''}${isChecked ? ' multi-selected' : ''}"
              data-select-bucket="${escapeHtml(f.bucket)}"
              data-select-key="${escapeHtml(f.key)}"
              data-visible-idx="${idx}"
            >
              <div class="file-thumb">
                ${thumbHtml}
                <button
                  class="card-check-btn${isChecked ? ' checked' : ''}"
                  data-toggle-check="${escapeHtml(id)}"
                  data-visible-idx="${idx}"
                  type="button"
                  title="Selecionar para ação em lote (Shift+Clique para intervalo)"
                  aria-label="Selecionar ${escapeHtml(f.name)}"
                >
                  ${isChecked ? '✓' : ''}
                </button>
                <button class="card-star-btn${isStarred ? ' starred' : ''}" data-toggle-star="${escapeHtml(id)}" type="button" title="${isStarred ? 'Remover dos favoritos' : 'Favoritar'}">
                  ${starIconSvg(isStarred, 14)}
                </button>
                ${rMeta.short ? `<span class="card-review-badge ${rMeta.badgeClass}">${escapeHtml(rMeta.short)}</span>` : ''}
                ${openComms > 0 ? `<span class="card-comments-pill" title="${openComms} comentário(s) aberto(s)">💬 ${openComms}</span>` : ''}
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
  const activePreviewId = state.selectedFile ? makeFileId(state.selectedFile.bucket, state.selectedFile.key) : null;
  const allChecked = files.length > 0 && files.every((f) => state.selectedKeys.has(makeFileId(f.bucket, f.key)));

  return `
    <div class="table-wrap">
      <table class="drive-table">
        <thead>
          <tr>
            <th style="width:36px">
              <input
                type="checkbox"
                class="row-checkbox"
                data-check-all-visible="1"
                ${allChecked ? 'checked' : ''}
                aria-label="Selecionar todos visíveis"
              />
            </th>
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
            .map((f, idx) => {
              const id = makeFileId(f.bucket, f.key);
              const isStarred = state.favorites.has(id);
              const isPreviewed = id === activePreviewId;
              const isChecked = state.selectedKeys.has(id);
              const folderPath = f.key.includes('/') ? f.key.slice(0, f.key.lastIndexOf('/')) : 'raiz';
              return `
                <tr
                  class="${isPreviewed ? 'selected' : ''}${isChecked ? ' multi-selected' : ''}"
                  data-select-bucket="${escapeHtml(f.bucket)}"
                  data-select-key="${escapeHtml(f.key)}"
                  data-visible-idx="${idx}"
                >
                  <td data-stop-prop="1">
                    <input
                      type="checkbox"
                      class="row-checkbox"
                      data-toggle-check="${escapeHtml(id)}"
                      data-visible-idx="${idx}"
                      ${isChecked ? 'checked' : ''}
                      aria-label="Selecionar ${escapeHtml(f.name)}"
                    />
                  </td>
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
                        <div style="display:flex;align-items:center;gap:6px">
                          <span class="cell-file-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
                          ${
                            f.reviewStatus && f.reviewStatus !== 'none'
                              ? `<span class="status-pill ${(REVIEW_STATUS_META[f.reviewStatus] || REVIEW_STATUS_META.none).pillClass}" style="padding:1px 7px;font-size:10.5px">${escapeHtml((REVIEW_STATUS_META[f.reviewStatus] || {}).short || '')}</span>`
                              : ''
                          }
                          ${f.openCommentsCount > 0 ? `<span class="mini-chip" style="padding:1px 6px;font-size:10.5px">💬 ${f.openCommentsCount}</span>` : ''}
                        </div>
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
                      <button
                        class="row-icon-btn"
                        data-share-file-bucket="${escapeHtml(f.bucket)}"
                        data-share-file-key="${escapeHtml(f.key)}"
                        data-share-file-name="${escapeHtml(f.name)}"
                        type="button"
                        title="Criar link curto (/s/)"
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
                      </button>
                      <a class="row-icon-btn" href="${escapeHtml(getObjectStreamUrl(f.bucket, f.key, true))}" download="${escapeHtml(f.name)}" data-stop-prop="1" title="Baixar">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                      </a>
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

export function renderArchiveInspector(container, file, archiveState) {
  if (!file || !file.inspectableArchive) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  container.classList.remove('hidden');

  if (archiveState.loading) {
    container.innerHTML = `
      <div class="archive-box">
        <div class="archive-header">
          <strong>Inspetor de Backup</strong>
          <span class="mini-chip">Lendo índice…</span>
        </div>
        <div style="padding:18px;text-align:center;color:var(--brand-slate)">
          <div class="spinner" style="width:22px;height:22px;margin:0 auto 8px"></div>
          Lendo estrutura interna sem baixar o arquivo…
        </div>
      </div>
    `;
    return;
  }

  if (archiveState.error) {
    container.innerHTML = `
      <div class="archive-box">
        <div class="archive-header"><strong>Inspetor de Backup</strong></div>
        <p style="margin:10px 0 0;font-size:12px;color:var(--state-error)">${escapeHtml(archiveState.error)}</p>
      </div>
    `;
    return;
  }

  const info = archiveState.data;
  if (!info) return;

  const q = (archiveState.filter || '').trim().toLowerCase();
  const matches = q ? info.entries.filter((e) => e.path.toLowerCase().includes(q)) : info.entries;
  const shown = matches.slice(0, 250);

  container.innerHTML = `
    <div class="archive-box">
      <div class="archive-header">
        <div>
          <strong>Conteúdo do Backup (${escapeHtml(info.format)})</strong>
          <div style="font-size:11.5px;color:var(--brand-slate)">
            ${formatNumber(info.totalFiles)} arquivos • ${formatBytes(info.totalUncompressedBytes)} descompactados
          </div>
        </div>
      </div>
      <input
        id="archive-filter-input"
        type="search"
        class="input-control archive-search"
        placeholder="Filtrar arquivo dentro do backup…"
        value="${escapeHtml(archiveState.filter || '')}"
      />
      <div class="archive-list">
        ${
          shown.length === 0
            ? `<div style="padding:12px;font-size:12px;color:var(--brand-slate);text-align:center">Nenhum item corresponde ao filtro.</div>`
            : shown
                .map(
                  (e) => `
                  <div class="archive-entry">
                    <div class="archive-entry-info" title="${escapeHtml(e.path)}">
                      <span class="archive-entry-path mono">${escapeHtml(e.path)}</span>
                      <span class="archive-entry-size">${formatBytes(e.size)}</span>
                    </div>
                    <a
                      class="archive-extract-btn"
                      href="${escapeHtml(getArchiveExtractUrl(file.bucket, file.key, e.path))}"
                      title="Extrair apenas este arquivo"
                    >
                      Extrair
                    </a>
                  </div>
                `
                )
                .join('')
        }
      </div>
      ${
        matches.length > shown.length
          ? `<div style="font-size:11px;color:var(--brand-slate);margin-top:6px">Exibindo ${shown.length} de ${formatNumber(matches.length)} itens — use o filtro acima para refinar.</div>`
          : ''
      }
    </div>
  `;
}

export function renderDrawerTimelinePins(comments, duration) {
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
        data-drawer-seek="${c.timestampSec}"
        title="${escapeHtml(label)}"
      ></button>`;
    })
    .join('');
}

export function renderPreviewReviewSection(container, file, reviewData, savedAuthor = '') {
  if (!file) {
    container.innerHTML = '';
    return;
  }
  const rev = reviewData || { status: file.reviewStatus || 'none', comments: [] };
  const comments = rev.comments || [];
  const isTimeMedia = file.category === 'video' || file.category === 'audio';

  container.innerHTML = `
    <div class="drawer-review-box">
      <div class="drawer-review-top">
        <span class="meta-label">Aprovação &amp; Revisão</span>
        ${
          rev.status !== 'none'
            ? `<button type="button" class="text-btn" style="font-size:11px" data-drawer-status="none">Limpar status</button>`
            : ''
        }
      </div>

      <div class="review-status-group compact" role="group" aria-label="Status de aprovação">
        <button type="button" class="rev-decision-btn pending${rev.status === 'pending' ? ' active' : ''}" data-drawer-status="pending">⏳ Revisão</button>
        <button type="button" class="rev-decision-btn changes${rev.status === 'changes' ? ' active' : ''}" data-drawer-status="changes">🛠️ Ajustar</button>
        <button type="button" class="rev-decision-btn approved${rev.status === 'approved' ? ' active' : ''}" data-drawer-status="approved">✓ Aprovar</button>
      </div>

      <div class="drawer-comments-list">
        ${
          comments.length === 0
            ? `<div class="review-empty-msg compact">${isTimeMedia ? 'Dê play e clique abaixo para anotar ajustes presos no segundo exato.' : 'Sem comentários registrados.'}</div>`
            : comments
                .map(
                  (c) => `
                  <div class="review-comment-card compact${c.resolved ? ' resolved' : ''}">
                    <div class="review-comment-top">
                      <div style="display:flex;align-items:center;gap:5px;min-width:0">
                        ${
                          c.timestampSec !== null
                            ? `<button type="button" class="ts-jump-pill" data-drawer-seek="${c.timestampSec}">▶ ${formatMediaTimestamp(c.timestampSec)}</button>`
                            : ''
                        }
                        <strong class="review-author">${escapeHtml(c.author)}</strong>
                      </div>
                      <div style="display:flex;align-items:center;gap:4px">
                        <button
                          type="button"
                          class="rev-resolve-btn${c.resolved ? ' done' : ''}"
                          data-drawer-resolve="${escapeHtml(c.id)}"
                          data-next-resolved="${c.resolved ? '0' : '1'}"
                        >
                          ${c.resolved ? 'Reabrir' : '✓'}
                        </button>
                        <button
                          type="button"
                          class="rev-del-btn"
                          data-drawer-del-comment="${escapeHtml(c.id)}"
                          title="Excluir comentário"
                        >×</button>
                      </div>
                    </div>
                    <p class="review-comment-text">${escapeHtml(c.text)}</p>
                  </div>
                `
                )
                .join('')
        }
      </div>

      <form id="drawer-comment-form" class="review-composer compact">
        <div class="review-composer-meta">
          <input
            id="drawer-reviewer-name"
            type="text"
            class="input-control review-name-input"
            placeholder="Seu nome"
            value="${escapeHtml(savedAuthor)}"
            required
          />
          ${
            isTimeMedia
              ? `<label class="ts-pin-toggle" title="Gravar segundo atual do player">
                  <input id="drawer-pin-ts-check" type="checkbox" checked />
                  <span id="drawer-pin-ts-label">⏱ 00:00</span>
                </label>`
              : ''
          }
        </div>
        <div class="review-composer-row">
          <input
            id="drawer-comment-input"
            type="text"
            class="input-control"
            placeholder="${isTimeMedia ? 'Comentar neste ponto…' : 'Adicionar comentário…'}"
            required
          />
          <button type="submit" class="btn-primary-navy" style="padding:0 12px;height:38px">Enviar</button>
        </div>
      </form>
    </div>
  `;
}

export function renderPreviewDrawer(file, elements, textContent = null, navInfo = null) {
  if (!file) {
    elements.previewDrawer.classList.add('hidden');
    return;
  }

  elements.previewDrawer.classList.remove('hidden');
  elements.previewBadge.textContent = CATEGORY_LABELS[file.category] || 'Arquivo';
  elements.previewFilename.textContent = file.name;

  if (navInfo && navInfo.total > 0) {
    elements.previewCounter.textContent = `${navInfo.index + 1} de ${navInfo.total}`;
    elements.btnPrevFile.disabled = navInfo.total <= 1;
    elements.btnNextFile.disabled = navInfo.total <= 1;
  } else {
    elements.previewCounter.textContent = '';
  }

  const streamUrl = getObjectStreamUrl(file.bucket, file.key, false);
  const downloadUrl = getObjectStreamUrl(file.bucket, file.key, true);
  const ext = getExtension(file.key);
  const isTimeMedia = file.category === 'video' || file.category === 'audio';
  elements.previewTimelineWrap?.classList.toggle('hidden', !isTimeMedia);

  if (file.category === 'video') {
    const posterUrl = getVideoThumbUrl(file.bucket, file.key, file.etag);
    elements.previewStage.innerHTML = `<video id="drawer-media-el" controls preload="metadata" poster="${escapeHtml(posterUrl)}" src="${escapeHtml(streamUrl)}"></video>`;
  } else if (file.category === 'image') {
    elements.previewStage.innerHTML = `<img src="${escapeHtml(streamUrl)}" alt="${escapeHtml(file.name)}" />`;
  } else if (file.category === 'audio') {
    elements.previewStage.innerHTML = `<audio id="drawer-media-el" controls preload="metadata" src="${escapeHtml(streamUrl)}"></audio>`;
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
        <p style="margin:4px 0 0;font-size:12px">${file.inspectableArchive ? 'Veja e extraia itens individuais no Inspetor abaixo.' : 'Use <strong>Baixar</strong> ou <strong>Compartilhar (/s/)</strong> abaixo.'}</p>
      </div>
    `;
  }

  const s3Uri = `s3://${file.bucket}/${file.key}`;
  const rcloneCmd = `rclone copyto "garage:${file.bucket}/${file.key}" "./${file.name}"`;

  elements.previewActions.innerHTML = `
    <a class="btn-primary-navy" href="${escapeHtml(downloadUrl)}" download="${escapeHtml(file.name)}" style="text-decoration:none">Baixar</a>
    <button
      class="btn-primary-cyan"
      style="width:auto;padding:8px 12px;font-size:13px"
      data-share-file-bucket="${escapeHtml(file.bucket)}"
      data-share-file-key="${escapeHtml(file.key)}"
      data-share-file-name="${escapeHtml(file.name)}"
      type="button"
    >
      Compartilhar (/s/)
    </button>
    ${
      file.publicUrl
        ? `<a class="btn-secondary full" href="${escapeHtml(file.publicUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">Abrir URL Pública ↗</a>`
        : ''
    }
    <button class="btn-secondary" data-copy-presign-bucket="${escapeHtml(file.bucket)}" data-copy-presign-key="${escapeHtml(file.key)}" type="button">Link S3 (24h)</button>
    <button class="btn-secondary" data-copy-text="${escapeHtml(s3Uri)}" data-copy-label="URI S3" type="button">Copiar URI S3</button>
    <button class="btn-secondary" data-copy-text="${escapeHtml(rcloneCmd)}" data-copy-label="Comando rclone" type="button">Copiar rclone</button>
    <button class="btn-secondary" data-move-bucket="${escapeHtml(file.bucket)}" data-move-key="${escapeHtml(file.key)}" type="button">Mover / Renomear</button>
    <button class="btn-danger-outline full" data-delete-bucket="${escapeHtml(file.bucket)}" data-delete-key="${escapeHtml(file.key)}" type="button">Excluir do S3</button>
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
