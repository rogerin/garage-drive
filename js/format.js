/**
 * Formatação pt-BR (vírgula decimal, tabular-nums, timestamps de mídia, selos de review e ícones SVG)
 */

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const val = n / 1024 ** exp;
  const formatted =
    exp === 0
      ? String(Math.round(val))
      : val.toLocaleString('pt-BR', { minimumFractionDigits: val < 10 ? 2 : 1, maximumFractionDigits: val < 10 ? 2 : 1 });
  return `${formatted} ${units[exp]}`;
}

export function formatNumber(n) {
  return (Number(n) || 0).toLocaleString('pt-BR');
}

export function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRelativeDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return 'agora';
  if (diffSec < 3600) return `há ${Math.floor(diffSec / 60)} min`;
  if (diffSec < 86400) return `há ${Math.floor(diffSec / 3600)} h`;
  if (diffSec < 7 * 86400) return `há ${Math.floor(diffSec / 86400)} d`;
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function formatMediaTimestamp(sec) {
  if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return '';
  const total = Math.max(0, Math.floor(Number(sec)));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const REVIEW_STATUS_META = {
  approved: { label: 'Aprovado', short: '✓ Aprovado', pillClass: 'status-success', badgeClass: 'rev-badge-approved' },
  changes: { label: 'Pedir Ajuste', short: 'Ajustar', pillClass: 'status-error', badgeClass: 'rev-badge-changes' },
  pending: { label: 'Em Revisão', short: 'Em Revisão', pillClass: 'status-attention', badgeClass: 'rev-badge-pending' },
  none: { label: 'Sem avaliação', short: '', pillClass: 'status-info', badgeClass: '' },
};

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function getExtension(key) {
  const base = String(key || '').split('/').pop() || '';
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : '';
}

export const CATEGORY_LABELS = {
  video: 'Vídeo',
  image: 'Imagem',
  audio: 'Áudio',
  document: 'Documento',
  backup: 'Backup',
  code: 'Código / Texto',
  other: 'Arquivo',
};

export function categoryIconSvg(category, size = 20) {
  const attrs = `width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"`;
  switch (category) {
    case 'video':
      return `<svg ${attrs}><rect x="2" y="4" width="15" height="16" rx="2"/><polygon points="23 7 17 12 23 17 23 7"/></svg>`;
    case 'image':
      return `<svg ${attrs}><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
    case 'audio':
      return `<svg ${attrs}><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
    case 'document':
      return `<svg ${attrs}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;
    case 'backup':
      return `<svg ${attrs}><path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>`;
    case 'code':
      return `<svg ${attrs}><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
    default:
      return `<svg ${attrs}><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>`;
  }
}

export function folderIconSvg(size = 20) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4.6a2 2 0 0 1 1.4.58l1.42 1.42H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z"/></svg>`;
}

export function starIconSvg(filled = false, size = 14) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
}
