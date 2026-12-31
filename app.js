/**
 * PDF Smart Fill — Interactive Application Controller
 * - Renders original PDF at sharp DPI with PDF.js
 * - Scans empty fields using PDFSmartScanner
 * - Provides live bold preview, drag/resize, arrow-key nudge, signature pad
 * - Exports PDF using pdf-lib WITHOUT altering original PDF vector layout
 */

(function () {
  'use strict';

  // Configure PDF.js worker locally (100% offline-safe)
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

  const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

  const SOURCE_LABELS = {
    acroform: { text: 'Formulaire', cls: 'src-acroform' },
    pattern: { text: 'Blanc', cls: 'src-pattern' },
    line: { text: 'Ligne', cls: 'src-line' },
    box: { text: 'Case', cls: 'src-box' },
    label: { text: 'Libellé', cls: 'src-label' },
    manual: { text: 'Manuel', cls: 'src-manual' },
    existing: { text: 'Existant', cls: 'src-existing' },
    subtitle: { text: 'Sous-titre', cls: 'src-subtitle' },
  };

  function isExistingItem(f) {
    return f && (f.source === 'existing' || f.source === 'subtitle');
  }

  // App state
  const state = {
    originalBytes: null, // Untouched Uint8Array copy of source PDF
    fileName: '',
    fileSize: 0,
    pdfDoc: null, // PDF.js document
    pages: [], // [{ pageNum, width, height, shellEl, canvasEl, overlayEl, renderTask }]
    fields: [],
    activeFieldId: null,
    mode: 'select', // 'select' | 'text' | 'checkbox' | 'signature'
    editExistingMode: false, // Show & unlock all already-printed PDF texts & subtitles
    filter: 'fields', // 'fields' | 'empty' | 'filled' | 'existing' | 'subtitle'
    search: '',
    zoom: 1.15,
    globalBold: true,
    fontFamily: 'helvetica', // 'helvetica' | 'times' | 'courier'
    inkColor: '#000000',
    flatten: true,
    sensitivity: 'normal',
    pendingSigTargetId: null, // If signing an existing signature field
    pendingSigDataUrl: null,
    sigMode: 'draw',
    sigColor: '#0b2545',
    sigUploadRawDataUrl: null,
  };

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const el = {
    welcomeView: $('welcomeView'),
    workspaceView: $('workspaceView'),
    fileBadge: $('fileBadge'),
    fileNameLabel: $('fileNameLabel'),
    pageCountPill: $('pageCountPill'),
    workspaceHeaderActions: $('workspaceHeaderActions'),
    dropzone: $('dropzone'),
    fileInput: $('fileInput'),
    draftInput: $('draftInput'),
    sigImageInput: $('sigImageInput'),
    btnPickPdf: $('btnPickPdf'),
    btnLoadSample: $('btnLoadSample'),
    btnNewPdf: $('btnNewPdf'),
    btnSaveDraft: $('btnSaveDraft'),
    btnLoadDraft: $('btnLoadDraft'),
    btnClearValues: $('btnClearValues'),
    btnExportHeader: $('btnExportHeader'),
    btnExportSidebar: $('btnExportSidebar'),
    btnTheme: $('btnTheme'),
    iconMoon: $('iconMoon'),
    iconSun: $('iconSun'),
    btnGlobalBold: $('btnGlobalBold'),
    btnEditExisting: $('btnEditExisting'),
    selFontFamily: $('selFontFamily'),
    chkFlatten: $('chkFlatten'),
    selSensitivity: $('selSensitivity'),
    btnRescan: $('btnRescan'),
    btnZoomOut: $('btnZoomOut'),
    btnZoomIn: $('btnZoomIn'),
    btnZoomFit: $('btnZoomFit'),
    zoomLabel: $('zoomLabel'),
    modeBanner: $('modeBanner'),
    modeBannerText: $('modeBannerText'),
    btnCancelMode: $('btnCancelMode'),
    progressText: $('progressText'),
    progressFill: $('progressFill'),
    scanStats: $('scanStats'),
    fieldSearch: $('fieldSearch'),
    fieldsList: $('fieldsList'),
    viewerContainer: $('viewerContainer'),
    pagesWrapper: $('pagesWrapper'),
    loadingOverlay: $('loadingOverlay'),
    loadingTitle: $('loadingTitle'),
    loadingSub: $('loadingSub'),
    sigModal: $('sigModal'),
    sigCanvas: $('sigCanvas'),
    sigTabDraw: $('sigTabDraw'),
    sigTabUpload: $('sigTabUpload'),
    sigDrawPane: $('sigDrawPane'),
    sigUploadPane: $('sigUploadPane'),
    btnSigClear: $('btnSigClear'),
    btnSigPickImage: $('btnSigPickImage'),
    chkRemoveWhiteBg: $('chkRemoveWhiteBg'),
    sigUploadPreview: $('sigUploadPreview'),
    sigPreviewImg: $('sigPreviewImg'),
    btnSigConfirm: $('btnSigConfirm'),
    toastContainer: $('toastContainer'),
  };

  // ============ Utilities ============
  function showToast(msg, type = 'info', duration = 3200) {
    const t = document.createElement('div');
    t.className = `toast ${type}`;
    t.textContent = msg;
    el.toastContainer.appendChild(t);
    setTimeout(() => {
      t.style.opacity = '0';
      t.style.transform = 'translateY(8px)';
      t.style.transition = 'all 0.2s ease';
      setTimeout(() => t.remove(), 220);
    }, duration);
  }

  function showLoading(title, sub = '') {
    el.loadingTitle.textContent = title;
    el.loadingSub.textContent = sub;
    el.loadingOverlay.classList.remove('hidden');
  }

  function hideLoading() {
    el.loadingOverlay.classList.add('hidden');
  }

  function isFieldFilled(f) {
    if (isExistingItem(f)) return !!(f.modified || f.deleted);
    if (f.type === 'checkbox') return !!f.checked;
    if (f.type === 'signature') return !!f.sigDataUrl;
    return typeof f.value === 'string' && f.value.trim().length > 0;
  }

  function markExistingModified(f) {
    if (!isExistingItem(f)) return;
    const moved = Math.abs(f.x - f.origX) > 0.3 || Math.abs(f.y - f.origY) > 0.3;
    const textChanged = f.value !== f.origValue;
    const styleChanged =
      f.bold !== f.origBold ||
      Math.abs((f.fontSize || f.origFontSize) - f.origFontSize) > 0.2 ||
      (f.color || f.origColor).toLowerCase() !== (f.origColor || '#000000').toLowerCase() ||
      (f.fontFamily || f.origFontFamily) !== f.origFontFamily;
    f.modified = moved || textChanged || styleChanged;
  }

  function resetExistingItem(f) {
    if (!isExistingItem(f)) return;
    f.x = f.origX;
    f.y = f.origY;
    f.w = f.origW;
    f.h = f.origH;
    f.value = f.origValue;
    f.fontSize = f.origFontSize;
    f.bold = f.origBold;
    f.color = f.origColor;
    f.fontFamily = f.origFontFamily;
    f.modified = false;
    f.deleted = false;
  }

  function draftStorageKey() {
    return `pdf_smart_fill_draft::${state.fileName}::${state.fileSize}`;
  }

  let saveDraftTimer = null;
  function scheduleAutoSave() {
    clearTimeout(saveDraftTimer);
    saveDraftTimer = setTimeout(() => {
      if (!state.fileName) return;
      try {
        const payload = {
          fileName: state.fileName,
          fileSize: state.fileSize,
          savedAt: new Date().toISOString(),
          fields: state.fields,
          prefs: {
            globalBold: state.globalBold,
            fontFamily: state.fontFamily,
            inkColor: state.inkColor,
            flatten: state.flatten,
          },
        };
        localStorage.setItem(draftStorageKey(), JSON.stringify(payload));
      } catch {
        // Ignore quota errors (e.g. huge signature PNG)
      }
    }, 350);
  }

  function hexToRgbNorm(hex) {
    const clean = (hex || '#000000').replace('#', '');
    const n = parseInt(clean.length === 3 ? clean.replace(/(.)/g, '$1$1') : clean, 16);
    return {
      r: ((n >> 16) & 255) / 255,
      g: ((n >> 8) & 255) / 255,
      b: (n & 255) / 255,
    };
  }

  function sanitizeForWinAnsi(text) {
    if (!text) return '';
    return text
      .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
      .replace(/[\u00A0\u202F\u2007\u2009\u200A\u200B]/g, ' ')
      .replace(/\u2026/g, '...')
      .replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, '-')
      .replace(/\r/g, '')
      .replace(/[^\x09\x0A\x20-\x7E\xA0-\xFF€ŒœŠšŽžŸƒ„†‡ˆ‰‹›™•–—]/g, '?');
  }

  function cssFontFamily(fam) {
    if (fam === 'times') return '"Times New Roman", Times, Georgia, serif';
    if (fam === 'courier') return '"Courier New", Courier, monospace';
    return 'Helvetica, Arial, "Segoe UI", sans-serif';
  }

  // ============ Theme ============
  function initTheme() {
    const saved = localStorage.getItem('pdf_smart_fill_theme') || 'light';
    applyTheme(saved);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    el.iconMoon.classList.toggle('hidden', theme === 'dark');
    el.iconSun.classList.toggle('hidden', theme !== 'dark');
    localStorage.setItem('pdf_smart_fill_theme', theme);
  }

  // ============ Load & Scan PDF ============
  async function loadPdfFromBytes(arrayBuffer, fileName) {
    try {
      showLoading('Chargement du PDF...', 'Préparation des pages');
      // Keep untouched immutable copy for export
      state.originalBytes = new Uint8Array(arrayBuffer.slice(0));
      state.fileName = fileName || 'document.pdf';
      state.fileSize = state.originalBytes.byteLength;
      state.activeFieldId = null;

      // PDF.js sometimes detaches the buffer passed to it, so give it a clone
      const loadingTask = pdfjsLib.getDocument({ data: state.originalBytes.slice(0) });
      state.pdfDoc = await loadingTask.promise;

      // Switch view
      el.welcomeView.classList.add('hidden');
      el.workspaceView.classList.remove('hidden');
      el.fileBadge.classList.remove('hidden');
      el.workspaceHeaderActions.classList.remove('hidden');
      el.fileNameLabel.textContent = state.fileName;
      el.pageCountPill.textContent = `${state.pdfDoc.numPages} p.`;

      // Prepare page shells
      el.pagesWrapper.innerHTML = '';
      state.pages = [];
      for (let p = 1; p <= state.pdfDoc.numPages; p++) {
        const page = await state.pdfDoc.getPage(p);
        const vp = page.getViewport({ scale: 1 });
        const shell = document.createElement('div');
        shell.className = 'pdf-page-shell';
        shell.dataset.page = String(p);

        const lbl = document.createElement('div');
        lbl.className = 'pdf-page-label';
        lbl.textContent = `Page ${p} / ${state.pdfDoc.numPages}`;

        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-canvas';

        const overlay = document.createElement('div');
        overlay.className = 'overlay-layer';

        shell.appendChild(lbl);
        shell.appendChild(canvas);
        shell.appendChild(overlay);
        el.pagesWrapper.appendChild(shell);

        shell.addEventListener('click', (e) => onPageClick(e, p));

        state.pages.push({
          pageNum: p,
          page,
          width: vp.width,
          height: vp.height,
          shellEl: shell,
          canvasEl: canvas,
          overlayEl: overlay,
          renderTask: null,
        });
      }

      // Compute smart fit zoom for initial render
      computeFitZoom(false);
      await renderAllPages();

      // Run scanner
      await runScanner(false);

      // Check for saved draft
      const savedRaw = localStorage.getItem(draftStorageKey());
      if (savedRaw) {
        try {
          const draft = JSON.parse(savedRaw);
          const hasAny = Array.isArray(draft.fields) && draft.fields.some(isFieldFilled);
          if (hasAny && confirm('Un brouillon sauvegardé existe pour ce PDF. Voulez-vous restaurer vos saisies ?')) {
            state.fields = draft.fields;
            if (draft.prefs) {
              state.globalBold = draft.prefs.globalBold ?? true;
              state.fontFamily = draft.prefs.fontFamily || 'helvetica';
              state.inkColor = draft.prefs.inkColor || '#000000';
              state.flatten = draft.prefs.flatten ?? true;
              syncStyleControlsUI();
            }
            refreshUI();
            showToast('Brouillon restauré avec succès', 'success');
          }
        } catch {
          // ignore malformed draft
        }
      }
    } catch (err) {
      console.error(err);
      showToast(`Erreur de lecture PDF : ${err.message || err}`, 'error', 5000);
    } finally {
      hideLoading();
    }
  }

  async function runScanner(preserveManualAndValues = true) {
    if (!state.pdfDoc) return;
    showLoading('Scan automatique du PDF...', 'Détection des champs vides, lignes et cases');

    const prevManual = preserveManualAndValues ? state.fields.filter((f) => f.source === 'manual') : [];
    const prevModifiedExisting = preserveManualAndValues
      ? state.fields.filter((f) => isExistingItem(f) && (f.modified || f.deleted))
      : [];
    const prevByKey = new Map();
    if (preserveManualAndValues) {
      for (const f of state.fields) {
        if (!isExistingItem(f) && isFieldFilled(f)) {
          prevByKey.set(`${f.page}:${Math.round(f.x / 6)}:${Math.round(f.y / 6)}`, f);
        }
      }
    }

    const detected = [];
    const existingList = [];
    let hasAnyText = false;
    try {
      for (const pInfo of state.pages) {
        el.loadingSub.textContent = `Analyse de la page ${pInfo.pageNum} / ${state.pages.length}...`;
        const res = await PDFSmartScanner.scanPage(pInfo.page, pInfo.pageNum, state.sensitivity);
        if (res.hasTextLayer) hasAnyText = true;
        for (const f of res.fields) {
          // Apply current global bold/color/font defaults
          f.bold = state.globalBold;
          f.color = state.inkColor;
          f.fontFamily = state.fontFamily;
          // Restore matching filled value on re-scan
          const match = prevByKey.get(`${f.page}:${Math.round(f.x / 6)}:${Math.round(f.y / 6)}`);
          if (match) {
            f.value = match.value;
            f.checked = match.checked;
            f.sigDataUrl = match.sigDataUrl;
          }
          detected.push(f);
        }
        // Attach editable existing texts & subtitles
        for (const ex of res.existingTexts || []) {
          const prevMod = prevModifiedExisting.find(
            (m) => m.page === ex.page && Math.abs(m.origX - ex.origX) < 3 && Math.abs(m.origY - ex.origY) < 3
          );
          existingList.push(prevMod || ex);
        }
      }

      state.fields = [...detected, ...prevManual, ...existingList].sort((a, b) => {
        if (a.page !== b.page) return a.page - b.page;
        if (Math.abs(a.y - b.y) > 7) return a.y - b.y;
        return a.x - b.x;
      });

      refreshUI();

      if (detected.length === 0) {
        showToast(
          hasAnyText
            ? `Aucun champ vide détecté. ${existingList.length} texte(s)/sous-titre(s) éditable(s) prêts via "Modifier texte PDF".`
            : 'PDF scanné détecté : utilisez "Sensible" ou cliquez sur "+ Texte" pour remplir.',
          'warn',
          5000
        );
      } else {
        showToast(`${detected.length} champ${detected.length > 1 ? 's' : ''} vide${detected.length > 1 ? 's' : ''} + ${existingList.length} texte${existingList.length > 1 ? 's' : ''} existant${existingList.length > 1 ? 's' : ''} détectés !`, 'success');
      }
    } catch (err) {
      console.error(err);
      showToast(`Erreur pendant le scan : ${err.message}`, 'error', 4500);
    } finally {
      hideLoading();
    }
  }

  // ============ Render PDF Pages ============
  function computeFitZoom(shouldRender = true) {
    if (state.pages.length === 0) return;
    const availW = Math.max(360, el.viewerContainer.clientWidth - 64);
    const maxPageW = Math.max(...state.pages.map((p) => p.width));
    const z = Math.min(2.0, Math.max(0.5, availW / maxPageW));
    state.zoom = Math.round(z * 100) / 100;
    el.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
    if (shouldRender) renderAllPages();
  }

  async function renderAllPages() {
    el.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    for (const pInfo of state.pages) {
      if (pInfo.renderTask) {
        try { pInfo.renderTask.cancel(); } catch {}
      }
      const cssW = pInfo.width * state.zoom;
      const cssH = pInfo.height * state.zoom;
      pInfo.shellEl.style.width = `${cssW}px`;
      pInfo.shellEl.style.height = `${cssH}px`;

      const vp = pInfo.page.getViewport({ scale: state.zoom * dpr });
      pInfo.canvasEl.width = Math.floor(vp.width);
      pInfo.canvasEl.height = Math.floor(vp.height);
      pInfo.canvasEl.style.width = `${cssW}px`;
      pInfo.canvasEl.style.height = `${cssH}px`;

      const ctx = pInfo.canvasEl.getContext('2d');
      pInfo.renderTask = pInfo.page.render({ canvasContext: ctx, viewport: vp });
      try {
        await pInfo.renderTask.promise;
      } catch (e) {
        if (e && e.name !== 'RenderingCancelledException') console.warn(e);
      }
    }
    renderOverlays();
  }

  // ============ Overlays Rendering + Drag/Resize ============
  function renderOverlays() {
    for (const pInfo of state.pages) {
      pInfo.overlayEl.innerHTML = '';
      pInfo.shellEl.classList.toggle('crosshair', state.mode !== 'select');
    }

    const z = state.zoom;
    const showAllExisting =
      state.editExistingMode || state.filter === 'existing' || state.filter === 'subtitle';

    for (const f of state.fields) {
      const pInfo = state.pages.find((p) => p.pageNum === f.page);
      if (!pInfo) continue;

      const isEx = isExistingItem(f);

      // Hide untouched existing texts/subtitles during normal fill mode so canvas stays clean
      if (isEx && !showAllExisting && !f.modified && !f.deleted) {
        continue;
      }

      // Draw seamless background patch at original position when an existing text/subtitle is moved, edited, or deleted
      if (isEx && (f.modified || f.deleted)) {
        const patch = document.createElement('div');
        patch.className = 'orig-patch';
        patch.style.left = `${(f.origX - 0.8) * z}px`;
        patch.style.top = `${(f.origY - 0.8) * z}px`;
        patch.style.width = `${(f.origW + 1.6) * z}px`;
        patch.style.height = `${(f.origH + 1.6) * z}px`;
        patch.style.background = f.bgColor || '#ffffff';
        pInfo.overlayEl.appendChild(patch);
      }

      const ov = document.createElement('div');
      ov.className = 'field-overlay';
      ov.dataset.id = f.id;
      if (isEx) {
        ov.classList.add(f.source === 'subtitle' ? 'subtitle-ov' : 'existing-ov');
        if (f.modified) ov.classList.add('modified-ov');
        if (f.deleted) ov.classList.add('deleted-ov');
      } else if (isFieldFilled(f)) {
        ov.classList.add('filled');
      }
      if (f.id === state.activeFieldId) ov.classList.add('active');
      if (f.type === 'checkbox') ov.classList.add('checkbox-ov');

      ov.style.left = `${f.x * z}px`;
      ov.style.top = `${f.y * z}px`;
      ov.style.width = `${f.w * z}px`;
      ov.style.height = `${f.h * z}px`;

      // Tiny label tag on hover/active
      const tag = document.createElement('div');
      tag.className = 'overlay-tag';
      tag.textContent = isEx ? (f.source === 'subtitle' ? `Sous-titre : ${f.value}` : `Texte : ${f.value}`) : (f.label || 'Champ');
      ov.appendChild(tag);

      if (f.type === 'checkbox') {
        if (f.checked) {
          const ns = 'http://www.w3.org/2000/svg';
          const svg = document.createElementNS(ns, 'svg');
          svg.setAttribute('viewBox', '0 0 24 24');
          svg.setAttribute('class', 'overlay-check-svg');
          const path = document.createElementNS(ns, 'path');
          path.setAttribute('d', 'M4 12.5 L9.5 18 L20 6');
          path.setAttribute('fill', 'none');
          path.setAttribute('stroke', f.color || state.inkColor);
          path.setAttribute('stroke-width', '3.5');
          path.setAttribute('stroke-linecap', 'round');
          path.setAttribute('stroke-linejoin', 'round');
          svg.appendChild(path);
          ov.appendChild(svg);
        }
        ov.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.mode !== 'select') return;
          f.checked = !f.checked;
          selectField(f.id, true);
          scheduleAutoSave();
          refreshUI();
        });
      } else if (f.type === 'signature') {
        if (f.sigDataUrl) {
          const img = document.createElement('img');
          img.src = f.sigDataUrl;
          img.className = 'overlay-sig-img';
          img.alt = f.label;
          ov.appendChild(img);
        } else {
          const txt = document.createElement('div');
          txt.className = 'overlay-text';
          txt.style.justifyContent = 'center';
          txt.style.alignItems = 'center';
          txt.style.fontSize = `${Math.max(8, 9.5 * z)}px`;
          txt.style.color = '#1d4ed8';
          txt.style.fontWeight = '700';
          txt.textContent = '✍ Cliquer pour signer';
          ov.appendChild(txt);
        }
        ov.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          openSignatureModal(f.id);
        });
      } else if (f.value && (!isEx || (f.modified && !f.deleted))) {
        const txt = document.createElement('div');
        txt.className = 'overlay-text';
        if (f.type === 'textarea' || f.value.includes('\n')) txt.classList.add('multiline');
        if (ARABIC_RE.test(f.value)) txt.classList.add('rtl');
        const fs = (f.fontSize || 10.5) * z;
        txt.style.fontSize = `${fs}px`;
        txt.style.fontWeight = (f.bold ?? state.globalBold) ? '700' : '400';
        txt.style.fontFamily = ARABIC_RE.test(f.value) ? '"Segoe UI", Tahoma, Arial, sans-serif' : cssFontFamily(f.fontFamily || state.fontFamily);
        txt.style.color = f.color || state.inkColor;
        txt.textContent = f.value;
        ov.appendChild(txt);
      }

      // Click to select & focus sidebar input
      ov.addEventListener('pointerdown', (e) => startDragOrSelect(e, f, ov, 'move'));
      ov.addEventListener('click', (e) => e.stopPropagation());

      // Resize handle (not on checkboxes)
      if (f.type !== 'checkbox') {
        const rh = document.createElement('div');
        rh.className = 'resize-handle';
        rh.addEventListener('pointerdown', (e) => startDragOrSelect(e, f, ov, 'resize'));
        ov.appendChild(rh);
      }

      pInfo.overlayEl.appendChild(ov);
    }
  }

  function startDragOrSelect(e, field, ovEl, action) {
    if (e.button !== 0 || state.mode !== 'select') return;
    e.stopPropagation();

    const startX = e.clientX;
    const startY = e.clientY;
    const origX = field.x;
    const origY = field.y;
    const origW = field.w;
    const origH = field.h;
    const z = state.zoom;
    let moved = false;

    const onMove = (ev) => {
      const dx = (ev.clientX - startX) / z;
      const dy = (ev.clientY - startY) / z;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
      if (!moved) return;

      const pInfo = state.pages.find((p) => p.pageNum === field.page);
      if (action === 'move') {
        field.x = Math.max(0, Math.min((pInfo?.width || 600) - field.w, origX + dx));
        field.y = Math.max(0, Math.min((pInfo?.height || 800) - field.h, origY + dy));
        ovEl.style.left = `${field.x * z}px`;
        ovEl.style.top = `${field.y * z}px`;
      } else {
        field.w = Math.max(20, Math.min((pInfo?.width || 600) - field.x, origW + dx));
        field.h = Math.max(10, Math.min((pInfo?.height || 800) - field.y, origH + dy));
        ovEl.style.width = `${field.w * z}px`;
        ovEl.style.height = `${field.h * z}px`;
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) {
        if (isExistingItem(field)) {
          markExistingModified(field);
          refreshUI();
        }
        scheduleAutoSave();
      } else if (field.type !== 'checkbox') {
        if (isExistingItem(field) && state.filter !== field.source) {
          // Jump sidebar tab to the item's group so the user can edit it immediately
          state.filter = field.source;
          document.querySelectorAll('.tab-btn[data-filter]').forEach((t) => {
            t.classList.toggle('active', t.dataset.filter === state.filter);
          });
          renderFieldsList();
        }
        selectField(field.id, true);
      }
    };

    if (state.activeFieldId !== field.id) {
      state.activeFieldId = field.id;
      document.querySelectorAll('.field-overlay').forEach((node) => {
        node.classList.toggle('active', node.dataset.id === field.id);
      });
    }

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function onPageClick(e, pageNum) {
    if (state.mode === 'select') {
      state.activeFieldId = null;
      document.querySelectorAll('.field-overlay.active, .field-card.active').forEach((n) => n.classList.remove('active'));
      return;
    }

    const pInfo = state.pages.find((p) => p.pageNum === pageNum);
    if (!pInfo) return;
    const rect = pInfo.shellEl.getBoundingClientRect();
    const clickX = (e.clientX - rect.left) / state.zoom;
    const clickY = (e.clientY - rect.top) / state.zoom;

    if (state.mode === 'text') {
      const f = {
        id: PDFSmartScanner.uid('man'),
        page: pageNum,
        x: Math.max(0, Math.min(pInfo.width - 150, clickX - 10)),
        y: Math.max(0, Math.min(pInfo.height - 18, clickY - 12)),
        w: 155,
        h: 17,
        label: `Texte ${state.fields.filter((x) => x.source === 'manual').length + 1}`,
        type: 'text',
        value: '',
        checked: false,
        source: 'manual',
        bold: state.globalBold,
        fontSize: 11,
        fontFamily: state.fontFamily,
        color: state.inkColor,
        placeholder: 'Saisir le texte...',
      };
      state.fields.push(f);
      setMode('select');
      refreshUI();
      selectField(f.id, true);
      scheduleAutoSave();
      showToast('Champ texte ajouté — tapez la valeur à gauche', 'success', 2400);
    } else if (state.mode === 'checkbox') {
      const size = 13;
      const f = {
        id: PDFSmartScanner.uid('chk'),
        page: pageNum,
        x: Math.max(0, clickX - size / 2),
        y: Math.max(0, clickY - size / 2),
        w: size,
        h: size,
        label: `Coche ${state.fields.filter((x) => x.type === 'checkbox').length + 1}`,
        type: 'checkbox',
        value: '',
        checked: true,
        source: 'manual',
        bold: true,
        fontSize: 11,
        color: state.inkColor,
      };
      state.fields.push(f);
      setMode('select');
      refreshUI();
      selectField(f.id, false);
      scheduleAutoSave();
    } else if (state.mode === 'signature' && state.pendingSigDataUrl) {
      const w = 135;
      const h = 48;
      const f = {
        id: PDFSmartScanner.uid('sig'),
        page: pageNum,
        x: Math.max(0, Math.min(pInfo.width - w, clickX - w / 2)),
        y: Math.max(0, Math.min(pInfo.height - h, clickY - h / 2)),
        w,
        h,
        label: 'Signature / Cachet',
        type: 'signature',
        value: '',
        sigDataUrl: state.pendingSigDataUrl,
        source: 'manual',
        bold: true,
        fontSize: 11,
      };
      state.fields.push(f);
      state.pendingSigDataUrl = null;
      setMode('select');
      refreshUI();
      selectField(f.id, false);
      scheduleAutoSave();
      showToast('Signature placée ! Glissez ou redimensionnez-la librement.', 'success');
    }
  }

  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll('[data-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
    for (const p of state.pages) {
      p.shellEl.classList.toggle('crosshair', mode !== 'select');
    }
    if (mode === 'select') {
      el.modeBanner.classList.add('hidden');
    } else {
      el.modeBanner.classList.remove('hidden');
      const labels = {
        text: 'Mode Ajout Texte — Cliquez à l’endroit souhaité sur le PDF',
        checkbox: 'Mode Coche ✓ — Cliquez sur la case à cocher sur le PDF',
        signature: 'Mode Signature — Cliquez sur le PDF pour placer votre signature / cachet',
      };
      el.modeBannerText.textContent = labels[mode] || '';
    }
  }

  // ============ Sidebar Rendering ============
  function refreshUI() {
    updateProgressAndStats();
    renderFieldsList();
    renderOverlays();
  }

  function updateProgressAndStats() {
    const formFields = state.fields.filter((f) => !isExistingItem(f));
    const total = formFields.length;
    const filled = formFields.filter(isFieldFilled).length;
    const modExisting = state.fields.filter((f) => isExistingItem(f) && (f.modified || f.deleted)).length;
    const pct = total > 0 ? Math.round((filled / total) * 100) : 0;
    el.progressText.textContent = modExisting > 0
      ? `${filled}/${total} · ${modExisting} modif.`
      : `${filled} / ${total} remplis`;
    el.progressFill.style.width = `${pct}%`;

    // Breakdown by source
    const counts = {};
    for (const f of state.fields) {
      counts[f.source] = (counts[f.source] || 0) + 1;
    }
    el.scanStats.innerHTML = '';
    for (const [src, n] of Object.entries(counts)) {
      const meta = SOURCE_LABELS[src] || { text: src };
      const chip = document.createElement('span');
      chip.className = 'stat-chip';
      chip.textContent = `${meta.text} : ${n}`;
      el.scanStats.appendChild(chip);
    }
  }

  function renderFieldsList() {
    const q = state.search.trim().toLowerCase();
    const filtered = state.fields.filter((f) => {
      const isEx = isExistingItem(f);
      if (state.filter === 'fields' && isEx) return false;
      if (state.filter === 'empty' && (isEx || isFieldFilled(f))) return false;
      if (state.filter === 'filled' && (isEx || !isFieldFilled(f))) return false;
      if (state.filter === 'existing' && f.source !== 'existing') return false;
      if (state.filter === 'subtitle' && f.source !== 'subtitle') return false;
      if (q && !`${f.label} ${f.value || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });

    el.fieldsList.innerHTML = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML =
        state.fields.length === 0
          ? 'Aucun champ détecté.<br/>Essayez <strong>Scan : Sensible</strong> ou cliquez sur <strong>+ Texte</strong> pour ajouter des champs manuellement.'
          : 'Aucun élément ne correspond au filtre.';
      el.fieldsList.appendChild(empty);
      return;
    }

    let currentPage = null;
    filtered.forEach((f, idxInFiltered) => {
      const isEx = isExistingItem(f);
      const globalIdx = idxInFiltered + 1;
      if (f.page !== currentPage) {
        currentPage = f.page;
        const gh = document.createElement('div');
        gh.className = 'page-group-header';
        gh.textContent = `Page ${f.page}`;
        el.fieldsList.appendChild(gh);
      }

      const card = document.createElement('div');
      card.className = 'field-card';
      card.dataset.id = f.id;
      if (isEx) {
        if (f.deleted) card.classList.add('deleted-card');
        else if (f.modified) card.classList.add('modified-card');
      } else if (isFieldFilled(f)) {
        card.classList.add('filled');
      }
      if (f.id === state.activeFieldId) card.classList.add('active');

      // Top row: index + editable label + source badge
      const top = document.createElement('div');
      top.className = 'field-card-top';

      const idxBadge = document.createElement('span');
      idxBadge.className = 'field-index';
      idxBadge.textContent = String(globalIdx);

      const labelInput = document.createElement('input');
      labelInput.className = 'field-label-input';
      labelInput.value = f.label || '';
      labelInput.title = 'Cliquez pour renommer ce libellé';
      labelInput.addEventListener('input', () => {
        f.label = labelInput.value;
        const tag = document.querySelector(`.field-overlay[data-id="${f.id}"] .overlay-tag`);
        if (tag) tag.textContent = f.label || 'Champ';
        scheduleAutoSave();
      });

      const srcMeta = SOURCE_LABELS[f.source] || { text: f.source, cls: 'src-manual' };
      const badge = document.createElement('span');
      badge.className = `source-badge ${srcMeta.cls}`;
      badge.textContent = srcMeta.text;

      top.appendChild(idxBadge);
      top.appendChild(labelInput);
      top.appendChild(badge);
      card.appendChild(top);

      // Value control
      let focusTarget = null;
      if (f.type === 'checkbox') {
        const lbl = document.createElement('label');
        lbl.className = 'checkbox-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!f.checked;
        cb.addEventListener('change', () => {
          f.checked = cb.checked;
          card.classList.toggle('filled', isFieldFilled(f));
          updateProgressAndStats();
          renderOverlays();
          scheduleAutoSave();
        });
        const span = document.createElement('span');
        span.textContent = f.checked ? 'Coché (✓)' : 'Non coché';
        cb.addEventListener('change', () => {
          span.textContent = cb.checked ? 'Coché (✓)' : 'Non coché';
        });
        lbl.appendChild(cb);
        lbl.appendChild(span);
        card.appendChild(lbl);
        focusTarget = cb;
      } else if (f.type === 'signature') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sig-field-btn';
        if (f.sigDataUrl) {
          const img = document.createElement('img');
          img.src = f.sigDataUrl;
          img.alt = 'Signature';
          btn.appendChild(img);
        } else {
          btn.textContent = '✍ Dessiner ou importer signature / cachet';
        }
        btn.addEventListener('click', () => openSignatureModal(f.id));
        card.appendChild(btn);
        focusTarget = btn;
      } else if (Array.isArray(f.options) && f.options.length > 0) {
        const sel = document.createElement('select');
        sel.className = 'field-select';
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '— Choisir —';
        sel.appendChild(emptyOpt);
        for (const o of f.options) {
          const opt = document.createElement('option');
          opt.value = o;
          opt.textContent = o;
          if (f.value === o) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', () => {
          f.value = sel.value;
          card.classList.toggle('filled', isFieldFilled(f));
          updateProgressAndStats();
          renderOverlays();
          scheduleAutoSave();
        });
        card.appendChild(sel);
        focusTarget = sel;
      } else if (f.type === 'textarea') {
        const ta = document.createElement('textarea');
        ta.className = 'field-textarea';
        ta.value = f.value || '';
        ta.placeholder = f.placeholder || 'Saisir...';
        ta.addEventListener('input', () => {
          f.value = ta.value;
          card.classList.toggle('filled', isFieldFilled(f));
          updateProgressAndStats();
          updateSingleOverlay(f);
          scheduleAutoSave();
        });
        card.appendChild(ta);
        focusTarget = ta;
      } else {
        const inp = document.createElement('input');
        inp.className = 'field-input';
        inp.type = f.type === 'email' ? 'email' : 'text';
        inp.value = f.value || '';
        inp.placeholder = f.placeholder || 'Saisir la valeur...';
        if (f.maxLen && f.maxLen > 0) inp.maxLength = f.maxLen;
        inp.addEventListener('input', () => {
          f.value = inp.value;
          if (isEx) {
            markExistingModified(f);
            card.classList.toggle('modified-card', f.modified && !f.deleted);
            updateProgressAndStats();
            renderOverlays();
          } else {
            card.classList.toggle('filled', isFieldFilled(f));
            updateProgressAndStats();
            updateSingleOverlay(f);
          }
          scheduleAutoSave();
        });
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' && !ev.shiftKey) {
            ev.preventDefault();
            focusNextField(f.id, 1);
          }
        });
        card.appendChild(inp);
        focusTarget = inp;
      }

      if (focusTarget) {
        focusTarget.addEventListener('focus', () => selectField(f.id, false, true));
      }

      // Meta controls row
      const meta = document.createElement('div');
      meta.className = 'field-meta-row';

      const posInfo = document.createElement('span');
      posInfo.textContent = f.type === 'checkbox' ? 'Case à cocher' : f.type === 'signature' ? 'Image' : `Taille ${Math.round((f.fontSize || 10.5) * 10) / 10}pt`;

      const ctrls = document.createElement('div');
      ctrls.className = 'mini-controls';

      if (f.type !== 'checkbox' && f.type !== 'signature') {
        const btnB = document.createElement('button');
        btnB.type = 'button';
        btnB.className = `mini-btn ${(f.bold ?? state.globalBold) ? 'active' : ''}`;
        btnB.innerHTML = '<strong>G</strong>';
        btnB.title = 'Gras (Bold)';
        btnB.addEventListener('click', () => {
          f.bold = !(f.bold ?? state.globalBold);
          btnB.classList.toggle('active', f.bold);
          if (isEx) {
            markExistingModified(f);
            card.classList.toggle('modified-card', f.modified && !f.deleted);
            renderOverlays();
          } else {
            updateSingleOverlay(f);
          }
          scheduleAutoSave();
        });

        const btnMinus = document.createElement('button');
        btnMinus.type = 'button';
        btnMinus.className = 'mini-btn';
        btnMinus.textContent = 'A-';
        btnMinus.title = 'Réduire la taille';
        btnMinus.addEventListener('click', () => {
          f.fontSize = Math.max(6, (f.fontSize || 10.5) - 0.5);
          posInfo.textContent = `Taille ${Math.round(f.fontSize * 10) / 10}pt`;
          if (isEx) {
            markExistingModified(f);
            card.classList.toggle('modified-card', f.modified && !f.deleted);
            renderOverlays();
          } else {
            updateSingleOverlay(f);
          }
          scheduleAutoSave();
        });

        const btnPlus = document.createElement('button');
        btnPlus.type = 'button';
        btnPlus.className = 'mini-btn';
        btnPlus.textContent = 'A+';
        btnPlus.title = 'Agrandir la taille';
        btnPlus.addEventListener('click', () => {
          f.fontSize = Math.min(24, (f.fontSize || 10.5) + 0.5);
          posInfo.textContent = `Taille ${Math.round(f.fontSize * 10) / 10}pt`;
          if (isEx) {
            markExistingModified(f);
            card.classList.toggle('modified-card', f.modified && !f.deleted);
            renderOverlays();
          } else {
            updateSingleOverlay(f);
          }
          scheduleAutoSave();
        });

        ctrls.appendChild(btnB);
        ctrls.appendChild(btnMinus);
        ctrls.appendChild(btnPlus);

        if (isEx) {
          const colorInp = document.createElement('input');
          colorInp.type = 'color';
          colorInp.className = 'mini-color-input';
          colorInp.value = f.color || f.origColor || '#000000';
          colorInp.title = 'Couleur du texte';
          colorInp.addEventListener('input', () => {
            f.color = colorInp.value;
            markExistingModified(f);
            card.classList.toggle('modified-card', f.modified && !f.deleted);
            renderOverlays();
            scheduleAutoSave();
          });
          ctrls.appendChild(colorInp);
        }
      }

      if (isEx && (f.modified || f.deleted)) {
        const btnReset = document.createElement('button');
        btnReset.type = 'button';
        btnReset.className = 'mini-btn';
        btnReset.textContent = '↺';
        btnReset.title = 'Restaurer le texte original du PDF';
        btnReset.addEventListener('click', () => {
          resetExistingItem(f);
          refreshUI();
          scheduleAutoSave();
          showToast('Texte original restauré', 'info', 1800);
        });
        ctrls.appendChild(btnReset);
      }

      const btnLocate = document.createElement('button');
      btnLocate.type = 'button';
      btnLocate.className = 'mini-btn';
      btnLocate.textContent = '◎';
      btnLocate.title = 'Centrer sur le PDF';
      btnLocate.addEventListener('click', () => scrollToOverlay(f.id));

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'mini-btn danger';
      btnDel.textContent = '✕';
      btnDel.title = isEx ? (f.deleted ? 'Réafficher ce texte' : 'Masquer ce texte sur le PDF') : 'Supprimer ce champ';
      btnDel.addEventListener('click', () => {
        if (isEx) {
          f.deleted = !f.deleted;
          refreshUI();
        } else {
          state.fields = state.fields.filter((x) => x.id !== f.id);
          if (state.activeFieldId === f.id) state.activeFieldId = null;
          refreshUI();
        }
        scheduleAutoSave();
      });

      ctrls.appendChild(btnLocate);
      ctrls.appendChild(btnDel);
      meta.appendChild(posInfo);
      meta.appendChild(ctrls);
      card.appendChild(meta);

      card.addEventListener('click', () => {
        if (state.activeFieldId !== f.id) selectField(f.id, false, true);
      });

      el.fieldsList.appendChild(card);
    });
  }

  function updateSingleOverlay(f) {
    const ov = document.querySelector(`.field-overlay[data-id="${f.id}"]`);
    if (!ov) {
      renderOverlays();
      return;
    }
    ov.classList.toggle('filled', isFieldFilled(f));
    const oldTxt = ov.querySelector('.overlay-text');
    if (oldTxt) oldTxt.remove();
    if (f.value) {
      const z = state.zoom;
      const txt = document.createElement('div');
      txt.className = 'overlay-text';
      if (f.type === 'textarea' || f.value.includes('\n')) txt.classList.add('multiline');
      if (ARABIC_RE.test(f.value)) txt.classList.add('rtl');
      txt.style.fontSize = `${(f.fontSize || 10.5) * z}px`;
      txt.style.fontWeight = (f.bold ?? state.globalBold) ? '700' : '400';
      txt.style.fontFamily = ARABIC_RE.test(f.value) ? '"Segoe UI", Tahoma, Arial, sans-serif' : cssFontFamily(f.fontFamily || state.fontFamily);
      txt.style.color = f.color || state.inkColor;
      txt.textContent = f.value;
      ov.appendChild(txt);
    }
  }

  function selectField(fieldId, focusSidebarInput = false, scrollViewer = false) {
    state.activeFieldId = fieldId;
    document.querySelectorAll('.field-overlay').forEach((n) => n.classList.toggle('active', n.dataset.id === fieldId));
    document.querySelectorAll('.field-card').forEach((n) => n.classList.toggle('active', n.dataset.id === fieldId));

    if (focusSidebarInput) {
      const card = document.querySelector(`.field-card[data-id="${fieldId}"]`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        const input = card.querySelector('.field-input, .field-textarea, .field-select');
        if (input) setTimeout(() => input.focus({ preventScroll: true }), 40);
      }
    }
    if (scrollViewer) {
      scrollToOverlay(fieldId);
    }
  }

  function scrollToOverlay(fieldId) {
    const ov = document.querySelector(`.field-overlay[data-id="${fieldId}"]`);
    if (ov) {
      ov.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    }
  }

  function focusNextField(currentId, dir = 1) {
    const idx = state.fields.findIndex((f) => f.id === currentId);
    if (idx < 0) return;
    const next = state.fields[idx + dir];
    if (next) selectField(next.id, true, true);
  }

  function syncStyleControlsUI() {
    el.btnGlobalBold.classList.toggle('active', state.globalBold);
    el.selFontFamily.value = state.fontFamily;
    el.chkFlatten.checked = state.flatten;
    document.querySelectorAll('.color-swatches .swatch:not(.sig-color)').forEach((s) => {
      s.classList.toggle('active', s.dataset.color.toLowerCase() === state.inkColor.toLowerCase());
    });
  }

  // ============ Signature / Stamp Modal ============
  let sigDrawing = false;
  let sigHasInk = false;
  let sigCtx = el.sigCanvas.getContext('2d');

  function clearSigCanvas() {
    sigCtx.clearRect(0, 0, el.sigCanvas.width, el.sigCanvas.height);
    sigHasInk = false;
  }

  function getSigPos(ev) {
    const rect = el.sigCanvas.getBoundingClientRect();
    return {
      x: (ev.clientX - rect.left) * (el.sigCanvas.width / rect.width),
      y: (ev.clientY - rect.top) * (el.sigCanvas.height / rect.height),
    };
  }

  el.sigCanvas.addEventListener('pointerdown', (ev) => {
    sigDrawing = true;
    sigHasInk = true;
    const p = getSigPos(ev);
    sigCtx.beginPath();
    sigCtx.moveTo(p.x, p.y);
    sigCtx.strokeStyle = state.sigColor;
    sigCtx.lineWidth = 3.2;
    sigCtx.lineCap = 'round';
    sigCtx.lineJoin = 'round';
  });

  el.sigCanvas.addEventListener('pointermove', (ev) => {
    if (!sigDrawing) return;
    const p = getSigPos(ev);
    sigCtx.lineTo(p.x, p.y);
    sigCtx.stroke();
  });

  window.addEventListener('pointerup', () => {
    sigDrawing = false;
  });

  function openSignatureModal(targetFieldId = null) {
    state.pendingSigTargetId = targetFieldId;
    clearSigCanvas();
    el.sigModal.classList.remove('hidden');
  }

  function closeSignatureModal() {
    el.sigModal.classList.add('hidden');
    state.pendingSigTargetId = null;
  }

  function processUploadedSignature(dataUrl, removeWhite) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        const maxW = 900;
        const scale = img.width > maxW ? maxW / img.width : 1;
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, c.width, c.height);
        if (removeWhite) {
          const im = ctx.getImageData(0, 0, c.width, c.height);
          const d = im.data;
          for (let i = 0; i < d.length; i += 4) {
            const lum = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
            if (lum > 225) {
              d[i + 3] = 0;
            } else if (lum > 185) {
              d[i + 3] = Math.round(d[i + 3] * ((225 - lum) / 40));
            }
          }
          ctx.putImageData(im, 0, 0);
        }
        resolve(c.toDataURL('image/png'));
      };
      img.src = dataUrl;
    });
  }

  function trimTransparentCanvas(canvas) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const data = ctx.getImageData(0, 0, w, h).data;
    let minX = w, minY = h, maxX = 0, maxY = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 10) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX <= minX || maxY <= minY) return canvas.toDataURL('image/png');
    const pad = 8;
    minX = Math.max(0, minX - pad);
    minY = Math.max(0, minY - pad);
    maxX = Math.min(w - 1, maxX + pad);
    maxY = Math.min(h - 1, maxY + pad);
    const out = document.createElement('canvas');
    out.width = maxX - minX + 1;
    out.height = maxY - minY + 1;
    out.getContext('2d').drawImage(canvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }

  // ============ Zero-Loss PDF Export (pdf-lib) ============

  /**
   * Convert a visual top-left point (vx, vy) into raw PDF-lib coordinates
   * handling CropBox offsets and all 4 page rotations (0, 90, 180, 270).
   */
  function visualToPdfCoords(vx, vy, page) {
    const box = page.getCropBox() || page.getMediaBox();
    const rot = ((page.getRotation().angle % 360) + 360) % 360;
    if (rot === 90) {
      return { x: box.x + vy, y: box.y + vx, rotateDeg: 90 };
    }
    if (rot === 180) {
      return { x: box.x + box.width - vx, y: box.y + vy, rotateDeg: 180 };
    }
    if (rot === 270) {
      return { x: box.x + box.width - vy, y: box.y + box.height - vx, rotateDeg: 270 };
    }
    return { x: box.x + vx, y: box.y + box.height - vy, rotateDeg: 0 };
  }

  /**
   * Wrap a paragraph into lines fitting maxWidthPt using pdf-lib font metrics.
   */
  function wrapTextLines(text, font, fontSize, maxWidthPt) {
    const paragraphs = text.split('\n');
    const outLines = [];
    for (const para of paragraphs) {
      const words = para.split(/\s+/).filter((w) => w.length > 0);
      if (words.length === 0) {
        outLines.push('');
        continue;
      }
      let current = words[0];
      for (let i = 1; i < words.length; i++) {
        const cand = `${current} ${words[i]}`;
        if (font.widthOfTextAtSize(cand, fontSize) <= maxWidthPt) {
          current = cand;
        } else {
          outLines.push(current);
          current = words[i];
        }
      }
      outLines.push(current);
    }
    return outLines;
  }

  /**
   * Render Arabic/complex RTL text onto a crisp 4x transparent PNG using browser HarfBuzz/DirectWrite shaping.
   */
  function renderArabicTextPng(text, widthPt, heightPt, fontSizePt, bold, colorHex, multiline) {
    const scale = 4;
    const c = document.createElement('canvas');
    c.width = Math.max(4, Math.ceil(widthPt * scale));
    c.height = Math.max(4, Math.ceil(heightPt * scale));
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = colorHex || '#000000';
    ctx.font = `${bold ? 'bold' : 'normal'} ${fontSizePt * scale}px "Segoe UI", Tahoma, Arial, sans-serif`;
    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.textBaseline = multiline ? 'top' : 'bottom';
    if (multiline) {
      const lines = text.split('\n');
      let y = 2 * scale;
      for (const ln of lines) {
        ctx.fillText(ln, c.width - 2 * scale, y, c.width - 4 * scale);
        y += fontSizePt * 1.25 * scale;
      }
    } else {
      ctx.fillText(text, c.width - 2 * scale, c.height - 2 * scale, c.width - 4 * scale);
    }
    return c.toDataURL('image/png');
  }

  function dataUrlToUint8Array(dataUrl) {
    const base64 = dataUrl.split(',')[1];
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function exportPdf() {
    if (!state.originalBytes) {
      showToast('Aucun PDF chargé.', 'warn');
      return;
    }

    const filledCount = state.fields.filter(isFieldFilled).length;
    if (filledCount === 0) {
      if (!confirm('Aucun champ n’est encore rempli. Voulez-vous quand même exporter le PDF ?')) return;
    }

    showLoading('Génération du PDF final...', 'Application du texte gras sur le document original intact');
    try {
      const { PDFDocument, StandardFonts, rgb, degrees } = PDFLib;
      // Reload UNTOUCHED original bytes — zero alteration of background vectors/images/fonts!
      const pdfDoc = await PDFDocument.load(state.originalBytes.slice(0), { ignoreEncryption: true });

      // Cache standard fonts
      const fonts = {
        helvetica: {
          regular: await pdfDoc.embedFont(StandardFonts.Helvetica),
          bold: await pdfDoc.embedFont(StandardFonts.HelveticaBold),
        },
        times: {
          regular: await pdfDoc.embedFont(StandardFonts.TimesRoman),
          bold: await pdfDoc.embedFont(StandardFonts.TimesRomanBold),
        },
        courier: {
          regular: await pdfDoc.embedFont(StandardFonts.Courier),
          bold: await pdfDoc.embedFont(StandardFonts.CourierBold),
        },
      };

      const pages = pdfDoc.getPages();
      let form = null;
      try {
        form = pdfDoc.getForm();
      } catch {
        form = null;
      }

      // First clear/handle AcroForm widgets if we're flattening or updating them
      const handledAcroNames = new Set();
      if (form) {
        for (const f of state.fields) {
          if (f.source !== 'acroform' || !f.acroName) continue;
          try {
            if (f.type === 'checkbox') {
              const cb = form.getCheckBox(f.acroName);
              if (f.checked) cb.check();
              else cb.uncheck();
              handledAcroNames.add(f.acroName);
            } else if (state.flatten && isFieldFilled(f)) {
              // If flattening, clear original widget text so our crisp bold vector text replaces it cleanly
              try {
                const tf = form.getTextField(f.acroName);
                tf.setText('');
              } catch {}
            } else if (!state.flatten && f.type !== 'signature') {
              try {
                const tf = form.getTextField(f.acroName);
                tf.setText(f.value || '');
                const chosenFont = fonts[f.fontFamily || state.fontFamily]?.[(f.bold ?? state.globalBold) ? 'bold' : 'regular'] || fonts.helvetica.bold;
                tf.updateAppearances(chosenFont);
                handledAcroNames.add(f.acroName);
              } catch {}
            }
          } catch {
            // Fall back to direct vector overlay
          }
        }
        if (state.flatten) {
          try {
            form.flatten();
          } catch {
            // Continue even if a widget refuses flatten
          }
        }
      }

      // Stamp every filled field cleanly in PDF vector space
      for (const f of state.fields) {
        if (!isFieldFilled(f)) continue;
        // Skip non-flattened AcroForm fields already updated cleanly
        if (!state.flatten && f.source === 'acroform' && f.acroName && handledAcroNames.has(f.acroName)) {
          continue;
        }

        const page = pages[f.page - 1];
        if (!page) continue;

        const cRgb = hexToRgbNorm(f.color || state.inkColor);
        const color = rgb(cRgb.r, cRgb.g, cRgb.b);

        // Existing PDF text or subtitle that was moved, edited, or deleted:
        // First erase original position cleanly with auto-sampled background color patch!
        if (isExistingItem(f)) {
          const bgRgb = hexToRgbNorm(f.bgColor || '#ffffff');
          const px = f.origX - 0.8;
          const py = f.origY - 0.8;
          const pw = f.origW + 1.6;
          const ph = f.origH + 1.6;
          const ptPatch = visualToPdfCoords(px, py + ph, page);
          page.drawRectangle({
            x: ptPatch.x,
            y: ptPatch.y,
            width: pw,
            height: ph,
            color: rgb(bgRgb.r, bgRgb.g, bgRgb.b),
            borderWidth: 0,
            rotate: ptPatch.rotateDeg ? degrees(ptPatch.rotateDeg) : undefined,
          });
          if (f.deleted) continue;
        }

        if (f.type === 'checkbox') {
          if (!f.checked) continue;
          // Draw crisp vector checkmark with 2 clean strokes (never fails on font glyphs!)
          const p1 = visualToPdfCoords(f.x + f.w * 0.18, f.y + f.h * 0.52, page);
          const p2 = visualToPdfCoords(f.x + f.w * 0.42, f.y + f.h * 0.80, page);
          const p3 = visualToPdfCoords(f.x + f.w * 0.84, f.y + f.h * 0.22, page);
          const thick = Math.max(1.3, Math.min(2.8, Math.min(f.w, f.h) * 0.17));
          page.drawLine({ start: { x: p1.x, y: p1.y }, end: { x: p2.x, y: p2.y }, thickness: thick, color, opacity: 1 });
          page.drawLine({ start: { x: p2.x, y: p2.y }, end: { x: p3.x, y: p3.y }, thickness: thick, color, opacity: 1 });
          continue;
        }

        if (f.type === 'signature' && f.sigDataUrl) {
          const bytes = dataUrlToUint8Array(f.sigDataUrl);
          const img = f.sigDataUrl.includes('image/jpeg') ? await pdfDoc.embedJpg(bytes) : await pdfDoc.embedPng(bytes);
          const dims = img.scaleToFit(f.w, f.h);
          const drawVx = f.x + (f.w - dims.width) / 2;
          const drawVy = f.y + f.h - (f.h - dims.height) / 2;
          const pt = visualToPdfCoords(drawVx, drawVy, page);
          page.drawImage(img, {
            x: pt.x,
            y: pt.y,
            width: dims.width,
            height: dims.height,
            rotate: pt.rotateDeg ? degrees(pt.rotateDeg) : undefined,
          });
          continue;
        }

        // Text / Textarea
        const rawText = String(f.value || '').trim();
        if (!rawText) continue;

        const isBold = f.bold ?? state.globalBold;
        const baseFs = f.fontSize || 10.5;
        const isMulti = f.type === 'textarea' || rawText.includes('\n');

        // Arabic script -> crisp 4x transparent PNG so connected RTL letters never break!
        if (ARABIC_RE.test(rawText)) {
          const pngUrl = renderArabicTextPng(rawText, f.w, f.h, baseFs, isBold, f.color || state.inkColor, isMulti);
          const img = await pdfDoc.embedPng(dataUrlToUint8Array(pngUrl));
          const pt = visualToPdfCoords(f.x, f.y + f.h, page);
          page.drawImage(img, {
            x: pt.x,
            y: pt.y,
            width: f.w,
            height: f.h,
            rotate: pt.rotateDeg ? degrees(pt.rotateDeg) : undefined,
          });
          continue;
        }

        // French / Latin / Numbers -> pure vector PDF text!
        const safeText = sanitizeForWinAnsi(rawText);
        const fam = fonts[f.fontFamily || state.fontFamily] || fonts.helvetica;
        const font = isBold ? fam.bold : fam.regular;
        const padX = 2.0;
        const pageInfo = state.pages.find((p) => p.pageNum === f.page);
        const maxW = isExistingItem(f)
          ? Math.max(20, (pageInfo?.width || 595) - f.x - 10)
          : Math.max(10, f.w - padX * 2);

        if (!isMulti) {
          // Auto-shrink slightly ONLY if text overflows field width
          let fs = baseFs;
          const tw = font.widthOfTextAtSize(safeText, fs);
          if (tw > maxW && tw > 0) {
            fs = Math.max(5.5, (baseFs * maxW) / tw);
          }
          const baselineVy = f.y + f.h - Math.max(2.0, (f.h - fs * 0.78) / 2);
          const pt = visualToPdfCoords(f.x + padX, baselineVy, page);
          page.drawText(safeText, {
            x: pt.x,
            y: pt.y,
            size: fs,
            font,
            color,
            rotate: pt.rotateDeg ? degrees(pt.rotateDeg) : undefined,
          });
        } else {
          let fs = baseFs;
          let lines = wrapTextLines(safeText, font, fs, maxW);
          let lineH = fs * 1.22;
          while (lines.length * lineH > f.h - 2 && fs > 6) {
            fs -= 0.5;
            lineH = fs * 1.2;
            lines = wrapTextLines(safeText, font, fs, maxW);
          }
          let curVy = f.y + fs * 0.95 + 1.5;
          for (const ln of lines) {
            if (curVy > f.y + f.h + 2) break;
            const pt = visualToPdfCoords(f.x + padX, curVy, page);
            page.drawText(ln, {
              x: pt.x,
              y: pt.y,
              size: fs,
              font,
              color,
              rotate: pt.rotateDeg ? degrees(pt.rotateDeg) : undefined,
            });
            curVy += lineH;
          }
        }
      }

      const outBytes = await pdfDoc.save({ useObjectStreams: false });
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const baseName = state.fileName.replace(/\.pdf$/i, '');
      const outName = `${baseName}_rempli.pdf`;

      const a = document.createElement('a');
      a.href = url;
      a.download = outName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      showToast(`PDF enregistré : ${outName} (${filledCount} champ${filledCount > 1 ? 's' : ''} en gras)`, 'success', 4500);
    } catch (err) {
      console.error(err);
      showToast(`Erreur lors de l’exportation : ${err.message || err}`, 'error', 5500);
    } finally {
      hideLoading();
    }
  }

  // ============ Sample Insurance PDF Generator ============
  async function createSampleInsurancePdf() {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const doc = await PDFDocument.create();
    const page = doc.addPage([595.28, 841.89]); // A4
    const fReg = await doc.embedFont(StandardFonts.Helvetica);
    const fBold = await doc.embedFont(StandardFonts.HelveticaBold);

    const black = rgb(0.08, 0.1, 0.15);
    const navy = rgb(0.05, 0.2, 0.42);
    const gray = rgb(0.45, 0.5, 0.56);
    const lineCol = rgb(0.25, 0.3, 0.36);

    // Header banner
    page.drawRectangle({ x: 36, y: 748, width: 523, height: 58, color: navy });
    page.drawText("DELEGATION D'INDEMNITE D'ASSURANCE", { x: 86, y: 778, size: 17, font: fBold, color: rgb(1, 1, 1) });
    page.drawText('Document de test - Formulaire type Automobile / Sinistre', { x: 145, y: 758, size: 10, font: fReg, color: rgb(0.84, 0.9, 1) });

    // Section 1: Informations Assuré
    let y = 716;
    page.drawText("1. INFORMATIONS DE L'ASSURE (DELEGANT)", { x: 40, y, size: 11, font: fBold, color: navy });
    page.drawLine({ start: { x: 40, y: y - 4 }, end: { x: 555, y: y - 4 }, thickness: 1, color: navy });

    y -= 32;
    page.drawText('Nom et prénom :', { x: 40, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 132, y: y - 2 }, end: { x: 550, y: y - 2 }, thickness: 0.8, color: lineCol });

    y -= 28;
    page.drawText('N° CIN :', { x: 40, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 92, y: y - 2 }, end: { x: 265, y: y - 2 }, thickness: 0.8, color: lineCol });
    page.drawText('Téléphone :', { x: 285, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 350, y: y - 2 }, end: { x: 550, y: y - 2 }, thickness: 0.8, color: lineCol });

    y -= 28;
    page.drawText('Adresse : __________________________________________________________________', { x: 40, y, size: 10.5, font: fReg, color: black });

    // Section 2: Contrat & Véhicule
    y -= 42;
    page.drawText('2. REFERENCES DU CONTRAT ET DU VEHICULE', { x: 40, y, size: 11, font: fBold, color: navy });
    page.drawLine({ start: { x: 40, y: y - 4 }, end: { x: 555, y: y - 4 }, thickness: 1, color: navy });

    y -= 32;
    // Empty table grid (2 rows x 2 cols)
    page.drawRectangle({ x: 40, y: y - 50, width: 255, height: 24, borderColor: lineCol, borderWidth: 0.8 });
    page.drawText("Compagnie d'assurance", { x: 46, y: y - 20, size: 9, font: fBold, color: gray });
    page.drawRectangle({ x: 295, y: y - 50, width: 260, height: 24, borderColor: lineCol, borderWidth: 0.8 });
    page.drawText('N° Police / Contrat', { x: 301, y: y - 20, size: 9, font: fBold, color: gray });

    page.drawRectangle({ x: 40, y: y - 92, width: 255, height: 24, borderColor: lineCol, borderWidth: 0.8 });
    page.drawText('Marque & Modèle du véhicule', { x: 46, y: y - 62, size: 9, font: fBold, color: gray });
    page.drawRectangle({ x: 295, y: y - 92, width: 260, height: 24, borderColor: lineCol, borderWidth: 0.8 });
    page.drawText('Immatriculation', { x: 301, y: y - 62, size: 9, font: fBold, color: gray });

    y -= 118;
    page.drawText('N° Sinistre :', { x: 40, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 106, y: y - 2 }, end: { x: 280, y: y - 2 }, thickness: 0.8, color: lineCol });
    page.drawText('Date du sinistre :', { x: 298, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 386, y: y - 2 }, end: { x: 550, y: y - 2 }, thickness: 0.8, color: lineCol });

    // Section 3: Bénéficiaire & Indemnité
    y -= 44;
    page.drawText('3. BENEFICIAIRE (DELEGATAIRE) & MONTANT', { x: 40, y, size: 11, font: fBold, color: navy });
    page.drawLine({ start: { x: 40, y: y - 4 }, end: { x: 555, y: y - 4 }, thickness: 1, color: navy });

    y -= 30;
    page.drawText('Garage / Réparateur : ______________________________________________________', { x: 40, y, size: 10.5, font: fReg, color: black });
    y -= 28;
    page.drawText('Montant TTC (DH) :', { x: 40, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 145, y: y - 2 }, end: { x: 285, y: y - 2 }, thickness: 0.8, color: lineCol });
    page.drawText('N° Devis / Facture :', { x: 302, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 405, y: y - 2 }, end: { x: 550, y: y - 2 }, thickness: 0.8, color: lineCol });

    // Checkboxes
    y -= 32;
    page.drawText('Mode de règlement :', { x: 40, y, size: 10.5, font: fBold, color: black });
    page.drawRectangle({ x: 162, y: y - 1, width: 12, height: 12, borderColor: black, borderWidth: 1 });
    page.drawText('Virement bancaire', { x: 180, y, size: 10, font: fReg, color: black });
    page.drawRectangle({ x: 300, y: y - 1, width: 12, height: 12, borderColor: black, borderWidth: 1 });
    page.drawText('Chèque barré', { x: 318, y, size: 10, font: fReg, color: black });
    page.drawRectangle({ x: 420, y: y - 1, width: 12, height: 12, borderColor: black, borderWidth: 1 });
    page.drawText('Prise en charge', { x: 438, y, size: 10, font: fReg, color: black });

    y -= 32;
    page.drawText('RIB (24 chiffres) :', { x: 40, y, size: 10.5, font: fReg, color: black });
    page.drawLine({ start: { x: 138, y: y - 2 }, end: { x: 550, y: y - 2 }, thickness: 0.8, color: lineCol });

    // Date & place
    y -= 48;
    page.drawText('Fait à : __________________________', { x: 40, y, size: 10.5, font: fReg, color: black });
    page.drawText('Le : ____________________', { x: 340, y, size: 10.5, font: fReg, color: black });

    // Signature boxes
    y -= 32;
    page.drawText("Signature de l'Assuré (Délégant)", { x: 55, y, size: 9.5, font: fBold, color: navy });
    page.drawRectangle({ x: 40, y: y - 82, width: 220, height: 76, borderColor: lineCol, borderWidth: 0.8 });

    page.drawText('Cachet & Signature du Garage', { x: 365, y, size: 9.5, font: fBold, color: navy });
    page.drawRectangle({ x: 330, y: y - 82, width: 220, height: 76, borderColor: lineCol, borderWidth: 0.8 });

    page.drawText('Exemple généré localement par PDF Smart Fill', { x: 195, y: 30, size: 8.5, font: fReg, color: gray });

    const bytes = await doc.save();
    await loadPdfFromBytes(bytes.buffer, 'DELEGATION_INDEMNITE_EXEMPLE.pdf');
  }

  // ============ Wire Events ============
  initTheme();

  el.btnTheme.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // File picking & drag-drop
  el.btnPickPdf.addEventListener('click', (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });
  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') el.fileInput.click();
  });
  el.btnNewPdf.addEventListener('click', () => el.fileInput.click());

  el.fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    await loadPdfFromBytes(buf, file.name);
    el.fileInput.value = '';
  });

  el.btnLoadSample.addEventListener('click', (e) => {
    e.stopPropagation();
    createSampleInsurancePdf();
  });

  // Drag & Drop anywhere on window
  ['dragenter', 'dragover'].forEach((evt) => {
    window.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropzone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    window.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropzone.classList.remove('drag-over');
    });
  });
  window.addEventListener('drop', async (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
      showToast('Veuillez déposer un fichier PDF (.pdf).', 'warn');
      return;
    }
    const buf = await file.arrayBuffer();
    await loadPdfFromBytes(buf, file.name);
  });

  // Tools
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.mode;
      if (m === 'signature') {
        openSignatureModal(null);
      } else {
        setMode(m);
      }
    });
  });
  el.btnCancelMode.addEventListener('click', () => setMode('select'));

  // Style controls
  el.btnGlobalBold.addEventListener('click', () => {
    state.globalBold = !state.globalBold;
    el.btnGlobalBold.classList.toggle('active', state.globalBold);
    for (const f of state.fields) {
      if (!isExistingItem(f)) f.bold = state.globalBold;
    }
    refreshUI();
    scheduleAutoSave();
    showToast(state.globalBold ? 'Texte GRAS activé pour les champs remplis' : 'Texte normal activé', 'info', 2000);
  });

  function toggleEditExistingMode(forceVal) {
    state.editExistingMode = typeof forceVal === 'boolean' ? forceVal : !state.editExistingMode;
    el.btnEditExisting.classList.toggle('active', state.editExistingMode);
    if (state.editExistingMode) {
      setMode('select');
      showToast('Mode Edition PDF activé — cliquez & glissez n’importe quel texte ou sous-titre !', 'info', 3400);
    } else if (state.filter === 'existing' || state.filter === 'subtitle') {
      state.filter = 'fields';
      document.querySelectorAll('.tab-btn[data-filter]').forEach((t) => {
        t.classList.toggle('active', t.dataset.filter === 'fields');
      });
    }
    refreshUI();
  }
  el.btnEditExisting.addEventListener('click', () => toggleEditExistingMode());

  el.selFontFamily.addEventListener('change', () => {
    state.fontFamily = el.selFontFamily.value;
    for (const f of state.fields) {
      if (!isExistingItem(f)) f.fontFamily = state.fontFamily;
    }
    renderOverlays();
    scheduleAutoSave();
  });

  document.querySelectorAll('.color-swatches .swatch:not(.sig-color)').forEach((sw) => {
    sw.addEventListener('click', () => {
      state.inkColor = sw.dataset.color;
      syncStyleControlsUI();
      for (const f of state.fields) {
        if (!isExistingItem(f)) f.color = state.inkColor;
      }
      renderOverlays();
      scheduleAutoSave();
    });
  });

  el.chkFlatten.addEventListener('change', () => {
    state.flatten = el.chkFlatten.checked;
    scheduleAutoSave();
  });

  el.selSensitivity.addEventListener('change', () => {
    state.sensitivity = el.selSensitivity.value;
  });

  el.btnRescan.addEventListener('click', () => runScanner(true));

  // Zoom
  el.btnZoomOut.addEventListener('click', () => {
    state.zoom = Math.max(0.45, Math.round((state.zoom - 0.15) * 100) / 100);
    renderAllPages();
  });
  el.btnZoomIn.addEventListener('click', () => {
    state.zoom = Math.min(2.6, Math.round((state.zoom + 0.15) * 100) / 100);
    renderAllPages();
  });
  el.btnZoomFit.addEventListener('click', () => computeFitZoom(true));

  // Filters & search
  el.fieldSearch.addEventListener('input', () => {
    state.search = el.fieldSearch.value;
    renderFieldsList();
  });
  document.querySelectorAll('.tab-btn[data-filter]').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.filter = tab.dataset.filter;
      document.querySelectorAll('.tab-btn[data-filter]').forEach((t) => t.classList.toggle('active', t === tab));
      if (state.filter === 'existing' || state.filter === 'subtitle') {
        state.editExistingMode = true;
        el.btnEditExisting.classList.add('active');
      }
      refreshUI();
    });
  });

  // Draft JSON export / import
  el.btnSaveDraft.addEventListener('click', () => {
    if (!state.fileName) return;
    const payload = {
      fileName: state.fileName,
      fileSize: state.fileSize,
      savedAt: new Date().toISOString(),
      fields: state.fields,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.fileName.replace(/\.pdf$/i, '')}_brouillon.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast('Brouillon JSON sauvegardé', 'success');
  });

  el.btnLoadDraft.addEventListener('click', () => el.draftInput.click());
  el.draftInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (Array.isArray(data.fields)) {
        state.fields = data.fields;
        refreshUI();
        scheduleAutoSave();
        showToast('Brouillon importé !', 'success');
      }
    } catch {
      showToast('Fichier JSON invalide.', 'error');
    }
    el.draftInput.value = '';
  });

  el.btnClearValues.addEventListener('click', () => {
    if (state.fields.length === 0) return;
    if (!confirm('Effacer toutes les valeurs saisies (les champs détectés restent en place) ?')) return;
    for (const f of state.fields) {
      if (isExistingItem(f)) {
        resetExistingItem(f);
      } else {
        f.value = '';
        f.checked = false;
        delete f.sigDataUrl;
      }
    }
    refreshUI();
    scheduleAutoSave();
    showToast('Toutes les valeurs et modifications ont été réinitialisées', 'info');
  });

  // Export buttons
  el.btnExportHeader.addEventListener('click', exportPdf);
  el.btnExportSidebar.addEventListener('click', exportPdf);

  // Signature modal events
  document.querySelectorAll('[data-close-sig]').forEach((n) => n.addEventListener('click', closeSignatureModal));
  el.btnSigClear.addEventListener('click', clearSigCanvas);
  el.sigTabDraw.addEventListener('click', () => {
    state.sigMode = 'draw';
    el.sigTabDraw.classList.add('active');
    el.sigTabUpload.classList.remove('active');
    el.sigDrawPane.classList.remove('hidden');
    el.sigUploadPane.classList.add('hidden');
  });
  el.sigTabUpload.addEventListener('click', () => {
    state.sigMode = 'upload';
    el.sigTabUpload.classList.add('active');
    el.sigTabDraw.classList.remove('active');
    el.sigUploadPane.classList.remove('hidden');
    el.sigDrawPane.classList.add('hidden');
  });
  document.querySelectorAll('.sig-color').forEach((s) => {
    s.addEventListener('click', () => {
      state.sigColor = s.dataset.sigColor;
      document.querySelectorAll('.sig-color').forEach((x) => x.classList.toggle('active', x === s));
    });
  });
  el.btnSigPickImage.addEventListener('click', () => el.sigImageInput.click());
  el.sigImageInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      state.sigUploadRawDataUrl = reader.result;
      const processed = await processUploadedSignature(reader.result, el.chkRemoveWhiteBg.checked);
      el.sigPreviewImg.src = processed;
      el.sigUploadPreview.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
    el.sigImageInput.value = '';
  });
  el.chkRemoveWhiteBg.addEventListener('change', async () => {
    if (!state.sigUploadRawDataUrl) return;
    const processed = await processUploadedSignature(state.sigUploadRawDataUrl, el.chkRemoveWhiteBg.checked);
    el.sigPreviewImg.src = processed;
  });
  el.btnSigConfirm.addEventListener('click', async () => {
    let dataUrl = null;
    if (state.sigMode === 'draw') {
      if (!sigHasInk) {
        showToast('Dessinez d’abord votre signature.', 'warn');
        return;
      }
      dataUrl = trimTransparentCanvas(el.sigCanvas);
    } else {
      if (!state.sigUploadRawDataUrl) {
        showToast('Importez d’abord une image.', 'warn');
        return;
      }
      dataUrl = await processUploadedSignature(state.sigUploadRawDataUrl, el.chkRemoveWhiteBg.checked);
    }

    if (state.pendingSigTargetId) {
      const target = state.fields.find((x) => x.id === state.pendingSigTargetId);
      if (target) {
        target.sigDataUrl = dataUrl;
        refreshUI();
        scheduleAutoSave();
      }
      closeSignatureModal();
    } else {
      state.pendingSigDataUrl = dataUrl;
      closeSignatureModal();
      setMode('signature');
    }
  });

  // Keyboard shortcuts & arrow-key micro-nudge
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (state.originalBytes) exportPdf();
      return;
    }
    if (e.key === 'Escape') {
      if (!el.sigModal.classList.contains('hidden')) {
        closeSignatureModal();
      } else if (state.mode !== 'select') {
        setMode('select');
      }
      return;
    }
    // Micro-nudge active overlay when NOT typing inside an input
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key.toLowerCase() === 'e' && !e.ctrlKey && !e.metaKey && state.originalBytes) {
      toggleEditExistingMode();
      return;
    }
    if (!state.activeFieldId) return;
    const f = state.fields.find((x) => x.id === state.activeFieldId);
    if (!f) return;

    const step = e.shiftKey ? 5 : 1;
    let changed = false;
    if (e.key === 'ArrowLeft') { f.x = Math.max(0, f.x - step); changed = true; }
    else if (e.key === 'ArrowRight') { f.x += step; changed = true; }
    else if (e.key === 'ArrowUp') { f.y = Math.max(0, f.y - step); changed = true; }
    else if (e.key === 'ArrowDown') { f.y += step; changed = true; }
    else if (e.key === 'Delete') {
      if (isExistingItem(f)) {
        f.deleted = !f.deleted;
      } else {
        state.fields = state.fields.filter((x) => x.id !== f.id);
        state.activeFieldId = null;
      }
      refreshUI();
      scheduleAutoSave();
      return;
    }
    if (changed) {
      e.preventDefault();
      if (isExistingItem(f)) {
        markExistingModified(f);
        renderOverlays();
        updateProgressAndStats();
      } else {
        const ov = document.querySelector(`.field-overlay[data-id="${f.id}"]`);
        if (ov) {
          ov.style.left = `${f.x * state.zoom}px`;
          ov.style.top = `${f.y * state.zoom}px`;
        }
      }
      scheduleAutoSave();
    }
  });
})();
