/**
 * Garage Drive — Tour Guiado Interativo (Spotlight sem dependências externas)
 * - Abre automaticamente no 1º acesso (localStorage)
 * - Pode ser reaberto a qualquer momento pelo botão "? Como usar" no topo ou via Cmd+K
 */

const TOUR_STORAGE_KEY = 'garage-drive:onboarding-seen-v1';

const TOUR_STEPS = [
  {
    selector: null,
    kicker: 'BEM-VINDO AO SEU DRIVE S3',
    title: 'O que é e para que serve esta plataforma?',
    body: `
      <p>Este é o seu <strong>Google Drive próprio sobre S3</strong>: um painel único para guardar, organizar, assistir e entregar vídeos, criativos, documentos e backups pesados sem limites de nuvens tradicionais.</p>
      <ul class="tour-bullets">
        <li><strong>Organização automática:</strong> reúne arquivos por <em>Projetos</em> mesmo quando estão em buckets diferentes;</li>
        <li><strong>Entregas profissionais:</strong> links curtos <code>/s/</code> com player e aprovação estilo <em>Frame.io</em>;</li>
        <li><strong>Economia de espaço no PC:</strong> envie pastas e backups grandes em segundo plano e inspecione sem precisar baixar tudo de volta.</li>
      </ul>
    `,
    placement: 'center',
  },
  {
    selector: '#sidebar',
    kicker: 'PASSO 1 DE 6 • NAVEGAÇÃO',
    title: 'Projetos Agrupados, Buckets e Links',
    body: `
      <p>Na barra esquerda você navega de três formas complementares:</p>
      <ul class="tour-bullets">
        <li><strong>Minhas Pastas &amp; Compartilhados comigo:</strong> seu espaço pessoal e as pastas que outras pessoas abriram para você (menu do avatar, embaixo, para senha e sair);</li>
        <li><strong>Projetos Agrupados (Tree):</strong> clique nas setas <code>▸</code> para expandir a árvore de pastas e subpastas de cada projeto (ou no botão <em>Árvore</em> para abrir todas);</li>
        <li><strong>Buckets S3:</strong> estrutura física real de cada bucket do armazenamento;</li>
        <li><strong>Links Compartilhados:</strong> veja quantos acessos cada link público teve e revogue quando quiser.</li>
      </ul>
    `,
    placement: 'right',
  },
  {
    selector: '#btn-open-upload',
    kicker: 'PASSO 2 DE 6 • UPLOAD TURBO',
    title: '3 jeitos de enviar arquivos, pastas e prints',
    body: `
      <p>Você nunca fica com a tela travada esperando um upload terminar:</p>
      <ul class="tour-bullets">
        <li><strong>Arraste pastas inteiras</strong> do seu computador direto para a janela (mantém todas as subpastas);</li>
        <li><strong>Clique em Novo Upload</strong> para escolher o bucket/pasta (arquivos grandes sobem em blocos de 20 MB no canto inferior direito);</li>
        <li><strong>Atalho ⌘V (Ctrl+V):</strong> tirou um print da tela? Aperte <code>⌘V</code> aqui para enviar e já copiar o link curto automaticamente!</li>
      </ul>
    `,
    placement: 'right',
  },
  {
    selector: '.topbar-left',
    kicker: 'PASSO 3 DE 6 • ENCONTRAR TUDO EM 2 SEGUNDOS',
    title: 'Busca Global e Spotlight (⌘K)',
    body: `
      <p>Digite na busca para filtrar qualquer arquivo em tempo real, ou aperte <strong><code>⌘K</code></strong> (<code>Ctrl+K</code>) para abrir o <strong>Spotlight</strong> e pular direto para qualquer pasta, projeto ou ação usando apenas o teclado.</p>
    `,
    placement: 'bottom',
  },
  {
    selector: '.toolbar',
    kicker: 'PASSO 4 DE 6 • FILTROS & APROVAÇÃO',
    title: 'Filtre por formato, status de revisão e visualização',
    body: `
      <p>Use as pílulas para ver só <strong>Vídeos</strong> (com capas geradas automaticamente), <strong>Imagens</strong> ou <strong>Backups</strong>.</p>
      <p>No seletor <strong>Revisão</strong>, filtre em 1 clique o que já está <strong>✓ Aprovado</strong> ou o que tem <strong>🛠️ Ajuste pendente</strong>.</p>
    `,
    placement: 'bottom',
  },
  {
    selector: '#btn-new-drop-link',
    kicker: 'PASSO 5 DE 6 • COMPARTILHAR & RECEBER',
    title: 'Links curtos /s/ e Recebimento de Terceiros',
    body: `
      <p>Precisa mandar vídeos para um cliente/sócio aprovar sem passar sua senha? Use <strong>Compartilhar (/s/)</strong> em qualquer arquivo, pasta ou seleção em lote.</p>
      <p>Precisa que alguém te mande arquivos pesados? Clique aqui em <strong>Receber Arquivos</strong> para gerar um link seguro de upload direto para uma pasta sua.</p>
    `,
    placement: 'bottom',
  },
  {
    selector: null,
    kicker: 'PASSO 6 DE 6 • PRODUTIVIDADE MÁXIMA',
    title: 'Lote, Review no Segundo Exato & Backups',
    body: `
      <ul class="tour-bullets">
        <li><strong>Seleção em lote:</strong> marque vários arquivos (<code>Shift+Clique</code> ou <code>⌘A</code>) para baixar tudo em <code>.zip</code>, mover ou excluir de uma vez;</li>
        <li><strong>Review estilo Frame.io:</strong> clique num vídeo, use as setas <code>←</code>/<code>→</code> para revisar em sequência, comente no <strong>segundo exato</strong> e clique em <strong>Briefing IA</strong> para copiar todos os ajustes prontos;</li>
        <li><strong>Inspetor de Backups:</strong> clique em qualquer <code>.zip</code> ou <code>.tar.zst</code> para extrair 1 arquivo específico sem baixar gigabytes!</li>
      </ul>
    `,
    placement: 'center',
  },
];

