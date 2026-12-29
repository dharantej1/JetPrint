(() => {
  const STORAGE_KEY = 'jetprint_active_jobs';
  const CHECKOUT_KEY = 'jetprint_checkout_recovery';
  const params = new URLSearchParams(window.location.search);
  let machineId = (params.get('machine_id') || '').trim();

  function updateServiceLinks() {
    const links = document.querySelectorAll('.site-head a[href^="/"]:not([href="/"]), .site-foot a[href^="/"]:not([href="/"]), .order-links a');
    links.forEach((link) => {
      const rawHref = link.getAttribute('href');
      if (!rawHref) return;
      const url = new URL(rawHref, window.location.origin);
      url.searchParams.delete('machine_id');
      if (machineId) {
        url.searchParams.set('machine_id', machineId);
      }
      link.setAttribute('href', `${url.pathname}${url.search}${url.hash}`);
    });
  }

  async function readJsonResponse(res, fallbackMessage) {
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new Error((data && data.error) || `${fallbackMessage} (HTTP ${res.status})`);
    }
    if (!data || typeof data !== 'object') {
      throw new Error(`${fallbackMessage} (unexpected server response)`);
    }
    return data;
  }

  const state = {
    pricing: null,
    supportedPaperSizes: ['A4'],
    supportsColor: true,
    docs: [], // { id, file, pageCount, pdfDoc, objectUrl, settings: { copies, color, duplex, orientation, pagesPerSheet, pageRange, paperSize } }
    activeIndex: 0,
    moreExpanded: false,
    currentJob: null,
    checkoutBlocked: true,
    activeOtps: [], // [{ jobId, otp, machineId, status, error, createdAt }]
    otpPollTimer: null,
    modalPage: 1,
  };

  const els = {
    shopName: document.getElementById('shopName'),
    kioskStatus: document.getElementById('kioskStatus'),
    addToOrder: document.getElementById('addToOrder'),
    orderActions: document.getElementById('orderActions'),
    fileInput: document.getElementById('fileInput'),
    activeOtpContainer: document.getElementById('activeOtpContainer'),
    machineLookupCard: document.getElementById('machineLookupCard'),
    machineLookupActions: document.getElementById('machineLookupActions'),
    machineForm: document.getElementById('machineForm'),
    machineIdInput: document.getElementById('machineIdInput'),
    retryMachineBtn: document.getElementById('retryMachineBtn'),
    clearMachineBtn: document.getElementById('clearMachineBtn'),
    kioskOfflineBanner: document.getElementById('kioskOfflineBanner'),
    errorBanner: document.getElementById('errorBanner'),
    emptyUploadCard: document.getElementById('emptyUploadCard'),
    bwRateEmpty: document.getElementById('bwRateEmpty'),
    colorRateEmpty: document.getElementById('colorRateEmpty'),
    colorRateEmptyContainer: document.getElementById('colorRateEmptyContainer'),
    paperSizesEmptyRow: document.getElementById('paperSizesEmptyRow'),
    paperSizesEmpty: document.getElementById('paperSizesEmpty'),
    dropzone: document.getElementById('dropzone'),
    workspaceSection: document.getElementById('workspaceSection'),
    docCounter: document.getElementById('docCounter'),
    orderItemCount: document.getElementById('orderItemCount'),
    docConfigBadges: document.getElementById('docConfigBadges'),
    activeDocName: document.getElementById('activeDocName'),
    deleteDocBtn: document.getElementById('deleteDocBtn'),
    prevDocBtn: document.getElementById('prevDocBtn'),
    nextDocBtn: document.getElementById('nextDocBtn'),
    thumbSheetStage: document.getElementById('thumbSheetStage'),
    thumbDuplexBadge: document.getElementById('thumbDuplexBadge'),
    openPreviewBtn: document.getElementById('openPreviewBtn'),
    activeDocPages: document.getElementById('activeDocPages'),
    activeDocPaper: document.getElementById('activeDocPaper'),
    activeDocCost: document.getElementById('activeDocCost'),
    copiesMinus: document.getElementById('copiesMinus'),
    copiesPlus: document.getElementById('copiesPlus'),
    copiesVal: document.getElementById('copiesVal'),
    btnBw: document.getElementById('btnBw'),
    btnColor: document.getElementById('btnColor'),
    colorModeContainer: document.getElementById('colorModeContainer'),
    colorModeGroup: document.getElementById('colorModeGroup'),
    bwRateBtn: document.getElementById('bwRateBtn'),
    colorRateBtn: document.getElementById('colorRateBtn'),
    paperSizeContainer: document.getElementById('paperSizeContainer'),
    paperSizeGroup: document.getElementById('paperSizeGroup'),
    btn1Sided: document.getElementById('btn1Sided'),
    btn2Sided: document.getElementById('btn2Sided'),
    btnPortrait: document.getElementById('btnPortrait'),
    btnLandscape: document.getElementById('btnLandscape'),
    moreToggleBtn: document.getElementById('moreToggleBtn'),
    moreToggleIcon: document.getElementById('moreToggleIcon'),
    morePanel: document.getElementById('morePanel'),
    ppsGroup: document.getElementById('ppsGroup'),
    btnRangeAll: document.getElementById('btnRangeAll'),
    btnRangeCustom: document.getElementById('btnRangeCustom'),
    pageRangeInput: document.getElementById('pageRangeInput'),
    paymentSection: document.getElementById('paymentSection'),
    paymentSummary: document.getElementById('paymentSummary'),
    devPayBox: document.getElementById('devPayBox'),
    devPayBtn: document.getElementById('devPayBtn'),
    razorpayWaitingBox: document.getElementById('razorpayWaitingBox'),
    reopenRazorpayBtn: document.getElementById('reopenRazorpayBtn'),
    cancelPayBtn: document.getElementById('cancelPayBtn'),
    stickyFooter: document.getElementById('stickyFooter'),
    totalPagesLabel: document.getElementById('totalPagesLabel'),
    totalCostLabel: document.getElementById('totalCostLabel'),
    payBtn: document.getElementById('payBtn'),
    previewModal: document.getElementById('previewModal'),
    modalDocTitle: document.getElementById('modalDocTitle'),
    closePreviewBtn: document.getElementById('closePreviewBtn'),
    modalSheetStage: document.getElementById('modalSheetStage'),
    modalPageNav: document.getElementById('modalPageNav'),
    modalPrevPage: document.getElementById('modalPrevPage'),
    modalNextPage: document.getElementById('modalNextPage'),
    modalPageLabel: document.getElementById('modalPageLabel'),
  };

  function formatInr(paise) {
    return '₹' + (paise / 100).toFixed(2);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildConfigBadgesHtml(settings = {}, pageCount = 1) {
    const isColor = Boolean(settings.color || settings.colorMode === 'color');
    const paper = settings.paperSize || 'A4';
    const copies = Number(settings.copies) || 1;
    const duplex = settings.duplex || '1-sided';
    const pps = Number(settings.pagesPerSheet) || 1;
    const range = settings.pageRange && settings.pageRange.toLowerCase() !== 'all' ? settings.pageRange : null;

    const badges = [];
    badges.push(`<span class="config-badge ${isColor ? 'config-badge-color' : 'config-badge-bw'}">${isColor ? 'Color' : 'B&W'}</span>`);
    badges.push(`<span class="config-badge config-badge-paper">${escapeHtml(paper)}</span>`);
    badges.push(`<span class="config-badge ${duplex === '2-sided' ? 'config-badge-duplex' : 'config-badge-duplex-single'}">${duplex === '2-sided' ? '2-Sided' : '1-Sided'}</span>`);
    if (copies > 1) {
      badges.push(`<span class="config-badge config-badge-copies">${copies} Copies</span>`);
    } else {
      badges.push(`<span class="config-badge config-badge-copies-single">1 Copy</span>`);
    }
    if (pps > 1) {
      badges.push(`<span class="config-badge config-badge-nup">${pps}-on-1</span>`);
    }
    if (range) {
      badges.push(`<span class="config-badge config-badge-range">p.${escapeHtml(range)}</span>`);
    }
    return badges.join('');
  }

  function showError(msg) {
    els.errorBanner.textContent = msg;
    els.errorBanner.hidden = !msg;
  }

  function getSelectedPageList(pageRange, totalPages) {
    const maxPage = Math.max(1, totalPages);
    const trimmed = (pageRange || '').trim().toLowerCase();
    if (!trimmed || trimmed === 'all') {
      return Array.from({ length: maxPage }, (_, i) => i + 1);
    }

    const selected = [];
    const seen = new Set();
    for (const part of trimmed.split(',')) {
      const token = part.trim();
      if (!token) continue;
      const m = /^(\d+)\s*-\s*(\d+)$/.exec(token);
      if (m) {
        const a = Math.max(1, Math.min(maxPage, Number(m[1])));
        const b = Math.max(1, Math.min(maxPage, Number(m[2])));
        const step = a <= b ? 1 : -1;
        for (let p = a; step > 0 ? p <= b : p >= b; p += step) {
          if (!seen.has(p)) {
            seen.add(p);
            selected.push(p);
          }
        }
      } else {
        const single = Number(token);
        if (Number.isInteger(single) && single >= 1 && single <= maxPage && !seen.has(single)) {
          seen.add(single);
          selected.push(single);
        }
      }
    }

    return selected.length > 0
      ? selected
      : Array.from({ length: maxPage }, (_, i) => i + 1);
  }

  function countSelectedPages(pageRange, totalPages) {
    return getSelectedPageList(pageRange, totalPages).length;
  }

  function buildSheets(doc) {
    const pages = getSelectedPageList(doc.settings.pageRange, doc.pageCount);
    const pps = doc.settings.pagesPerSheet || 1;
    const sheets = [];
    for (let i = 0; i < pages.length; i += pps) {
      sheets.push(pages.slice(i, i + pps));
    }
    if (sheets.length === 0) sheets.push([1]);
    return { sheets, totalSheets: sheets.length };
  }

  function formatSheetLabel(sheetIndex, totalSheets, duplex) {
    if (duplex === '2-sided') {
      const physicalSheet = Math.floor(sheetIndex / 2) + 1;
      const side = sheetIndex % 2 === 0 ? 'Front' : 'Back';
      return `Sheet ${physicalSheet} (${side}) • ${sheetIndex + 1}/${totalSheets}`;
    }
    return `Sheet ${sheetIndex + 1} of ${totalSheets}`;
  }

  function computeDocTotals(doc) {
    const selected = countSelectedPages(doc.settings.pageRange, doc.pageCount);
    const sheetsPerCopy = Math.ceil(selected / doc.settings.pagesPerSheet);
    const billableSheets = sheetsPerCopy * doc.settings.copies;
    const rate = doc.settings.color
      ? state.pricing.colorPerPagePaise
      : state.pricing.bwPerPagePaise;
    return {
      selected,
      billableSheets,
      amountPaise: billableSheets * rate,
    };
  }

  // =========================================================================
  // Persistent Active OTPs (localStorage + polling)
  // =========================================================================

  const OTP_MAX_AGE_MS = 48 * 60 * 60 * 1000;

  function hasPaymentRecord(entry) {
    return Boolean(entry.otp) || ['pending_refund', 'refunded'].includes(entry.status);
  }

  function readEntries(key) {
    try {
      const storage = key === CHECKOUT_KEY ? sessionStorage : localStorage;
      const parsed = JSON.parse(storage.getItem(key) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function loadStoredOtps() {
    const cutoff = Date.now() - OTP_MAX_AGE_MS;
    const fresh = new Map();
    for (const entry of [...readEntries(STORAGE_KEY), ...readEntries(CHECKOUT_KEY)]) {
      if (!entry?.jobId || typeof entry.createdAt !== 'number' || fresh.has(entry.jobId)) continue;
      const { jobId, machineId, otp, status, createdAt } = entry;
      if (createdAt >= cutoff) {
        if (hasPaymentRecord(entry)) {
          fresh.set(jobId, entry);
        } else if (status === 'pending_payment' || status === 'unavailable') {
          // Migrate old unpaid cards without restoring their document details.
          fresh.set(jobId, { jobId, machineId, createdAt, status: 'pending_payment' });
        }
      } else if (status === 'printed' && otp) {
        fresh.set(jobId, { jobId, machineId, otp, status, createdAt });
      }
    }
    return Array.from(fresh.values());
  }

  function saveStoredOtps() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.activeOtps.filter(hasPaymentRecord)));
    } catch {
      // ignore quota errors
    }
    // Recover a missed checkout callback on refresh, only in this tab.
    const pending = state.activeOtps
      .filter(entry => !hasPaymentRecord(entry) && entry.status === 'pending_payment')
      .map(({ jobId, machineId, createdAt, status }) => ({ jobId, machineId, createdAt, status }));
    try {
      if (pending.length) sessionStorage.setItem(CHECKOUT_KEY, JSON.stringify(pending));
      else sessionStorage.removeItem(CHECKOUT_KEY);
    } catch {
      // Polling still works in memory if browser storage is unavailable.
    }
  }

  function addActiveOtp(jobId, otp, targetMachineId, files = []) {
    const existing = state.activeOtps.find((item) => item.jobId === jobId);
    if (!existing) {
      state.activeOtps.unshift({
        jobId,
        otp,
        machineId: targetMachineId,
        status: otp ? 'dispatched' : 'pending_payment',
        error: null,
        files,
        createdAt: Date.now(),
      });
      saveStoredOtps();
    } else if (otp && !existing.otp && existing.status === 'pending_payment') {
      Object.assign(existing, { otp, files, status: 'dispatched' });
      saveStoredOtps();
    }
    renderActiveOtps();
    ensureOtpPolling();
  }

  function statusLabel(status) {
    switch (status) {
      case 'expired':
        return 'Session expired';
      case 'pending_refund':
        return 'Refund pending';
      case 'refunded':
        return 'Refunded';
      case 'unavailable':
        return 'Status unavailable';
      case 'paid':
        return 'Payment confirmed';
      case 'dispatched':
        return 'Sent to kiosk';
      case 'held':
        return 'Waiting for a compatible printer';
      case 'printing':
        return 'Printing...';
      case 'printed':
        return 'Sent to printer';
      case 'failed':
        return 'Print Failed';
      case 'cancelled':
        return 'Cancelled';
      default:
        return 'Waiting for OTP at Kiosk';
    }
  }

  function renderActiveOtps() {
    const visibleOtps = machineId
      ? state.activeOtps.filter(entry => entry.machineId === machineId && hasPaymentRecord(entry))
      : [];

    if (visibleOtps.length === 0) {
      els.activeOtpContainer.hidden = true;
      els.activeOtpContainer.innerHTML = '';
      return;
    }

    els.activeOtpContainer.hidden = false;
    els.activeOtpContainer.innerHTML = '';

    visibleOtps.forEach((entry) => {
      const card = document.createElement('div');
      const cardMod =
        entry.status === 'failed'
          ? ' failed'
          : entry.status === 'cancelled'
          ? ' cancelled'
          : '';
      card.className = `card otp-card${cardMod}`;
      const badgeClass =
        entry.status === 'printed' || entry.status === 'refunded'
          ? 'printed'
          : entry.status === 'failed'
          ? 'failed'
          : entry.status === 'cancelled'
          ? 'cancelled'
          : '';

      const files = Array.isArray(entry.files) ? entry.files : [];
      const docsHtml =
        files.length > 0
          ? `<ul class="otp-docs-list">
              ${files
                .map((f) => {
                  const copies = f.copies || 1;
                  const pages = f.pageCount || 1;
                  const badgesHtml = buildConfigBadgesHtml(f, pages);
                  return `<li class="otp-doc-item">
                    <div class="otp-doc-header">
                      <span class="otp-doc-name">${escapeHtml(f.filename || 'Document')}</span>
                      <span class="otp-doc-pages">${pages} ${pages === 1 ? 'page' : 'pages'}</span>
                    </div>
                    <div class="otp-doc-badges">
                      ${badgesHtml}
                    </div>
                  </li>`;
                })
                .join('')}
            </ul>`
          : '';

      const active = ['paid', 'dispatched', 'held', 'failed'].includes(entry.status);
      const created = new Date(entry.createdAt).toLocaleString(undefined, {
        dateStyle: 'medium', timeStyle: 'short',
      });
      const refund = ['pending_refund', 'refunded'].includes(entry.status);
      card.innerHTML = `
        <span class="otp-status-badge ${badgeClass}" role="status">${escapeHtml(statusLabel(entry.status))}</span>
        ${entry.otp ? `<h2>${active ? 'Active Print OTP' : 'Print OTP'}</h2>
          <p class="muted">${active
            ? `Enter this code at kiosk <strong>${escapeHtml(entry.machineId)}</strong>`
            : `For reference only · ${escapeHtml(created)}`}</p>
          <div class="otp-display">${escapeHtml(entry.otp)}</div>` : ''}
        ${refund ? `<h2>${formatInr(entry.amountPaise)}</h2>
          <p class="muted">${entry.refundId ? 'Refund ID ' + escapeHtml(entry.refundId) :
            'Waiting for Razorpay to confirm your refund.'}</p>` : ''}
        ${docsHtml}
        ${entry.error ? `<p class="muted" style="color:var(--error)">${escapeHtml(entry.error)}</p>` : ''}
        <p class="muted" style="font-size:0.75rem">Job: ${escapeHtml(entry.jobId)}</p>
        <button type="button" class="btn btn-secondary dismiss-otp-btn">Dismiss</button>
      `;
      card.querySelector('.dismiss-otp-btn').addEventListener('click', () => {
        state.activeOtps = state.activeOtps.filter((x) => x.jobId !== entry.jobId);
        saveStoredOtps();
        renderActiveOtps();
      });
      els.activeOtpContainer.appendChild(card);
    });
  }

  function needsStatus(entry) {
    return entry.machineId === machineId && Date.now() - entry.createdAt < OTP_MAX_AGE_MS &&
      (hasPaymentRecord(entry) || entry.status === 'pending_payment') &&
      !['printed', 'cancelled', 'refunded'].includes(entry.status);
  }

  async function pollActiveOtps() {
    const pending = machineId
      ? state.activeOtps.filter(needsStatus)
      : [];
    if (pending.length === 0) {
      if (state.otpPollTimer) {
        clearInterval(state.otpPollTimer);
        state.otpPollTimer = null;
      }
      return;
    }

    let changed = false;
    for (const entry of pending) {
      if (entry.retryAfter > Date.now()) continue;
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(entry.jobId)}/status`);
        if (res.status === 404) {
          // An offline kiosk can publish a refund after the relay restarts.
          entry.retryAfter = Date.now() + 60_000;
          if (!hasPaymentRecord(entry)) continue;
          entry.error = 'Status unavailable. Checking again shortly.';
          changed = true;
          continue;
        }
        if (!res.ok) continue;
        const data = await readJsonResponse(res, 'Relay unavailable');
        if (data.status === 'pending_payment') {
          if (state.currentJob?.job_id !== entry.jobId) entry.retryAfter = Date.now() + 30_000;
          continue;
        }
        if (data.otp && entry.status === 'pending_payment' && state.currentJob?.job_id === entry.jobId) {
          onPaymentConfirmed(entry.jobId, data.otp);
        }
        // The relay can revoke a release code while the customer keeps the reference.
        const otp = data.otp || entry.otp;
        if (data.status !== entry.status || (data.error || null) !== entry.error ||
            data.refund_id !== entry.refundId || otp !== entry.otp) {
          entry.otp = otp;
          entry.refundId = data.refund_id;
          entry.amountPaise = data.amount_paise;
          if (data.status === 'refunded') entry.createdAt = Date.now();
          if (['expired', 'pending_refund', 'refunded', 'cancelled'].includes(data.status)) {
            entry.files = [];
            if (state.currentJob?.job_id === entry.jobId) {
              state.currentJob = null;
              els.paymentSection.hidden = true;
              renderWorkspace();
            }
          }
          entry.status = data.status;
          entry.error = data.error || null;
          changed = true;
        }
        if (
          data.otp && Array.isArray(data.files) &&
          data.files.length > 0 &&
          (!Array.isArray(entry.files) || entry.files.length !== data.files.length ||
            data.files.some((f,i) => entry.files[i]?.duplex !== (f.settings?.duplex || '1-sided')))
        ) {
          entry.files = data.files.map((f) => ({
            filename: f.filename || 'Document',
            pageCount: f.page_count || 1,
            copies: f.settings?.copies || 1,
            colorMode: f.settings?.color ? 'color' : 'bw',
            color: Boolean(f.settings?.color),
            duplex: f.settings?.duplex || '1-sided',
            orientation: f.settings?.orientation || 'portrait',
            pagesPerSheet: f.settings?.pagesPerSheet || 1,
            pageRange: f.settings?.pageRange || 'all',
            paperSize: f.settings?.paperSize || 'A4',
          }));
          changed = true;
        }
      } catch {
        // ignore transient errors
      }
    }

    if (changed) {
      saveStoredOtps();
      renderActiveOtps();
    }
  }

  function ensureOtpPolling() {
    const hasPending = machineId
      ? state.activeOtps.some(needsStatus)
      : false;
    if (hasPending && !state.otpPollTimer) {
      state.otpPollTimer = setInterval(() => {
        void pollActiveOtps();
      }, 2500);
    }
  }

  // =========================================================================
  // PDF.js & File Loading
  // =========================================================================

  async function parseDocMetadata(file) {
    const isPdf =
      file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const objectUrl = URL.createObjectURL(file);

    if (!isPdf) {
      let isLandscape = false;
      try {
        const img = new Image();
        img.src = objectUrl;
        await new Promise((resolve) => {
          img.onload = () => resolve();
          img.onerror = () => resolve();
        });
        if (img.naturalWidth > img.naturalHeight) {
          isLandscape = true;
        }
      } catch {
        // ignore
      }
      return { pageCount: 1, pdfDoc: null, objectUrl, isLandscape };
    }

    if (window.pdfjsLib) {
      try {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        const buf = await file.arrayBuffer();
        const pdfDoc = await window.pdfjsLib.getDocument({ data: buf }).promise;
        let isLandscape = false;
        try {
          const page = await pdfDoc.getPage(1);
          const vp = page.getViewport({ scale: 1 });
          if (vp.width > vp.height) {
            isLandscape = true;
          }
        } catch {
          // ignore
        }
        return { pageCount: pdfDoc.numPages || 1, pdfDoc, objectUrl, isLandscape };
      } catch {
        // fallback below
      }
    }

    try {
      const text = await file.text();
      const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
      return {
        pageCount: matches && matches.length > 0 ? matches.length : 1,
        pdfDoc: null,
        objectUrl,
      };
    } catch {
      return { pageCount: 1, pdfDoc: null, objectUrl };
    }
  }

  async function renderPdfPageToCanvas(pdfDoc, pageNum, canvas, maxWidth) {
    const page = await pdfDoc.getPage(pageNum);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = maxWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
  }

  function isImageFile(file) {
    return /^image\/(png|jpeg|webp)$/i.test(file.type) || /\.(png|jpe?g|webp)$/i.test(file.name);
  }

  async function fileForPrint(doc) {
    if (doc.project) return PhotoLayout.pdf(doc, getPaperDimensions(doc.settings.paperSize));
    if (doc.file.type !== 'image/webp' && !/\.webp$/i.test(doc.file.name)) return doc.file;
    // The relay's PDF library accepts PNG and JPEG images.
    const image = new Image();
    image.src = doc.objectUrl;
    await image.decode();
    const canvas = PhotoCrop.scaled(image, 3000);
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!png || png.size > 25 * 1024 * 1024) throw Error('This WebP image is too large to prepare for printing.');
    return new File([png], doc.file.name, { type: 'image/png' });
  }

  async function addFiles(fileList) {
    if (!state.pricing) return;
    if (!state.supportedPaperSizes.length) return showError('No paper sizes are configured for printing.');
    showError('');
    for (const file of Array.from(fileList)) {
      if (state.docs.length >= 10) break;
      const meta = await parseDocMetadata(file);
      state.docs.push({
        id: Math.random().toString(36).slice(2),
        file,
        pageCount: meta.pageCount,
        pdfDoc: meta.pdfDoc,
        objectUrl: meta.objectUrl,
        settings: {
          copies: 1,
          color: !eligible({paperSize:state.supportedPaperSizes[0],color:false,duplex:'1-sided'}) &&
            eligible({paperSize:state.supportedPaperSizes[0],color:true,duplex:'1-sided'}),
          duplex: '1-sided',
          orientation: meta.isLandscape ? 'landscape' : 'portrait',
          pagesPerSheet: 1,
          pageRange: 'all',
          paperSize: (state.supportedPaperSizes && state.supportedPaperSizes[0]) || 'A4',
        },
      });
    }
    if (state.docs.length > 0) {
      state.activeIndex = state.docs.length - 1;
    }
    renderWorkspace();
  }

  function eligible(settings) {
    if (!state.supportedPaperSizes.includes(settings.paperSize)) return false;
    if (settings.color && !state.supportsColor) return false;
    if (!state.profiles) return settings.duplex === '1-sided';
    return state.profiles.some(p => p.sizes.includes(settings.paperSize) &&
      (settings.color ? p.color : p.bw) && (settings.duplex === '1-sided' || p.duplex));
  }

  function needsGridChoice(doc) {
    if (doc.project) return PhotoLayout.hasEmptyCells(doc.project) && !doc.project.gridFill;
    return isImageFile(doc.file) && doc.settings.pagesPerSheet > 1 && !doc.settings.imageGridFill;
  }

  function orderBlocked() {
    return state.checkoutBlocked || Boolean(editingRangeFor) || state.docs.some(doc =>
      needsGridChoice(doc) || !eligible(doc.settings) || (doc.project && (!doc.project.items[0] || !photoEditor.fits(doc))));
  }

  function updateCapabilities(data) {
    const previous = JSON.stringify([state.profiles,state.supportedPaperSizes,state.supportsColor]);
    state.profiles = data.printerProfiles;
    const sizes = data.supportedPaperSizes ?? data.supported_paper_sizes ?? ['A4'];
    state.supportsColor = (data.supportsColor ?? data.supports_color ?? true) &&
      (!state.profiles || state.profiles.some(p => p.color && p.sizes.some(size => sizes.includes(size))));
    state.supportedPaperSizes = sizes.filter(size => !state.profiles ||
      state.profiles.some(p => p.sizes.includes(size) && (p.bw || (p.color && state.supportsColor))));
    state.noConfiguredSizes = state.supportedPaperSizes.length === 0;
    els.paperSizesEmpty.textContent = state.supportedPaperSizes.join(', ') || 'None configured';
    return previous !== JSON.stringify([state.profiles,state.supportedPaperSizes,state.supportsColor]);
  }

  const photoEditor = createPhotoEditor(state, renderWorkspace, showError, getPaperDimensions, eligible);

  function getPaperDimensions(size) {
    const s = String(size || '').toUpperCase();
    if (s === 'A3') return { width: 841.89, height: 1190.55 };
    if (s === 'LETTER') return { width: 612, height: 792 };
    if (s === 'LEGAL') return { width: 612, height: 1008 };
    return { width: 595.28, height: 841.89 };
  }

  async function renderSheetInto(doc, sheetIndex, stageEl, maxCellWidth) {
    const token = String(Number(stageEl.dataset.renderToken || '0') + 1);
    stageEl.dataset.renderToken = token;

    const { sheets } = buildSheets(doc);
    const clampedIdx = Math.max(0, Math.min(sheets.length - 1, sheetIndex));
    const pageNums = sheets[clampedIdx];
    const s = doc.settings;

    const sheet = document.createElement('div');
    const isLandscape = s.orientation === 'landscape';
    const paperDim = getPaperDimensions(s.paperSize);
    const aspectW = isLandscape ? paperDim.height : paperDim.width;
    const aspectH = isLandscape ? paperDim.width : paperDim.height;
    sheet.style.setProperty('--sheet-ratio', String(aspectW / aspectH));
    sheet.className = [
      'preview-sheet',
      isLandscape ? 'sheet-landscape' : 'sheet-portrait',
      s.color ? '' : 'is-bw',
    ]
      .filter(Boolean)
      .join(' ');

    const isPdf =
      doc.file.type === 'application/pdf' ||
      doc.file.name.toLowerCase().endsWith('.pdf');

    if (doc.project) {
      sheet.classList.add('composed-sheet');
      sheet.append(PhotoLayout.draw(doc.project, { width: aspectW, height: aspectH }, clampedIdx, Math.max(0.5, maxCellWidth / aspectW), s.color));
      stageEl.replaceChildren(sheet);
      return;
    }
    const [columns, rows] = PhotoLayout.grid(s.pagesPerSheet);
    sheet.style.gridTemplateColumns = `repeat(${isLandscape ? rows : columns}, minmax(0, 1fr))`;
    sheet.style.gridTemplateRows = `repeat(${isLandscape ? columns : rows}, minmax(0, 1fr))`;

    const visiblePages = !isPdf && s.imageGridFill === 'repeat' ? Array(s.pagesPerSheet).fill(1) : pageNums;
    const cells = visiblePages.map((pageNum) => {
      const cell = document.createElement('div');
      cell.className = 'nup-cell';
      if (!isPdf) {
        const img = document.createElement('img');
        img.src = doc.objectUrl;
        img.alt = doc.file.name;
        cell.appendChild(img);
      } else if (doc.pdfDoc) {
        const canvas = document.createElement('canvas');
        cell.appendChild(canvas);
        if (s.pagesPerSheet > 1) {
          const tag = document.createElement('span');
          tag.className = 'nup-page-tag';
          tag.textContent = `p.${pageNum}`;
          cell.appendChild(tag);
        }
        void renderPdfPageToCanvas(doc.pdfDoc, pageNum, canvas, maxCellWidth).catch(() => {
          cell.innerHTML = `<div class="nup-fallback">Page ${pageNum}</div>`;
        });
      } else {
        cell.innerHTML = `<div class="nup-fallback">Page ${pageNum}</div>`;
      }
      return cell;
    });

    // Pad empty cells in N-up grid for visual sheet accuracy
    const totalSlots = s.pagesPerSheet;
    for (let i = visiblePages.length; i < totalSlots; i++) {
      const emptyCell = document.createElement('div');
      emptyCell.className = 'nup-cell';
      sheet.appendChild(emptyCell);
    }
    // Insert populated cells before empty slots
    for (let i = cells.length - 1; i >= 0; i--) {
      sheet.prepend(cells[i]);
    }

    if (stageEl.dataset.renderToken === token) {
      stageEl.innerHTML = '';
      stageEl.appendChild(sheet);
    }
  }

  async function renderThumbnail(doc) {
    const { totalSheets } = buildSheets(doc);
    if (doc.settings.duplex === '2-sided') {
      els.thumbDuplexBadge.hidden = false;
      els.thumbDuplexBadge.textContent = `2-sided • ${totalSheets} side${totalSheets > 1 ? 's' : ''}`;
    } else {
      els.thumbDuplexBadge.hidden = false;
      els.thumbDuplexBadge.textContent = `1-sided • ${totalSheets} sheet${totalSheets > 1 ? 's' : ''}`;
    }

    const cellWidth = doc.settings.pagesPerSheet > 1 ? 120 : 220;
    await renderSheetInto(doc, 0, els.thumbSheetStage, cellWidth);
  }

  function renderWorkspace() {
    const count = state.docs.length;
    const hasDocs = count > 0;
    const countLabel = `${count} ${count === 1 ? 'item' : 'items'}`;
    if (els.orderItemCount.textContent !== countLabel) els.orderItemCount.textContent = countLabel;
    els.emptyUploadCard.hidden = hasDocs || !machineId;
    els.workspaceSection.hidden = !hasDocs;
    els.stickyFooter.hidden = !hasDocs;
    if (editingRangeFor !== state.docs[state.activeIndex]) editingRangeFor = null;
    rangeForm.hidden = !editingRangeFor;
    els.btnRangeCustom.setAttribute('aria-expanded', String(Boolean(editingRangeFor)));

    if (!hasDocs) {
      return;
    }

    if (state.activeIndex >= state.docs.length) {
      state.activeIndex = state.docs.length - 1;
    }

    const doc = state.docs[state.activeIndex];
    photoEditor.render(doc);
    const totals = computeDocTotals(doc);

    els.docCounter.textContent = `${state.activeIndex + 1} / ${state.docs.length}`;
    els.activeDocName.textContent = doc.file.name;
    els.prevDocBtn.disabled = state.activeIndex === 0;
    els.nextDocBtn.disabled = state.activeIndex === state.docs.length - 1;
    els.activeDocPages.textContent = `${doc.pageCount} page${doc.pageCount > 1 ? 's' : ''} (${totals.billableSheets} billable)`;
    els.activeDocCost.textContent = formatInr(totals.amountPaise);

    void renderThumbnail(doc);

    // Sync settings controls to active doc
    const s = doc.settings;
    els.btn2Sided.disabled = !eligible({...s, duplex:'2-sided'});
    els.btnBw.disabled = !eligible({...s, color:false, duplex:'1-sided'});
    els.btnColor.disabled = !eligible({...s, color:true, duplex:'1-sided'});
    document.querySelector('#compatibilityNote').textContent = state.noConfiguredSizes ? '' : !eligible(s)
      ? 'No enabled printer is configured for these settings. Choose another paper size, colour or sides.'
      : doc.project?.kind !== 'id' && els.btn2Sided.disabled ? 'Double-sided printing is unavailable for this paper and colour.' : '';
    els.btnPortrait.closest('.settings-two-col').hidden = doc.project?.kind === 'id';
    els.moreToggleBtn.hidden = Boolean(doc.project);
    els.morePanel.hidden = Boolean(doc.project) || !state.moreExpanded;

    renderPaperSizeSelector(doc);
    els.copiesVal.textContent = String(s.copies);
    els.btnBw.classList.toggle('active', !s.color);
    els.btnColor.classList.toggle('active', s.color);
    if (state.supportsColor === false) {
      if (els.btnColor) els.btnColor.hidden = true;
      if (els.colorModeContainer) els.colorModeContainer.hidden = true;
      const colorRateSpan = els.colorRateEmptyContainer || (els.colorRateEmpty ? els.colorRateEmpty.closest('span') : null);
      if (colorRateSpan) colorRateSpan.hidden = true;
    } else {
      if (els.btnColor) els.btnColor.hidden = false;
      if (els.colorModeContainer) els.colorModeContainer.hidden = false;
      const colorRateSpan = els.colorRateEmptyContainer || (els.colorRateEmpty ? els.colorRateEmpty.closest('span') : null);
      if (colorRateSpan) colorRateSpan.hidden = false;
    }
    els.btn1Sided.classList.toggle('active', s.duplex === '1-sided');
    els.btn2Sided.classList.toggle('active', s.duplex === '2-sided');
    els.btnPortrait.classList.toggle('active', s.orientation === 'portrait');
    els.btnLandscape.classList.toggle('active', s.orientation === 'landscape');

    const standaloneImage = !doc.project && isImageFile(doc.file);
    document.getElementById('pagesPerSheetOptions').hidden = Boolean(doc.project) || (!standaloneImage && doc.pageCount <= 1);
    document.getElementById('gridLabel').textContent = standaloneImage
      ? 'Images per sheet' : s.duplex === '2-sided' ? 'Pages per side' : 'Pages per sheet';
    document.getElementById('imageFillField').hidden = !standaloneImage || s.pagesPerSheet === 1;
    document.getElementById('imageGridFill').value = s.imageGridFill || '';
    els.ppsGroup.value = String(s.pagesPerSheet);

    const isAll = !s.pageRange || s.pageRange.toLowerCase() === 'all';
    els.btnRangeAll.classList.toggle('active', isAll && !editingRangeFor);
    els.btnRangeCustom.classList.toggle('active', !isAll || Boolean(editingRangeFor));
    els.workspaceSection.querySelectorAll('.seg-btn').forEach(button => {
      button.setAttribute('aria-pressed', String(button.classList.contains('active')));
    });
    document.getElementById('pageModeGroup').hidden = doc.pageCount === 1;
    document.getElementById('rangeSummary').textContent = doc.pageCount === 1
      ? 'This document has one page.'
      : isAll ? `All ${doc.pageCount} pages` : `Selected pages: ${s.pageRange}`;

    if (els.docConfigBadges) {
      els.docConfigBadges.innerHTML = buildConfigBadgesHtml(s, doc.pageCount);
    }

    // Grand totals
    let grandPages = 0;
    let grandPaise = 0;
    for (const d of state.docs) {
      const t = computeDocTotals(d);
      grandPages += t.billableSheets;
      grandPaise += t.amountPaise;
    }
    const sheets = state.docs.reduce((sum, d) => {
      const sides = buildSheets(d).totalSheets;
      return sum + Math.ceil(sides / (d.settings.duplex === '2-sided' ? 2 : 1)) * d.settings.copies;
    }, 0);
    els.totalPagesLabel.textContent = `${sheets} sheet${sheets === 1 ? '' : 's'} · ${grandPages}`;
    els.totalCostLabel.textContent = formatInr(grandPaise);
    const needsChoice = state.docs.find(needsGridChoice);
    const gridChoiceNote = document.getElementById('gridChoiceNote');
    gridChoiceNote.hidden = !needsChoice;
    gridChoiceNote.textContent = needsChoice ? `Choose how to fill empty grid spaces for ${needsChoice.file.name}.` : '';
    els.payBtn.disabled = orderBlocked();
    els.payBtn.textContent = `Proceed To Pay`;
  }

  function renderPaperSizeSelector(doc) {
    if (!els.paperSizeGroup) return;
    const sizes = state.supportedPaperSizes;

    els.paperSizeGroup.innerHTML = '';

    sizes.forEach((size) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = doc.settings.paperSize === size;
      btn.className = 'seg-btn' + (isSelected ? ' active' : '');
      btn.dataset.size = size;
      btn.textContent = size;
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

      if (!isSelected) {
        btn.addEventListener('click', () => {
          if (doc.settings.paperSize !== size) {
            doc.settings.paperSize = size;
            renderWorkspace();
          }
        });
      }
      els.paperSizeGroup.appendChild(btn);
    });
  }

  // =========================================================================
  // Preview Modal
  // =========================================================================

  async function renderModalContent() {
    const doc = state.docs[state.activeIndex];
    if (!doc) return;

    const { totalSheets } = buildSheets(doc);
    if (state.modalPage > totalSheets) state.modalPage = totalSheets;
    if (state.modalPage < 1) state.modalPage = 1;

    els.modalDocTitle.textContent = `${doc.file.name} (${doc.settings.color ? 'Color' : 'B&W'})`;
    const cellWidth = doc.settings.pagesPerSheet > 1 ? 220 : 420;
    await renderSheetInto(doc, state.modalPage - 1, els.modalSheetStage, cellWidth);

    els.modalPageNav.hidden = false;
    els.modalPageLabel.textContent = formatSheetLabel(
      state.modalPage - 1,
      totalSheets,
      doc.settings.duplex
    );
    els.modalPrevPage.disabled = state.modalPage <= 1;
    els.modalNextPage.disabled = state.modalPage >= totalSheets;
  }

  // =========================================================================
  // Machine & Payment Flow
  // =========================================================================

  let lookupVersion = 0;
  let connectedLookup = false;
  let refreshPending = false;

  function displayConnection({ online, payments_ready, dev_mode }) {
    const blocked = !dev_mode && (!online || !payments_ready);
    if (blocked !== state.checkoutBlocked) {
      state.checkoutBlocked = blocked;
      els.payBtn.disabled = orderBlocked();
    }
    els.kioskStatus.textContent = online ? 'Online' : 'Offline';
    els.kioskStatus.className = online ? 'status-pill online' : 'status-pill offline';
    els.kioskOfflineBanner.hidden = !blocked && !state.noConfiguredSizes;
    els.kioskOfflineBanner.textContent = !online
      ? 'This kiosk is offline. Wait for it to reconnect before paying.'
      : state.noConfiguredSizes
        ? 'The kiosk owner needs to enable a printer and a matching paper size before checkout.'
        : 'Payments are not configured. Please contact the kiosk owner.';
  }

  function fetchMachineInfo() {
    return fetch(`/api/machines/${encodeURIComponent(machineId)}`, { cache: 'no-store' });
  }

  async function refreshConnection() {
    if (document.hidden || !connectedLookup || refreshPending) return;
    const version = lookupVersion;
    refreshPending = true;
    try {
      const response = await fetchMachineInfo();
      const data = await readJsonResponse(response, 'Status unavailable');
      if (version === lookupVersion) {
        const changed = updateCapabilities(data);
        displayConnection(data);
        if (changed && !state.currentJob && !uploading) renderWorkspace();
      }
    } catch {
      if (version === lookupVersion) {
        els.kioskStatus.textContent = 'Status unavailable';
        els.kioskStatus.className = 'status-pill';
        els.kioskOfflineBanner.hidden = true;
      }
    } finally {
      refreshPending = false;
    }
  }

  async function loadMachine() {
    const version = ++lookupVersion;
    connectedLookup = false;
    renderActiveOtps();
    ensureOtpPolling();
    if (!machineId) {
      els.kioskStatus.textContent = 'No Kiosk';
      els.kioskStatus.className = 'status-pill';
      els.shopName.textContent = 'Self-Service Cloud Print';
      els.kioskOfflineBanner.hidden = true;
      els.machineLookupCard.hidden = false;
      els.machineLookupActions.hidden = true;
      els.machineIdInput.value = '';
      els.emptyUploadCard.hidden = true;
      els.workspaceSection.hidden = true;
      els.stickyFooter.hidden = true;
      showError('');
      return;
    }

    els.kioskStatus.textContent = 'Checking…';
    els.kioskStatus.className = 'status-pill';
    els.machineLookupCard.hidden = true;
    els.machineLookupActions.hidden = true;
    els.kioskOfflineBanner.hidden = true;
    showError('');

    try {
      const res = await fetchMachineInfo();
      if (version !== lookupVersion) return;
      if (!res.ok && res.status !== 404) throw new Error('Relay unavailable');
      if (!res.ok) {
        els.kioskStatus.textContent = 'Not Found';
        els.kioskStatus.className = 'status-pill offline';
        els.machineIdInput.value = machineId;
        els.machineLookupCard.hidden = false;
        els.machineLookupActions.hidden = false;
        els.emptyUploadCard.hidden = true;
        els.workspaceSection.hidden = true;
        els.stickyFooter.hidden = true;
        showError(
          `Kiosk "${machineId}" was not found. Make sure the JetPrint Kiosk app is running and connected to this Cloud Relay, or enter a different Machine ID below.`
        );
        return;
      }
      const data = await readJsonResponse(res, 'Relay unavailable');
      if (version !== lookupVersion) return;
      state.pricing = data.pricing;
      updateCapabilities(data);
      els.shopName.textContent = data.pricing.shopName || `Kiosk ${machineId}`;
      els.bwRateEmpty.textContent = formatInr(data.pricing.bwPerPagePaise);
      els.colorRateEmpty.textContent = formatInr(data.pricing.colorPerPagePaise);
      els.bwRateBtn.textContent = formatInr(data.pricing.bwPerPagePaise);
      els.colorRateBtn.textContent = formatInr(data.pricing.colorPerPagePaise);

      const colorRateSpan = els.colorRateEmptyContainer || (els.colorRateEmpty ? els.colorRateEmpty.closest('span') : null);
      if (colorRateSpan) {
        colorRateSpan.hidden = !state.supportsColor;
      }
      if (els.colorRateEmpty) {
        els.colorRateEmpty.hidden = !state.supportsColor;
      }
      if (els.colorModeContainer) {
        els.colorModeContainer.hidden = !state.supportsColor;
      }
      if (els.btnColor) {
        els.btnColor.hidden = !state.supportsColor;
      }

      displayConnection(data);
      connectedLookup = true;
      renderWorkspace();
    } catch {
      if (version !== lookupVersion) return;
      els.kioskStatus.textContent = 'Relay unavailable';
      els.kioskStatus.className = 'status-pill offline';
      els.machineIdInput.value = machineId;
      els.machineLookupCard.hidden = false;
      els.machineLookupActions.hidden = false;
      els.emptyUploadCard.hidden = true;
      els.workspaceSection.hidden = true;
      els.stickyFooter.hidden = true;
      showError(
        'Unable to reach Cloud Relay server. Check your connection and retry, or enter a different Machine ID below.'
      );
    }
  }

  function loadRazorpayScript() {
    return new Promise((resolve, reject) => {
      if (window.Razorpay) return resolve();
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Failed to load Razorpay Checkout'));
      document.body.appendChild(script);
    });
  }

  function openRazorpayCheckout(job) {
    const options = {
      key: job.razorpay_key_id,
      amount: job.amount_paise,
      currency: job.currency || 'INR',
      name: state.pricing.shopName || 'JetPrint Kiosk',
      description: `${job.total_pages} billable page(s)`,
      order_id: job.order_id,
      config: {
        display: {
          blocks: {
            upi: {
              name: 'Pay via UPI (GPay, PhonePe, Paytm)',
              instruments: [{ method: 'upi' }],
            },
          },
          sequence: ['block.upi'],
          preferences: { show_default_blocks: true },
        },
      },
      handler: async (response) => {
        try {
          const res = await fetch(
            `/api/jobs/${encodeURIComponent(job.job_id)}/verify`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                razorpay_order_id: response?.razorpay_order_id,
                razorpay_payment_id: response?.razorpay_payment_id,
                razorpay_signature: response?.razorpay_signature,
              }),
            }
          );
          if (res.ok) {
            const data = await readJsonResponse(res, 'Relay unavailable');
            if (data.otp) {
              onPaymentConfirmed(job.job_id, data.otp);
              return;
            }
          }
          showError('Payment received; confirming with server…');
        } catch {
          showError('Payment received; confirming with server…');
        }
        ensureOtpPolling();
      },
    };
    const rzp = new window.Razorpay(options);
    rzp.open();
  }

  function onPaymentConfirmed(jobId, otp) {
    if (state.currentJob?.job_id !== jobId) return;
    showError('');
    const files = state.docs.map((d) => ({
      filename: d.file?.name || 'Document',
      pageCount: d.pageCount || 1,
      copies: d.settings?.copies || 1,
      colorMode: d.settings?.color ? 'color' : 'bw',
      color: Boolean(d.settings?.color),
      duplex: d.settings?.duplex || '1-sided',
      orientation: d.settings?.orientation || 'portrait',
      pagesPerSheet: d.settings?.pagesPerSheet || 1,
      pageRange: d.settings?.pageRange || 'all',
      paperSize: d.settings?.paperSize || 'A4',
    }));
    addActiveOtp(jobId, otp, machineId, files);
    state.docs.forEach((d) => URL.revokeObjectURL(d.objectUrl));
    state.docs = [];
    state.activeIndex = 0;
    state.currentJob = null;
    els.paymentSection.hidden = true;
    els.devPayBtn.disabled = false;
    els.devPayBtn.textContent = 'Simulate UPI Payment (GPay / PhonePe / Paytm)';
    renderWorkspace();
  }

  // =========================================================================
  // Event Listeners
  // =========================================================================

  els.machineForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = els.machineIdInput.value.trim();
    if (!val) return;
    showError('');
    machineId = val;
    const url = new URL(window.location.href);
    url.searchParams.set('machine_id', machineId);
    window.history.replaceState({}, '', url.toString());
    updateServiceLinks();
    void loadMachine();
  });

  els.retryMachineBtn.addEventListener('click', () => {
    if (!machineId) return;
    void loadMachine();
  });

  els.clearMachineBtn.addEventListener('click', () => {
    machineId = '';
    const url = new URL(window.location.href);
    url.searchParams.delete('machine_id');
    window.history.replaceState({}, '', url.toString());
    updateServiceLinks();
    void loadMachine();
    els.machineIdInput.focus();
  });

  const openOrderActions = () => els.orderActions.showModal();
  els.addToOrder.addEventListener('click', openOrderActions);
  els.dropzone.addEventListener('click', openOrderActions);
  document.getElementById('printFilesAction').addEventListener('click', () => {
    els.orderActions.close();
    els.fileInput.click();
  });

  els.fileInput.addEventListener('change', (e) => {
    if (e.target.files) {
      void addFiles(e.target.files);
      e.target.value = '';
    }
  });

  els.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.dropzone.classList.add('dragover');
  });
  els.dropzone.addEventListener('dragleave', (e) => {
    if (!els.dropzone.contains(e.relatedTarget)) els.dropzone.classList.remove('dragover');
  });
  els.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('dragover');
    if (e.dataTransfer?.files) {
      void addFiles(e.dataTransfer.files);
    }
  });

  els.prevDocBtn.addEventListener('click', () => {
    if (state.activeIndex > 0) {
      state.activeIndex -= 1;
      renderWorkspace();
    }
  });

  els.nextDocBtn.addEventListener('click', () => {
    if (state.activeIndex < state.docs.length - 1) {
      state.activeIndex += 1;
      renderWorkspace();
    }
  });

  els.deleteDocBtn.addEventListener('click', () => {
    const removed = state.docs.splice(state.activeIndex, 1)[0];
    if (removed?.objectUrl) URL.revokeObjectURL(removed.objectUrl);
    if (state.activeIndex >= state.docs.length && state.activeIndex > 0) {
      state.activeIndex -= 1;
    }
    renderWorkspace();
  });

  els.copiesMinus.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc && doc.settings.copies > 1) {
      doc.settings.copies -= 1;
      renderWorkspace();
    }
  });

  els.copiesPlus.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc && doc.settings.copies < 100) {
      doc.settings.copies += 1;
      renderWorkspace();
    }
  });

  els.btnBw.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc) {
      doc.settings.color = false;
      renderWorkspace();
    }
  });

  els.btnColor.addEventListener('click', () => {
    if (state.supportsColor === false) return;
    const doc = state.docs[state.activeIndex];
    if (doc) {
      doc.settings.color = true;
      renderWorkspace();
    }
  });

  els.btn1Sided.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc) {
      doc.settings.duplex = '1-sided';
      renderWorkspace();
    }
  });

  els.btn2Sided.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc) {
      doc.settings.duplex = '2-sided';
      renderWorkspace();
    }
  });

  els.btnPortrait.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc) {
      doc.settings.orientation = 'portrait';
      renderWorkspace();
    }
  });

  els.btnLandscape.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc) {
      doc.settings.orientation = 'landscape';
      renderWorkspace();
    }
  });

  els.moreToggleBtn.addEventListener('click', () => {
    state.moreExpanded = !state.moreExpanded;
    els.morePanel.hidden = !state.moreExpanded;
    if (!state.moreExpanded && editingRangeFor) {
      editingRangeFor = null;
      renderWorkspace();
    }
    els.moreToggleBtn.setAttribute('aria-expanded', String(state.moreExpanded));
    els.moreToggleIcon.textContent = state.moreExpanded ? '▴' : '▾';
  });

  els.ppsGroup.replaceChildren(...PhotoLayout.counts.map(count => new Option(`${count} per sheet`, String(count))));
  document.getElementById('imageGridFill').addEventListener('change', (event) => {
    const doc = state.docs[state.activeIndex];
    if (!doc || doc.project || !isImageFile(doc.file)) return;
    doc.settings.imageGridFill = event.target.value;
    renderWorkspace();
  });

  els.ppsGroup.addEventListener('change', () => {
    const doc = state.docs[state.activeIndex];
    if (!doc || doc.project) return;
    doc.settings.pagesPerSheet = Number(els.ppsGroup.value);
    renderWorkspace();
  });

  els.btnRangeAll.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc) {
      editingRangeFor = null;
      doc.settings.pageRange = 'all';
      renderWorkspace();
    }
  });

  const rangeForm = document.getElementById('rangeForm');
  let editingRangeFor = null;
  const pageGrid = document.getElementById('pageGrid');
  const applyRange = document.getElementById('applyRange');
  const groupSize = 24;
  let groupStart = 1;
  let draftPages = [];

  function formatPageSelection(pages) {
    const runs = [];
    for (let i = 0; i < pages.length; i++) {
      const first = pages[i];
      while (i + 1 < pages.length && pages[i + 1] === pages[i] + 1) i++;
      runs.push(first === pages[i] ? String(first) : `${first}-${pages[i]}`);
    }
    return runs.join(', ');
  }

  function updateRangeDraft() {
    const doc = state.docs[state.activeIndex];
    const value = els.pageRangeInput.value.trim().replace(/[–—]/g, '-');
    let error = '';
    if (value) {
      for (const part of value.split(',')) {
        const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part.trim());
        if (!match) {
          error = 'Separate pages with commas. Use a hyphen for a range.';
          break;
        }
        if ([match[1], match[2] ?? match[1]].some(n => Number(n) < 1 || Number(n) > doc.pageCount)) {
          error = `Enter page numbers from 1 to ${doc.pageCount}.`;
          break;
        }
      }
    }
    draftPages = value && !error ? getSelectedPageList(value, doc.pageCount) : [];
    const selected = new Set(draftPages);
    els.pageRangeInput.setAttribute('aria-invalid', String(Boolean(error)));
    document.getElementById('rangeFeedback').textContent = error || (selected.size
      ? `${selected.size} of ${doc.pageCount} pages selected`
      : 'Tap a page below or enter a range above.');
    applyRange.disabled = !selected.size;
    for (const button of pageGrid.children) {
      button.setAttribute('aria-pressed', String(selected.has(Number(button.value))));
    }
  }

  function showPageGroup() {
    const count = state.docs[state.activeIndex].pageCount;
    const end = Math.min(groupStart + groupSize - 1, count);
    pageGrid.replaceChildren();
    for (let page = groupStart; page <= end; page++) {
      const button = document.createElement('button');
      button.type = 'button';
      button.value = String(page);
      button.textContent = String(page);
      button.setAttribute('aria-label', `Page ${page}`);
      pageGrid.append(button);
    }
    document.getElementById('rangePager').hidden = count <= groupSize;
    document.getElementById('prevPageGroup').disabled = groupStart === 1;
    document.getElementById('nextPageGroup').disabled = end === count;
    document.getElementById('pageGroupLabel').textContent = `${groupStart}–${end} of ${count}`;
    updateRangeDraft();
  }

  els.btnRangeCustom.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (editingRangeFor === doc) return;
    editingRangeFor = doc;
    groupStart = 1;
    els.pageRangeInput.value = doc.settings.pageRange === 'all' ? '' : doc.settings.pageRange;
    showPageGroup();
    renderWorkspace();
  });
  els.pageRangeInput.addEventListener('input', updateRangeDraft);
  pageGrid.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const page = Number(button.value);
    const pages = draftPages.includes(page)
      ? draftPages.filter(n => n !== page)
      : [...draftPages, page].sort((a, b) => a - b);
    els.pageRangeInput.value = formatPageSelection(pages);
    updateRangeDraft();
  });
  document.getElementById('prevPageGroup').addEventListener('click', () => {
    groupStart -= groupSize;
    showPageGroup();
  });
  document.getElementById('nextPageGroup').addEventListener('click', () => {
    groupStart += groupSize;
    showPageGroup();
  });
  function finishRangeEdit() {
    editingRangeFor = null;
    renderWorkspace();
    els.btnRangeCustom.focus();
  }
  document.getElementById('cancelRange').addEventListener('click', finishRangeEdit);
  rangeForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!draftPages.length) return;
    state.docs[state.activeIndex].settings.pageRange = formatPageSelection(draftPages);
    finishRangeEdit();
  });

  // Preview Modal events
  els.openPreviewBtn.addEventListener('click', () => {
    state.modalPage = 1;
    els.previewModal.showModal();
    void renderModalContent();
  });

  els.closePreviewBtn.addEventListener('click', () => {
    els.previewModal.close();
  });

  els.modalPrevPage.addEventListener('click', () => {
    if (state.modalPage > 1) {
      state.modalPage -= 1;
      void renderModalContent();
    }
  });

  els.modalNextPage.addEventListener('click', () => {
    const doc = state.docs[state.activeIndex];
    if (doc) {
      const { totalSheets } = buildSheets(doc);
      if (state.modalPage < totalSheets) {
        state.modalPage += 1;
        void renderModalContent();
      }
    }
  });

  let uploading = false;
  // Payment events
  els.payBtn.addEventListener('click', async () => {
    if (!state.docs.length || uploading || orderBlocked()) return;
    uploading = true;
    els.workspaceSection.inert = true;
    els.addToOrder.disabled = true;
    showError('');
    els.payBtn.disabled = true;
    els.payBtn.textContent = 'Uploading…';

    try {
      const form = new FormData();
      form.append('machine_id', machineId);
      form.append('paper_size', state.docs[0]?.settings?.paperSize || 'A4');
      form.append(
        'per_file_settings',
        JSON.stringify(state.docs.map(d => d.project ? { ...d.settings, photoLayout: true } : d.settings))
      );
      for (const d of state.docs) {
        form.append('files', await fileForPrint(d));
      }

      const res = await fetch('/api/jobs', {
        method: 'POST',
        body: form,
      });
      const data = await readJsonResponse(res, 'Upload failed');

      state.currentJob = data;
      els.workspaceSection.hidden = true;
      els.stickyFooter.hidden = true;
      els.paymentSection.hidden = false;

      if (data.dev_mode) {
        els.paymentSummary.textContent = `${data.files.length} document(s) • ${data.total_pages} billable page(s) • Total ${formatInr(data.amount_paise)}`;
        els.devPayBox.hidden = false;
        els.razorpayWaitingBox.hidden = true;
      } else {
        els.devPayBox.hidden = true;
        els.razorpayWaitingBox.hidden = false;
        await loadRazorpayScript();
        if (state.currentJob !== data) return;
        addActiveOtp(data.job_id, null, machineId);
        openRazorpayCheckout(data);
      }
    } catch (err) {
      state.currentJob = null;
      els.paymentSection.hidden = true;
      showError(err instanceof Error ? err.message : 'Upload failed');
      renderWorkspace();
    } finally {
      uploading = false;
      els.workspaceSection.inert = false;
      els.addToOrder.disabled = false;
    }
  });

  els.devPayBtn.addEventListener('click', async () => {
    if (!state.currentJob) return;
    els.devPayBtn.disabled = true;
    els.devPayBtn.textContent = 'Processing…';
    try {
      const res = await fetch(
        `/api/dev/jobs/${encodeURIComponent(state.currentJob.job_id)}/pay`,
        { method: 'POST' }
      );
      const data = await readJsonResponse(res, 'Dev payment failed');
      onPaymentConfirmed(data.job_id, data.otp);
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Payment failed');
      els.devPayBtn.disabled = false;
      els.devPayBtn.textContent = 'Simulate UPI Payment (GPay / PhonePe / Paytm)';
    }
  });

  els.reopenRazorpayBtn.addEventListener('click', () => {
    if (state.currentJob && !state.currentJob.dev_mode) {
      openRazorpayCheckout(state.currentJob);
    }
  });

  els.cancelPayBtn.addEventListener('click', () => {
    state.currentJob = null;
    els.paymentSection.hidden = true;
    renderWorkspace();
  });

  document.addEventListener('visibilitychange', refreshConnection);
  window.addEventListener('online', refreshConnection);
  window.setInterval(refreshConnection, 15_000);

  // Init
  updateServiceLinks();
  state.activeOtps = loadStoredOtps();
  saveStoredOtps();
  renderActiveOtps();
  ensureOtpPolling();
  void pollActiveOtps();
  void loadMachine();
})();