let currentStepIdx = 0;
let overlayRoot = null;
let onOpenQuickGuideCallback = null;

function ensureTourDom() {
  if (overlayRoot) return overlayRoot;

  overlayRoot = document.createElement('div');
  overlayRoot.id = 'tour-root';
  overlayRoot.className = 'tour-root hidden';
  overlayRoot.setAttribute('role', 'dialog');
  overlayRoot.setAttribute('aria-modal', 'true');
  overlayRoot.setAttribute('aria-label', 'Tour guiado de boas-vindas');

  overlayRoot.innerHTML = `
    <div class="tour-blocker" id="tour-blocker"></div>
    <div class="tour-spotlight" id="tour-spotlight"></div>
    <div class="tour-popover" id="tour-popover">
      <div class="tour-popover-top">
        <span class="tour-kicker" id="tour-kicker"></span>
        <button type="button" class="tour-skip-btn" id="tour-btn-close" title="Fechar tour (Esc)">Pular ×</button>
      </div>
      <h3 class="tour-title" id="tour-title"></h3>
      <div class="tour-body" id="tour-body"></div>
      <div class="tour-dots" id="tour-dots"></div>
      <div class="tour-footer">
        <button type="button" class="text-btn" id="tour-btn-guide">Ver Guia &amp; Atalhos</button>
        <div class="tour-nav-btns">
          <button type="button" class="btn-secondary" id="tour-btn-prev">← Anterior</button>
          <button type="button" class="btn-primary-cyan" id="tour-btn-next" style="width:auto">Próximo →</button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlayRoot);

  overlayRoot.querySelector('#tour-btn-close').addEventListener('click', () => stopGuidedTour(true));
  overlayRoot.querySelector('#tour-blocker').addEventListener('click', () => stopGuidedTour(true));
  overlayRoot.querySelector('#tour-btn-prev').addEventListener('click', () => goToStep(currentStepIdx - 1));
  overlayRoot.querySelector('#tour-btn-next').addEventListener('click', () => {
    if (currentStepIdx >= TOUR_STEPS.length - 1) {
      stopGuidedTour(true);
    } else {
      goToStep(currentStepIdx + 1);
    }
  });
  overlayRoot.querySelector('#tour-btn-guide').addEventListener('click', () => {
    stopGuidedTour(true);
    if (typeof onOpenQuickGuideCallback === 'function') onOpenQuickGuideCallback();
  });

  overlayRoot.querySelector('#tour-dots').addEventListener('click', (e) => {
    const dot = e.target.closest('[data-tour-dot]');
    if (dot) goToStep(Number(dot.dataset.tourDot));
  });

  window.addEventListener('resize', () => {
    if (!overlayRoot.classList.contains('hidden')) positionCurrentStep();
  });

  document.addEventListener('keydown', (e) => {
    if (!overlayRoot || overlayRoot.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      stopGuidedTour(true);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      if (currentStepIdx < TOUR_STEPS.length - 1) goToStep(currentStepIdx + 1);
      else stopGuidedTour(true);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      if (currentStepIdx > 0) goToStep(currentStepIdx - 1);
    }
  }, true);

  return overlayRoot;
}

function positionCurrentStep() {
  const step = TOUR_STEPS[currentStepIdx];
  const spotlight = overlayRoot.querySelector('#tour-spotlight');
  const popover = overlayRoot.querySelector('#tour-popover');

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const target = step.selector ? document.querySelector(step.selector) : null;
  const targetRect = target ? target.getBoundingClientRect() : null;
  const isTargetVisible = targetRect && targetRect.width > 0 && targetRect.height > 0 && vw > 860;

  if (!isTargetVisible) {
    // Modo centralizado (boas-vindas, encerramento ou tela mobile)
    spotlight.style.opacity = '1';
    spotlight.style.top = `${vh / 2}px`;
    spotlight.style.left = `${vw / 2}px`;
    spotlight.style.width = '0px';
    spotlight.style.height = '0px';
    spotlight.classList.add('centered');

    popover.style.top = '50%';
    popover.style.left = '50%';
    popover.style.transform = 'translate(-50%, -50%)';
    return;
  }

  spotlight.classList.remove('centered');
  const pad = 8;
  const sTop = Math.max(4, targetRect.top - pad);
  const sLeft = Math.max(4, targetRect.left - pad);
  const sWidth = Math.min(vw - sLeft - 4, targetRect.width + pad * 2);
  const sHeight = Math.min(vh - sTop - 4, targetRect.height + pad * 2);

  spotlight.style.opacity = '1';
  spotlight.style.top = `${sTop}px`;
  spotlight.style.left = `${sLeft}px`;
  spotlight.style.width = `${sWidth}px`;
  spotlight.style.height = `${sHeight}px`;

  popover.style.transform = 'none';
  const popRect = popover.getBoundingClientRect();
  const pw = popRect.width || 400;
  const ph = popRect.height || 260;
  const margin = 16;

  let top = sTop;
  let left = sLeft;

  if (step.placement === 'right' && sLeft + sWidth + margin + pw <= vw - 12) {
    left = sLeft + sWidth + margin;
    top = Math.min(Math.max(16, sTop), vh - ph - 16);
  } else if (step.placement === 'bottom' || sTop + sHeight + margin + ph <= vh - 12) {
    top = Math.min(vh - ph - 16, sTop + sHeight + margin);
    left = Math.min(Math.max(16, sLeft), vw - pw - 16);
  } else {
    top = Math.max(16, sTop - ph - margin);
    left = Math.min(Math.max(16, sLeft), vw - pw - 16);
  }

  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
}

function goToStep(idx) {
  currentStepIdx = Math.max(0, Math.min(TOUR_STEPS.length - 1, idx));
  const step = TOUR_STEPS[currentStepIdx];

  overlayRoot.querySelector('#tour-kicker').textContent = step.kicker;
  overlayRoot.querySelector('#tour-title').textContent = step.title;
  overlayRoot.querySelector('#tour-body').innerHTML = step.body;

  const prevBtn = overlayRoot.querySelector('#tour-btn-prev');
  const nextBtn = overlayRoot.querySelector('#tour-btn-next');
  prevBtn.classList.toggle('hidden', currentStepIdx === 0);

  if (currentStepIdx === 0) {
    nextBtn.textContent = 'Começar Tour →';
  } else if (currentStepIdx === TOUR_STEPS.length - 1) {
    nextBtn.textContent = 'Concluir e Usar!';
  } else {
    nextBtn.textContent = 'Próximo →';
  }

  overlayRoot.querySelector('#tour-dots').innerHTML = TOUR_STEPS.map(
    (_, i) => `<button type="button" class="tour-dot${i === currentStepIdx ? ' active' : ''}" data-tour-dot="${i}" aria-label="Ir para passo ${i + 1}"></button>`
  ).join('');

  requestAnimationFrame(positionCurrentStep);
}

export function startGuidedTour({ onOpenQuickGuide } = {}) {
  if (onOpenQuickGuide) onOpenQuickGuideCallback = onOpenQuickGuide;
  ensureTourDom();
  overlayRoot.classList.remove('hidden');
  goToStep(0);
}

export function stopGuidedTour(markSeen = true) {
  if (markSeen) {
    try {
      localStorage.setItem(TOUR_STORAGE_KEY, '1');
    } catch {}
  }
  if (overlayRoot) {
    overlayRoot.classList.add('hidden');
  }
}

export function maybeAutoStartTour({ onOpenQuickGuide } = {}) {
  try {
    if (localStorage.getItem(TOUR_STORAGE_KEY) === '1') return;
  } catch {
    return;
  }
  setTimeout(() => {
    // Não abre por cima caso algum outro modal já esteja visível
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
    startGuidedTour({ onOpenQuickGuide });
  }, 550);
}
