import { UIManager } from '../components/UI/UIManager.js';
import { StateStore } from './StateStore.js';
import { UndoManager } from './UndoManager.js';
import { ExportService } from '../services/ExportService.js';
import { PersistenceService } from '../services/PersistenceService.js';
import { toast } from '../components/Toast.js';
import { PDFProcessor } from '../services/PDFProcessor.js';

import { GRID_DIMENSION_MAX, GRID_DIMENSION_MIN } from '../utils/config.js';
import { parseBoundedInteger, resizeAndFillArray, runWithConcurrencyLimit } from '../utils/helpers.js';
import { classifyFileKind, SUPPORTED_UPLOAD_MESSAGE, UNSUPPORTED_UPLOAD_TITLE } from '../utils/fileValidation.js';
import { BookletPreview } from '../components/BookletPreview.js';
import { PrintPreviewModal } from '../components/PrintPreviewModal.js';
import { SinglePageEditor } from '../components/SinglePageEditor.js';
import { getFontCssFamily } from '../utils/fonts.js';
import { showPressStamp } from '../components/UI/PressStamp.js';

export class AppController {
  constructor() {
    this.state = new StateStore();
    this.undoManager = new UndoManager();
    this.pdfProcessor = new PDFProcessor();
    this.ui = new UIManager();
    this.exportService = new ExportService(this.ui, this.state);
    this.persistence = new PersistenceService();
    this.viewer3d = null;
    this.bookletPreview = null;
    this.printPreviewModal = null;
    this.singlePageEditor = null;
    this.zine3dViewerClassPromise = null;
    this.previewAssetUrls = [];
    this._isRestoringSession = false;

    if (typeof this.ui?.normalizeGridInputs === 'function') {
      const initialGrid = this.ui.normalizeGridInputs();
      if (initialGrid?.rows && initialGrid?.cols) {
        this.state.gridSize = initialGrid;
        if (initialGrid.rows === 2 && initialGrid.cols === 4) {
          this.state.layoutPresetId = 'mini-8';
        }
      }
    }

    this.init();
  }

  async init() {
    try {
      await this.pdfProcessor.initialize();
      this.setupEventListeners();
      if (this.persistence && this.persistence.hasSavedSession()) {
        if (typeof indexedDB === 'undefined') {
          this.warnSessionNotRestored();
        } else {
          const restoredOk = await this.tryRestoreSession();
          if (restoredOk) {
            this.ui.setStatus('Restored saved session', 'info');
          }
        }
      }
      this.ui.syncPaperSettings({
        paperSize: this.state.paperSize,
        orientation: this.state.orientation,
        paperColor: this.state.paperColor || '#ffffff'
      });
      this.renderCurrentLayout();
      if (!this.state.isProcessingQueue && this.state.fileQueue.length === 0 && !this.persistence?.hasSavedSession?.()) {
        this.ui.setStatus('');
      }
    } catch (error) {
      toast.error('Initialization Failed', error.message || 'Zine-ify could not start. Reload the page to try again.');
    }
  }

  warnSessionNotRestored() {
    // Pages may be missing entirely or only partly restored, so don't claim the workspace is empty.
    toast.warning('Saved Session Not Restored', 'Your last session could not be fully restored. Check the pages, or upload your files again.');
  }

  async tryRestoreSession() {
    if (!this.persistence || typeof indexedDB !== 'undefined' === false) {
      return false;
    }
    try {
      if (!this.persistence.hasSavedSession()) {
        return false;
      }
      this._isRestoringSession = true;
      const restored = await this.persistence.restore(this.pdfProcessor);
      if (!restored || !Array.isArray(restored.allPageImages) || !restored.allPageImages.some(Boolean)) {
        this.warnSessionNotRestored();
        return false;
      }

      if (restored.gridSize?.rows && restored.gridSize?.cols) {
        this.state.gridSize = {
          rows: restored.gridSize.rows,
          cols: restored.gridSize.cols
        };
      }
      if (restored.layoutPresetId) {
        this.state.layoutPresetId = restored.layoutPresetId;
      }
      if (restored.paperSize) {
        this.state.paperSize = restored.paperSize;
      }
      if (restored.orientation) {
        this.state.orientation = restored.orientation;
      }
      if (Number.isFinite(restored.margin)) {
        this.state.margin = restored.margin;
      }
      if (restored.customPaper) {
        this.state.customPaper = { ...this.state.customPaper, ...restored.customPaper };
      }
      if (restored.guideToggles && typeof restored.guideToggles === 'object') {
        this.state.guideToggles = { ...this.state.guideToggles, ...restored.guideToggles };
      }
      if (restored.paperColor) {
        this.state.paperColor = restored.paperColor;
      }
      if (restored.pageTexts && typeof restored.pageTexts === 'object') {
        this.state.pageTexts = structuredClone(restored.pageTexts);
      }

      this.state.allPageImages = restored.allPageImages;
      this.state.pageFlips = restored.pageFlips || {};
      this.state.pageRotations = restored.pageRotations || {};
      this.state.pageZooms = restored.pageZooms || {};
      this.state.pageTransforms = restored.pageTransforms || {};
      this.state.totalPages = this.state.getFilledPageCount();
      await this.fillBlankSlots();
      return true;
    } catch {
      this.warnSessionNotRestored();
      return false;
    } finally {
      this._isRestoringSession = false;
    }
  }

  scheduleSessionSave() {
    if (this._isRestoringSession || !this.persistence || typeof indexedDB === 'undefined') {
      return;
    }
    this.persistence.scheduleSave(this.state);
  }

  setupEventListeners() {
    this._setupLayoutAndGridEvents();
    this._setupPageManipulationEvents();
    this._setupActionAndExportEvents();
    this._setupPaperSettingsEvents();
    this._setupGuidedAndSampleEvents();
    this._setupKeyboardShortcuts();
  }

  _setupLayoutAndGridEvents() {
    this.ui.on('fileSelected', (file) => this.handleFileSelected(file));
    this.ui.on('gridSizeChanged', (data) => this.handleGridSizeChanged(data));
    this.ui.on('layoutPresetChanged', (data) => this.handleLayoutPresetChanged(data));
    this.ui.on('pageNumbersToggled', () => this.renderCurrentLayout());
    this.ui.on('removeUploadedFile', (index) => this.handleRemoveUploadedFile(index));
  }

  _setupPageManipulationEvents() {
    this.ui.on('pageFlipped', (i) => this.handlePageFlipped(i));
    this.ui.on('pageRotated', (i) => this.handlePageRotated(i, 90));
    this.ui.on('pageCropToggled', (i) => this.handlePageCropToggled(i));
    this.ui.on('pageZoomDelta', ({ index, delta }) => this.handlePageZoomDelta(index, delta));
    this.ui.on('pagePanChanged', ({ index, pan, committed }) => this.handlePagePanChanged(index, pan, committed));
    this.ui.on('pageFramingReset', (index) => this.handlePageFramingReset(index));
    this.ui.on('pageDuplicated', (i) => this.handlePageDuplicated(i));
    this.ui.on('pageRemoved', (i) => this.handlePageRemoved(i));
    this.ui.on('pagesSwapped', (data) => this.handlePagesSwapped(data));
    this.ui.on('pageAddTextRequested', (index) => this.handlePageAddText(index));
    this.ui.on('pageEditorRequested', (payload) => this.handleOpenPageEditor(payload));
    this.ui.on('pageTextUpdated', ({ pageIndex, stickerId, patch }) => this.handlePageTextUpdated(pageIndex, stickerId, patch));
    this.ui.on('pageTextRemoved', ({ pageIndex, stickerId }) => this.handlePageTextRemoved(pageIndex, stickerId));
  }

  _setupActionAndExportEvents() {
    this.ui.on('print', () => this.handlePrint());
    this.ui.on('export', () => this.handleExport());
    this.ui.on('view3d', () => this.handleView3d());
    this.ui.on('clearAll', () => this.handleClearAll());
    this.ui.on('foldProgress', (value) => this.handleFoldProgress(value));
    this.ui.on('bookletSpreadChanged', (spreadIndex) => this.handleBookletSpreadChanged(spreadIndex));
    this.ui.on('undo', () => this.handleUndo());
    this.ui.on('redo', () => this.handleRedo());
  }

  _setupPaperSettingsEvents() {
    this.ui.on('paperSizeChanged', (data) => this.handlePaperSettingsChanged(data));
    this.ui.on('orientationChanged', (data) => this.handlePaperSettingsChanged(data));
    this.ui.on('paperColorChanged', async (color) => {
      this.state.setPaperColor(color);
      if (this.state._blankPageUrl) {
        await this.ensureBlankPageUrl();
      }
      this.state.resetWorkflowStatus();
      this.renderCurrentLayout();
    });
    this.ui.on('marginChanged', (data) => {
      this.state.margin = data.margin;
      this.state.resetWorkflowStatus();
      this.renderCurrentLayout();
    });
  }

  _setupGuidedAndSampleEvents() {
    this.ui.on('stepChanged', (step) => {
      this.state.activeStep = step;
      if (step === 'fold') {
        void this.handleView3d({ autoPopulateIfEmpty: true });
      }
      this.updateWorkspaceUi();
    });

    this.ui.on('foldInspectorModeChanged', () => {
      requestAnimationFrame(() => {
        this.viewer3d?.refreshLayout?.();
      });
    });

    this.ui.on('guideToggleChanged', ({ key, enabled }) => {
      this.state.setGuideToggle(key, enabled);
    });

    this.ui.on('addSingleBlankPageRequested', async () => {
      this._pushSnapshot('Blank page added');
      const blankUrl = await this.ensureBlankPageUrl();
      let emptyIdx = this.state.allPageImages.findIndex((url) => !url);
      if (emptyIdx === -1) {
        const nextLen = this.state.allPageImages.length + (this.state.gridSize.rows * this.state.gridSize.cols);
        this.state.allPageImages = resizeAndFillArray(this.state.allPageImages, nextLen);
        emptyIdx = this.state.allPageImages.findIndex((url) => !url);
      }
      if (emptyIdx !== -1) {
        this.state.allPageImages[emptyIdx] = blankUrl;
      }
      this.state.totalPages = Math.max(this.state.totalPages, emptyIdx + 1);
      this.renderCurrentLayout();
      toast.info('Blank page added', `Placed blank page in slot ${emptyIdx + 1}`);
    });

    this.ui.on('fillBlankSlotsRequested', async () => {
      this._pushSnapshot('Empty slots filled with blanks');
      await this.fillBlankSlots({ forceAllEmpty: true });
      this.renderCurrentLayout();
      toast.info('Empty slots filled', 'All open slots filled with blank pages');
    });

    this.ui.on('loadSampleZineRequested', () => {
      void this.handleLoadSampleZine();
    });

    this.ui.on('flipAllPagesRequested', () => {
      const nonEmptyCount = this.state.getNonEmptySlotCount();
      if (!nonEmptyCount) {
        return;
      }
      this._pushSnapshot('All pages flipped 180°');
      for (let i = 0; i < this.state.allPageImages.length; i++) {
        if (this.state.allPageImages[i]) {
          this.state.pageFlips[i] = !this.state.pageFlips[i];
          this.state.pageRotations[i] = this.state.pageFlips[i] ? 180 : 0;
        }
      }
      this.renderCurrentLayout();
    });
  }

  async handleLoadSampleZine() {
    const slotCount = Math.max(8, this.state.gridSize.rows * this.state.gridSize.cols);
    this._pushSnapshot('Loaded sample zine');
    this.ui.modal.showProgress(true, 'Generating sample zine...', '0%');

    try {
      this.prepareLayoutForTotalPages(slotCount);
      const samplePages = [
        { num: 1, role: 'FRONT COVER', title: 'CUT & FOLD', subtitle: 'A DIY Pocket Field Guide to Single-Sheet Zines', accent: '#e02424', bg: '#fbf6ec', motif: 'burst' },
        { num: 2, role: 'PAGE 02 · MANIFESTO', title: '1 SHEET = 8 PAGES', subtitle: 'No staples. No glue. Just one horizontal center slit and three crisp creases.', accent: '#181512', bg: '#f7f1e3', motif: 'grid' },
        { num: 3, role: 'PAGE 03 · IMPOSITION', title: 'WHY TOP ROW FLIPS', subtitle: 'Pages 5, 4, 3, and 2 print upside-down so they land upright when folded.', accent: '#c81e1e', bg: '#fbf6ec', motif: 'arrows' },
        { num: 4, role: 'PAGE 04 · THE CREASE', title: 'EIGHT EQUAL PANELS', subtitle: 'Fold widthwise, then fold outer edges to the center line to score 8 panels.', accent: '#181512', bg: '#f5efe0', motif: 'fold' },
        { num: 5, role: 'PAGE 05 · THE SLIT', title: 'CENTER CUT LINE', subtitle: 'Cut only the middle two panels along the red dashed cut guide.', accent: '#e02424', bg: '#fbf6ec', motif: 'scissors' },
        { num: 6, role: 'PAGE 06 · DIAMOND', title: 'PUSH ENDS INWARD', subtitle: 'Fold lengthwise like a hotdog and push outer edges together into a star.', accent: '#181512', bg: '#f7f1e3', motif: 'diamond' },
        { num: 7, role: 'PAGE 07 · PRESS CHECK', title: 'PRESS CHECK', subtitle: 'Eight panels arranged in sequence. Ready for high-resolution print.', accent: '#c81e1e', bg: '#fbf6ec', motif: 'check' },
        { num: 8, role: 'BACK COVER · COLOPHON', title: 'ZINE-IFY PRESS', subtitle: 'Printed at 100% scale · Single-sided sheet · Ready for xerox & risograph.', accent: '#181512', bg: '#f3ecdc', motif: 'stamp' }
      ];

      for (let i = 0; i < slotCount; i++) {
        const spec = samplePages[i % samplePages.length];
        const pageNumber = i + 1;
        const canvas = this._renderSampleZinePageCanvas({
          ...spec,
          num: pageNumber,
          role: i < 8 ? spec.role : `PAGE ${String(pageNumber).padStart(2, '0')}`
        });
        const url = await this.pdfProcessor.canvasToBlob(canvas);
        const existingUrl = this.state.allPageImages[i];
        if (existingUrl && existingUrl !== this.state._blankPageUrl) {
          this.pdfProcessor.revokeBlobUrl(existingUrl);
        }
        this.state.allPageImages[i] = url;
        this.state.pageFlips[i] = false;
        if (this.state.pageRotations) {
          this.state.pageRotations[i] = 0;
        }
        this.state.pageZooms[i] = false;
      }

      this.state.totalPages = this.state.getFilledPageCount();
      this.state.resetWorkflowStatus();
      this.renderCurrentLayout();
      this.ui.setStatus(`Loaded ${slotCount}-page sample zine`, 'success');
      toast.success('Sample Zine Loaded', 'Try dragging pages, toggling Upright View, or clicking Preview Fold!');
    } catch (err) {
      toast.error('Sample Load Failed', err?.message || 'Could not generate sample zine');
    } finally {
      this.ui.modal.showProgress(false);
    }
  }

  _renderSampleZinePageCanvas({ num, role, title, subtitle, accent, bg, motif }) {
    const canvas = document.createElement('canvas');
    const w = 800;
    const h = 1130;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');

    // Warm newsprint background
    ctx.fillStyle = bg || '#fbf6ec';
    ctx.fillRect(0, 0, w, h);

    // Subtle halftone dot matrix
    ctx.fillStyle = 'rgba(24, 21, 18, 0.055)';
    for (let y = 28; y < h - 28; y += 22) {
      for (let x = 28; x < w - 28; x += 22) {
        ctx.beginPath();
        ctx.arc(x, y, 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Outer double press border
    ctx.strokeStyle = '#181512';
    ctx.lineWidth = 6;
    ctx.strokeRect(36, 36, w - 72, h - 72);
    ctx.lineWidth = 2;
    ctx.strokeRect(48, 48, w - 96, h - 96);

    // Top charcoal cutout header bar
    ctx.fillStyle = '#181512';
    ctx.fillRect(68, 72, w - 136, 68);
    ctx.fillStyle = accent || '#e02424';
    ctx.fillRect(68, 134, w - 136, 8);

    // Role label in header
    ctx.fillStyle = '#fbf6ec';
    ctx.font = '700 22px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(role, 92, 114);

    // Page number in header right
    ctx.textAlign = 'right';
    ctx.fillStyle = '#ff6b6b';
    ctx.font = '700 24px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(`P${num}`, w - 92, 115);

    // Center graphic illustration area
    const cx = w / 2;
    const cy = 470;
    ctx.save();
    ctx.translate(cx, cy);

    if (motif === 'burst') {
      ctx.fillStyle = accent;
      ctx.beginPath();
      const spikes = 16;
      for (let i = 0; i < spikes * 2; i++) {
        const r = i % 2 === 0 ? 175 : 115;
        const angle = (i * Math.PI) / spikes;
        const x = Math.cos(angle) * r;
        const y = Math.sin(angle) * r;
        if (i === 0) { ctx.moveTo(x, y); } else { ctx.lineTo(x, y); }
      }
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = 5;
      ctx.strokeStyle = '#181512';
      ctx.stroke();

      ctx.fillStyle = '#fbf6ec';
      ctx.font = '700 54px "Fraunces", Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillText('ZINE', 0, 8);
      ctx.font = '700 26px "Plus Jakarta Sans", sans-serif';
      ctx.fillText('ISSUE #01', 0, 44);
    } else if (motif === 'grid') {
      ctx.strokeStyle = '#181512';
      ctx.lineWidth = 5;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(-210, -130, 420, 260);
      ctx.strokeRect(-210, -130, 420, 260);
      ctx.setLineDash([10, 8]);
      for (let c = -1; c <= 1; c++) {
        ctx.beginPath();
        ctx.moveTo(c * 105, -130);
        ctx.lineTo(c * 105, 130);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(-210, 0);
      ctx.lineTo(210, 0);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = '#e02424';
      ctx.lineWidth = 8;
      ctx.beginPath();
      ctx.moveTo(-105, 0);
      ctx.lineTo(105, 0);
      ctx.stroke();
    } else if (motif === 'arrows' || motif === 'fold') {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(0, 0, 140, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#181512';
      ctx.font = '700 68px "Fraunces", Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillText(motif === 'arrows' ? '180°' : '8×', 0, 24);
    } else if (motif === 'scissors' || motif === 'diamond') {
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.moveTo(0, -150);
      ctx.lineTo(150, 0);
      ctx.lineTo(0, 150);
      ctx.lineTo(-150, 0);
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = 5;
      ctx.strokeStyle = '#181512';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 44px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(motif === 'scissors' ? 'CUT SLIT' : 'FOLD IN', 0, 15);
    } else {
      ctx.strokeStyle = '#181512';
      ctx.lineWidth = 6;
      ctx.strokeRect(-155, -155, 310, 310);
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(0, 0, 105, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fbf6ec';
      ctx.font = '700 48px "Fraunces", Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillText(`0${num}`, 0, 18);
    }
    ctx.restore();

    // Editorial Headline & Copy
    ctx.fillStyle = '#181512';
    ctx.textAlign = 'center';
    ctx.font = '700 48px "Fraunces", Georgia, serif';
    ctx.fillText(title, w / 2, 760);

    // Divider line
    ctx.fillStyle = accent || '#e02424';
    ctx.fillRect(w / 2 - 80, 790, 160, 6);

    // Wrapped subtitle
    ctx.fillStyle = '#3a332c';
    ctx.font = '600 26px "Plus Jakarta Sans", sans-serif';
    const words = (subtitle || '').split(' ');
    let line = '';
    let y = 850;
    for (let n = 0; n < words.length; n++) {
      const testLine = line + words[n] + ' ';
      if (ctx.measureText(testLine).width > w - 180 && n > 0) {
        ctx.fillText(line.trim(), w / 2, y);
        line = words[n] + ' ';
        y += 38;
      } else {
        line = testLine;
      }
    }
    if (line.trim()) {
      ctx.fillText(line.trim(), w / 2, y);
    }

    // Bottom folio footer
    ctx.fillStyle = '#181512';
    ctx.font = '700 22px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(`— PAGE ${num} OF 8 —`, w / 2, h - 78);

    return canvas;
  }

  _setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        this.handleUndo();
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
        e.preventDefault();
        this.handleRedo();
      }
    });
  }

  handleRemoveUploadedFile(index) {
    if (index < 0 || index >= this.state.uploadedFiles.length) {
      return;
    }
    this.state.uploadedFiles.splice(index, 1);
    this.ui.updateUploadedFilesList(this.state.uploadedFiles);
  }

  _buildCurrentSnapshot(description = 'Workspace change') {
    return {
      description,
      allPageImages: [...this.state.allPageImages],
      pageFlips: { ...this.state.pageFlips },
      pageRotations: { ...(this.state.pageRotations || {}) },
      pageZooms: { ...this.state.pageZooms },
      pageTransforms: structuredClone(this.state.pageTransforms || {}),
      pageTexts: structuredClone(this.state.pageTexts || {}),
      layoutPresetId: this.state.layoutPresetId,
      gridSize: { ...this.state.gridSize }
    };
  }

  _pushSnapshot(description, { onPrune = null } = {}) {
    this.undoManager.push({
      ...this._buildCurrentSnapshot(description),
      onPrune
    });
  }

  _restoreSnapshot(snapshot) {
    this.state.allPageImages = snapshot.allPageImages;
    this.state.pageFlips = snapshot.pageFlips;
    this.state.pageRotations = { ...(snapshot.pageRotations || {}) };
    this.state.pageZooms = snapshot.pageZooms;
    this.state.pageTransforms = structuredClone(snapshot.pageTransforms || {});
    this.state.pageTexts = structuredClone(snapshot.pageTexts || {});
    this.state.layoutPresetId = snapshot.layoutPresetId || this.state.layoutPresetId;
    this.state.gridSize = { ...this.state.gridSize, ...(snapshot.gridSize || {}) };
    this.state.totalPages = this.state.getFilledPageCount();
    this.state.resetWorkflowStatus();
    this.renderCurrentLayout();
  }

  handleUndo() {
    if (this.undoManager.isEmpty) {
      toast.info('Nothing to Undo', 'No recent actions to undo.');
      return;
    }

    const currentSnapshot = this._buildCurrentSnapshot();
    const snapshot = this.undoManager.undo(currentSnapshot);
    if (!snapshot) {
      return;
    }
    this._restoreSnapshot(snapshot);
    toast.info('Undone', snapshot.description || 'Action undone');
  }

  handleRedo() {
    const currentSnapshot = this._buildCurrentSnapshot();
    const snapshot = this.undoManager.redo(currentSnapshot);
    if (!snapshot) {
      toast.info('Nothing to Redo', 'No undone actions are available.');
      return;
    }
    this._restoreSnapshot(snapshot);
    toast.info('Redone', snapshot.description || 'Action redone');
  }

  handleLayoutPresetChanged({ layoutPresetId, rows, cols }) {
    this.state.setLayoutPreset(layoutPresetId, { rows, cols });
    this.state.totalPages = this.state.getFilledPageCount();
    this.state.resetWorkflowStatus();
    this.renderCurrentLayout();
  }

  handleFileSelected(payload) {
    const isWrapped = payload && typeof payload === 'object' && 'file' in payload && !(payload instanceof Blob);
    const file = isWrapped ? payload.file : payload;
    const targetSlotIndex = isWrapped && Number.isFinite(payload.targetSlotIndex)
      ? payload.targetSlotIndex
      : null;

    const kind = classifyFileKind(file);
    if (!kind) {
      const rejectedName = file?.name ? `"${file.name}"` : 'Selected file';
      this.ui.showUploadWarning?.(
        UNSUPPORTED_UPLOAD_TITLE,
        `${rejectedName} is not a supported press plate format. ${SUPPORTED_UPLOAD_MESSAGE}`
      );
      this.ui.setStatus(`Rejected unsupported file: ${file?.name || 'unknown'}`, 'error');
      toast.error(UNSUPPORTED_UPLOAD_TITLE, SUPPORTED_UPLOAD_MESSAGE);
      return;
    }

    this.ui.hideUploadWarning?.();

    const record = {
      file,
      kind,
      name: file.name,
      size: file.size,
      targetSlotIndex,
      status: 'Queued'
    };

    this.state.uploadedFiles.push(record);
    this.state.resetWorkflowStatus();
    this.ui.updateUploadedFilesList(this.state.uploadedFiles);
    this.ui.setStatus(`Adding: ${file.name}`);

    this.state.fileQueue.push(record);
    void this.processFileQueue();
  }

  async processFileQueue() {
    if (this.state.isProcessingQueue) {
      return;
    }

    this.state.isProcessingQueue = true;

    while (this.state.fileQueue.length > 0) {
      const nextRecord = this.state.fileQueue.shift();
      if (!nextRecord) {
        continue;
      }

      try {
        this.updateUploadedFileRecord(nextRecord, { status: 'Processing' });

        if (nextRecord.kind === 'image') {
          await this.processImageUpload(nextRecord);
        } else {
          await this.processPdfUpload(nextRecord);
        }
      } catch (error) {
        this.updateUploadedFileRecord(nextRecord, { status: 'Failed' });
        this.ui.setStatus(`Failed: ${nextRecord.name}`, 'error');
        this.ui.showUploadWarning?.('Import Error', error.message || `Could not process ${nextRecord.name}`);
        toast.error('Import Failed', error.message);
      } finally {
        this.ui.modal.showProgress(false);
      }
    }

    this.state.isProcessingQueue = false;
  }

  updateUploadedFileRecord(record, updates) {
    Object.assign(record, updates);
    this.ui.updateUploadedFilesList(this.state.uploadedFiles);
  }

  async processImageUpload(record) {
    this.ui.modal.showProgress(true, `Reading ${record.name}...`);
    this.ui.modal.setProgressCopy('Rendering image...');

    this._pushSnapshot(`Imported ${record.name}`);

    const targetIndex = (Number.isFinite(record.targetSlotIndex) && record.targetSlotIndex >= 0)
      ? record.targetSlotIndex
      : this.getNextInsertionIndex();
    const currentFilledPages = this.state.getFilledPageCount();
    this.prepareLayoutForTotalPages(Math.max(currentFilledPages, targetIndex + 1));

    const existingUrl = this.state.allPageImages[targetIndex];
    const canvas = await this.pdfProcessor.renderImageFile(record.file);
    const imageUrl = await this.pdfProcessor.canvasToBlob(canvas);

    if (existingUrl && existingUrl !== this.state._blankPageUrl) {
      this.pdfProcessor.revokeBlobUrl(existingUrl);
    }

    this.state.allPageImages[targetIndex] = imageUrl;
    this.state.totalPages = this.state.getFilledPageCount();
    this.state.resetWorkflowStatus();
    await this.fillBlankSlots();
    this.renderCurrentLayout();

    const status = `Imported image: ${record.name}`;
    this.updateUploadedFileRecord(record, { status });
    this.ui.setStatus(status, 'success');
    toast.success('Image imported', `Placed in page slot ${targetIndex + 1}`);
  }

  async processPdfUpload(record) {
    this.ui.modal.showProgress(true, `Reading ${record.name}...`);

    const result = await this.pdfProcessor.loadPDF(record.file, (message) => {
      this.ui.modal.setProgressCopy(message);
    });

    const selectedPages = await this.getSelectedPagesForImport(record.name, result.numPages);
    if (!selectedPages || selectedPages.length === 0) {
      const status = `Skipped: ${record.name}`;
      this.updateUploadedFileRecord(record, { status });
      this.ui.setStatus(status);
      toast.info('Import Cancelled', 'No pages were added from that PDF.');
      return;
    }

    this._pushSnapshot(`Imported ${record.name}`);

    const startIndex = (Number.isFinite(record.targetSlotIndex) && record.targetSlotIndex >= 0)
      ? record.targetSlotIndex
      : this.state.getFilledPageCount();
    this.prepareLayoutForTotalPages(startIndex + selectedPages.length);
    this.ui.modal.showProgress(true, 'Rendering pages...', '0%');

    const CONCURRENCY_LIMIT = 4;
    let completedCount = 0;

    const processPage = async (selectedIndex, pageNumber) => {
      const targetIndex = startIndex + selectedIndex;
      const canvas = await this.pdfProcessor.renderPage(pageNumber);
      const pageUrl = await this.pdfProcessor.canvasToBlob(canvas);
      const existingUrl = this.state.allPageImages[targetIndex];
      if (existingUrl && existingUrl !== this.state._blankPageUrl) {
        this.pdfProcessor.revokeBlobUrl(existingUrl);
      }
      this.state.allPageImages[targetIndex] = pageUrl;
      this.ui.updatePagePreview(targetIndex, pageUrl);

      completedCount++;
      const percent = Math.round((completedCount / selectedPages.length) * 100);
      this.ui.modal.setProgressCopy('Rendering pages...', `${percent}%`);
      this.ui.modal.updateProgress(percent);
    };

    await runWithConcurrencyLimit(selectedPages.entries(), CONCURRENCY_LIMIT, async ([selectedIndex, pageNumber]) => {
      await processPage(selectedIndex, pageNumber);
    });

    this.state.totalPages = this.state.getFilledPageCount();
    this.state.resetWorkflowStatus();
    await this.fillBlankSlots();
    this.renderCurrentLayout();

    const status = `Imported ${selectedPages.length} of ${result.numPages} pages from ${record.name}`;
    this.updateUploadedFileRecord(record, { status });
    this.ui.setStatus(status, 'success');
    toast.success('PDF imported', 'Rearrange pages or export your zine');
  }

  async getSelectedPagesForImport(fileName, numPages) {
    const selectionLimit = Math.max(1, this.state.gridSize.rows * this.state.gridSize.cols);

    if (numPages <= selectionLimit) {
      return Array.from({ length: numPages }, (_, index) => index + 1);
    }

    const thumbnails = [];
    this.ui.modal.showProgress(true, 'Preparing page picker...', '0%');
    this.ui.modal.updateProgress(0);

    try {
      const CONCURRENCY_LIMIT = 4;
      let completedCount = 0;

      const processPage = async (pageNumber) => {
        const canvas = await this.pdfProcessor.renderPageThumbnail(pageNumber);
        const thumbnailUrl = await this.pdfProcessor.canvasToBlob(canvas);
        thumbnails.push({ pageNumber, thumbnailUrl });

        completedCount++;
        const percent = Math.round((completedCount / numPages) * 100);
        this.ui.modal.setProgressCopy('Preparing page picker...', `${percent}%`);
        this.ui.modal.updateProgress(percent);
      };

      try {
        const pages = Array.from({ length: numPages }, (_, i) => i + 1);
        await runWithConcurrencyLimit(pages, CONCURRENCY_LIMIT, async (pageNumber) => {
          await processPage(pageNumber);
        });

        thumbnails.sort((a, b) => a.pageNumber - b.pageNumber);
      } catch (error) {
        thumbnails.forEach(({ thumbnailUrl }) => {
          this.pdfProcessor.revokeBlobUrl(thumbnailUrl);
        });
        throw error;
      }
    } finally {
      this.ui.modal.showProgress(false);
    }

    try {
      return await this.ui.modal.showPagePicker({
        fileName,
        totalPages: numPages,
        selectionLimit,
        thumbnails
      });
    } finally {
      thumbnails.forEach(({ thumbnailUrl }) => {
        this.pdfProcessor.revokeBlobUrl(thumbnailUrl);
      });
    }
  }

  getNextInsertionIndex() {
    const emptyIndex = this.state.allPageImages.findIndex((url) => !url || url === this.state._blankPageUrl);
    if (emptyIndex !== -1) {
      return emptyIndex;
    }

    return this.state.getFilledPageCount();
  }

  prepareLayoutForTotalPages(totalPages) {
    const requiredPages = Math.max(totalPages, 1);
    this.state.totalPages = requiredPages;
    const requiredLength = this.state.getRequiredPageCapacity();

    if (this.state.allPageImages.length !== requiredLength) {
      this.state.allPageImages = resizeAndFillArray(this.state.allPageImages, requiredLength);
    }
  }

  async ensureBlankPageUrl() {
    const paperColor = this.state.paperColor || '#ffffff';
    if (this.state._blankPageUrl && this.state._blankPageColor === paperColor) {
      return this.state._blankPageUrl;
    }

    const oldBlankUrl = this.state._blankPageUrl;
    const canvas = document.createElement('canvas');
    canvas.width = 1000;
    canvas.height = 1414;
    const context = canvas.getContext('2d');
    context.fillStyle = paperColor;
    context.fillRect(0, 0, canvas.width, canvas.height);

    const newBlankUrl = await this.pdfProcessor.canvasToBlob(canvas);
    this.state._blankPageUrl = newBlankUrl;
    this.state._blankPageColor = paperColor;

    if (oldBlankUrl && oldBlankUrl !== newBlankUrl) {
      for (let i = 0; i < this.state.allPageImages.length; i++) {
        if (this.state.allPageImages[i] === oldBlankUrl) {
          this.state.allPageImages[i] = newBlankUrl;
        }
      }
      this.pdfProcessor.revokeBlobUrl(oldBlankUrl);
    }

    return this.state._blankPageUrl;
  }

  async ensurePlaceholderPageUrl(pageNumber) {
    if (!this._placeholderUrls) {
      this._placeholderUrls = {};
    }
    const paperColor = this.state.paperColor || '#ffffff';
    const cacheKey = `${pageNumber}_${paperColor}`;
    if (this._placeholderUrls[cacheKey]) {
      return this._placeholderUrls[cacheKey];
    }

    const canvas = document.createElement('canvas');
    const w = 800;
    const h = 1130;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');

    // Default to active paper color
    ctx.fillStyle = paperColor;
    ctx.fillRect(0, 0, w, h);

    // Subtle technical grid
    ctx.strokeStyle = 'rgba(24, 21, 18, 0.04)';
    ctx.lineWidth = 1;
    for (let x = 40; x < w; x += 40) {
      ctx.beginPath();
      ctx.moveTo(x, 40);
      ctx.lineTo(x, h - 40);
      ctx.stroke();
    }
    for (let y = 40; y < h; y += 40) {
      ctx.beginPath();
      ctx.moveTo(40, y);
      ctx.lineTo(w - 40, y);
      ctx.stroke();
    }

    // Outer frame border
    const isCover = (pageNumber === 1 || pageNumber === 8);
    ctx.strokeStyle = isCover ? '#e02424' : 'rgba(24, 21, 18, 0.22)';
    ctx.lineWidth = 4;
    ctx.strokeRect(36, 36, w - 72, h - 72);

    // Inner dashed margin guide
    ctx.strokeStyle = 'rgba(24, 21, 18, 0.16)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 8]);
    ctx.strokeRect(66, 66, w - 132, h - 132);
    ctx.setLineDash([]);

    // Role header
    let roleText = `PAGE 0${pageNumber}`;
    if (pageNumber === 1) {
      roleText = 'FRONT COVER';
    } else if (pageNumber === 8) {
      roleText = 'BACK COVER';
    }

    ctx.fillStyle = isCover ? '#e02424' : '#181512';
    ctx.font = '700 32px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(roleText, w / 2, 280);

    // Big clear numeral
    ctx.fillStyle = '#181512';
    ctx.font = '800 150px "Fraunces", Georgia, serif';
    ctx.fillText(`${pageNumber}`, w / 2, 530);

    // Explanatory descriptor
    ctx.fillStyle = '#524b43';
    ctx.font = '600 24px "Plus Jakarta Sans", sans-serif';
    if (pageNumber === 1) {
      ctx.fillText('Title · Cover Art · Issue #', w / 2, 630);
    } else if (pageNumber === 8) {
      ctx.fillText('Colophon · Credits · Socials', w / 2, 630);
    } else {
      ctx.fillText('Story · Illustration · Text', w / 2, 630);
    }

    // Helpful slot notice
    ctx.fillStyle = '#9ca3af';
    ctx.font = '500 20px "Plus Jakarta Sans", sans-serif';
    ctx.fillText('Empty Slot · Ready for Content', w / 2, 690);

    // Bottom folio
    ctx.fillStyle = '#181512';
    ctx.font = '700 20px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(`— 8-PAGE MINI ZINE · SLOT ${pageNumber} —`, w / 2, h - 85);

    const url = await this.pdfProcessor.canvasToBlob(canvas);
    this._placeholderUrls[cacheKey] = url;
    return url;
  }

  async fillBlankSlots({ forceAllEmpty = false } = {}) {
    const blankUrl = await this.ensureBlankPageUrl();
    const startIndex = forceAllEmpty ? 0 : this.state.getFilledPageCount();

    for (let index = startIndex; index < this.state.allPageImages.length; index++) {
      if (!this.state.allPageImages[index] || this.state.allPageImages[index] === this.state._blankPageUrl) {
        this.state.allPageImages[index] = blankUrl;
      }
    }
  }

  clearBlankSlots() {
    for (let index = 0; index < this.state.allPageImages.length; index++) {
      if (this.state.allPageImages[index] === this.state._blankPageUrl) {
        this.state.allPageImages[index] = null;
      }
    }
  }

  revokePreviewAssetUrls() {
    this.previewAssetUrls.forEach((url) => {
      this.pdfProcessor.revokeBlobUrl(url);
    });
    this.previewAssetUrls = [];
  }

  async buildPreviewAsset(sourceUrl, { isFlipped = false, rotation = 0, isZoomed = false, zoom = 1, panX = 0, panY = 0, stickers = [] } = {}) {
    const effectiveDeg = Number.isFinite(rotation) && rotation !== 0
      ? ((rotation % 360) + 360) % 360
      : (isFlipped ? 180 : 0);
    const effectiveZoom = Number.isFinite(zoom) && zoom > 1 ? Math.min(2.5, zoom) : (isZoomed ? 1.08 : 1);
    const hasPan = Math.abs(panX) > 0 || Math.abs(panY) > 0;
    const hasStickers = Array.isArray(stickers) && stickers.length > 0;
    const paperColor = this.state.paperColor || '#ffffff';

    if (!sourceUrl || (effectiveDeg === 0 && !isZoomed && effectiveZoom === 1 && !hasPan && !hasStickers && paperColor === '#ffffff')) {
      return sourceUrl;
    }

    const image = await this.pdfProcessor.loadImageElement(sourceUrl);

    const width = image.naturalWidth || image.width || 1000;
    const height = image.naturalHeight || image.height || 1414;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const context = canvas.getContext('2d');
    context.fillStyle = paperColor;
    context.fillRect(0, 0, width, height);
    if (sourceUrl !== this.state._blankPageUrl) {
      context.save();
      const offsetX = (panX / 100) * (width * 0.35);
      const offsetY = (panY / 100) * (height * 0.35);
      context.translate(width / 2 + offsetX, height / 2 + offsetY);
      if (effectiveDeg) {
        context.rotate((effectiveDeg * Math.PI) / 180);
      }

      context.scale(effectiveZoom, effectiveZoom);
      context.drawImage(image, -width / 2, -height / 2, width, height);
      context.restore();
    }

    if (hasStickers) {
      for (const stk of stickers) {
        context.save();
        const baseFontSize = (stk.fontSize || 20) * (width / 360);
        const fontFace = getFontCssFamily(stk.fontFamily || 'sans');
        const weight = stk.isBold ? 'bold' : 'normal';
        context.font = `${weight} ${baseFontSize}px ${fontFace}`;

        const rawText = stk.text || 'Text';
        const lines = rawText.split('\n');
        const lineHeight = baseFontSize * 1.22;
        let maxLineW = 0;
        for (const line of lines) {
          const m = context.measureText(line || ' ');
          if (m.width > maxLineW) {
            maxLineW = m.width;
          }
        }
        const textH = lines.length * lineHeight;

        const hasBg = stk.bgEnabled !== false;
        const padX = hasBg ? baseFontSize * 0.45 : baseFontSize * 0.1;
        const padY = hasBg ? baseFontSize * 0.25 : baseFontSize * 0.1;
        const boxW = maxLineW + padX * 2;
        const boxH = textH + padY * 2;

        const stickerX = (stk.x / 100) * width;
        const stickerY = (stk.y / 100) * height;

        const rotDeg = stk.rotation || 0;
        if (rotDeg) {
          context.translate(stickerX + boxW / 2, stickerY + boxH / 2);
          context.rotate((rotDeg * Math.PI) / 180);
          context.translate(-(stickerX + boxW / 2), -(stickerY + boxH / 2));
        }

        if (hasBg) {
          context.fillStyle = stk.bg || 'rgba(255,255,255,0.92)';
          context.beginPath();
          const rad = 6 * (width / 360);
          if (typeof context.roundRect === 'function') {
            context.roundRect(stickerX, stickerY, boxW, boxH, rad);
          } else {
            context.rect(stickerX, stickerY, boxW, boxH);
          }
          context.fill();
        }

        context.fillStyle = stk.color || '#111827';
        const align = stk.align || 'left';
        context.textAlign = align;
        context.textBaseline = 'top';
        let textAnchorX = stickerX + padX;
        if (align === 'center') {
          textAnchorX = stickerX + boxW / 2;
        } else if (align === 'right') {
          textAnchorX = stickerX + boxW - padX;
        }
        lines.forEach((line, idx) => {
          context.fillText(line, textAnchorX, stickerY + padY + idx * lineHeight + baseFontSize * 0.08);
        });
        context.restore();
      }
    }

    const previewUrl = await this.pdfProcessor.canvasToBlob(canvas);
    this.previewAssetUrls.push(previewUrl);
    return previewUrl;
  }

  getCurrentTemplate() {
    const { rows, cols } = this.state.gridSize;

    if (rows === 2 && cols === 4) {
      return 'mini-8';
    }
    if (rows === 4 && cols === 4) {
      return 'accordion-16';
    }

    return {
      label: `${rows}x${cols} Layout`,
      grid: { rows, cols },
      layout: Array.from({ length: rows * cols }, (_, index) => ({
        page: index + 1,
        upsideDown: false
      }))
    };
  }

  renderCurrentLayout() {
    const requiredLength = this.state.getRequiredPageCapacity();
    if (this.state.allPageImages.length !== requiredLength) {
      this.state.allPageImages = resizeAndFillArray(this.state.allPageImages, requiredLength);
    }

    this.ui.generateLayout(requiredLength, this.getCurrentTemplate(), {
      paperSize: this.state.paperSize,
      orientation: this.state.orientation,
      paperColor: this.state.paperColor || '#ffffff',
      customPaper: this.state.customPaper,
      margin: this.state.margin || 0,
      pageImages: this.state.allPageImages,
      blankPageUrl: this.state._blankPageUrl,
      pageFlips: this.state.pageFlips,
      pageRotations: this.state.pageRotations,
      pageZooms: this.state.pageZooms,
      pageTransforms: this.state.pageTransforms,
      pageTexts: this.state.pageTexts || {},
      guideToggles: this.state.guideToggles
    });

    if (this.singlePageEditor?.isOpen) {
      this.singlePageEditor.refresh();
    }

    this.updateWorkspaceUi();
    this.scheduleSessionSave();
  }

  updateWorkspaceUi() {
    this.ui.updateWorkspaceState({
      placedCount: this.state.getFilledPageCount(),
      realFilledCount: this.state.getRealFilledSlotCount(),
      nonEmptySlotCount: this.state.getNonEmptySlotCount(),
      totalSlots: this.state.allPageImages.length,
      rows: this.state.gridSize.rows,
      cols: this.state.gridSize.cols,
      layoutPresetId: this.state.layoutPresetId,
      isMiniLayout: this.state.isMiniZineLayout(),
      paperSize: this.state.paperSize,
      orientation: this.state.orientation,
      margin: this.state.margin || 0,
      customPaper: this.state.customPaper,
      exported: this.state.workflowExported,
      canUndo: !this.undoManager.isEmpty,
      canRedo: this.undoManager.canRedo,
      undoDescription: this.undoManager.getUndoDescription?.() || '',
      redoDescription: this.undoManager.getRedoDescription?.() || ''
    });
  }

  handlePaperSettingsChanged(data) {
    this.state.updatePaperSettings(data);
    this.state.resetWorkflowStatus();
    this.renderCurrentLayout();
  }

  handleGridSizeChanged({ rows, cols, layoutPresetId }) {
    rows = parseBoundedInteger(rows, {
      min: GRID_DIMENSION_MIN,
      max: GRID_DIMENSION_MAX,
      fallback: 2
    });
    cols = parseBoundedInteger(cols, {
      min: GRID_DIMENSION_MIN,
      max: GRID_DIMENSION_MAX,
      fallback: 4
    });

    this.state.gridSize = { rows, cols };
    if (layoutPresetId) {
      this.state.layoutPresetId = layoutPresetId;
    } else if (rows === 2 && cols === 4) {
      this.state.layoutPresetId = 'mini-8';
    } else if (rows === 4 && cols === 4) {
      this.state.layoutPresetId = 'double-16';
    } else if (rows === 2 && cols === 2) {
      this.state.layoutPresetId = 'quarter-4';
    } else {
      this.state.layoutPresetId = 'custom';
    }
    this.state.resetWorkflowStatus();

    if (this.state.isMiniZineLayout()) {
      this.state.updatePaperSettings({ orientation: 'landscape' });
      this.ui.syncPaperSettings({ orientation: 'landscape' });
    } else {
      this.ui.toggle3DModal(false);
    }
    this.renderCurrentLayout();
  }

  handlePageFlipped(index) {
    if (!this.state.allPageImages[index]) {
      return;
    }

    const wasFlipped = Boolean(this.state.pageFlips[index]);
    this._pushSnapshot(`Page ${index + 1} flip ${wasFlipped ? 'removed' : 'applied'}`);
    this.state.pageFlips[index] = !wasFlipped;
    if (this.state.pageRotations) {
      this.state.pageRotations[index] = this.state.pageFlips[index] ? 180 : 0;
    }
    this.state.resetWorkflowStatus();
    this.ui.setPageFlip(index, this.state.pageFlips[index]);
    this.ui.setPageRotation?.(index, this.state.pageRotations?.[index] || 0);
    this.updateWorkspaceUi();
    this.scheduleSessionSave();
  }

  handlePageRotated(index, delta = 90) {
    if (!this.state.allPageImages[index]) {
      return;
    }

    const currentDeg = typeof this.state.getPageRotation === 'function'
      ? this.state.getPageRotation(index)
      : (this.state.pageFlips[index] ? 180 : 0);
    const nextDeg = ((currentDeg + delta) % 360 + 360) % 360;

    this._pushSnapshot(`Page ${index + 1} rotated to ${nextDeg}°`);
    if (!this.state.pageRotations) {
      this.state.pageRotations = {};
    }
    this.state.pageRotations[index] = nextDeg;
    this.state.pageFlips[index] = (nextDeg === 180);
    this.state.resetWorkflowStatus();
    this.ui.setPageRotation?.(index, nextDeg);
    this.ui.setPageFlip?.(index, this.state.pageFlips[index]);
    if (this.singlePageEditor?.isOpen) {
      this.singlePageEditor.refresh();
    }
    this.updateWorkspaceUi();
    this.scheduleSessionSave();
  }

  handlePageCropToggled(index) {
    if (!this.state.allPageImages[index]) {
      return;
    }

    const wasZoomed = Boolean(this.state.pageZooms[index]);
    this._pushSnapshot(`Page ${index + 1} crop ${wasZoomed ? 'fit' : 'fill'}`);
    const nextFit = wasZoomed ? 'fit' : 'fill';
    const updated = typeof this.state.setPageTransform === 'function'
      ? this.state.setPageTransform(index, { fit: nextFit })
      : { fit: nextFit, zoom: 1, pan: { x: 0, y: 0 } };
    this.state.pageZooms[index] = !wasZoomed;
    this.state.resetWorkflowStatus();
    this.ui.setPageZoom(index, this.state.pageZooms[index], updated);
    if (this.singlePageEditor?.isOpen) {
      this.singlePageEditor.refresh();
    }
    this.updateWorkspaceUi();
    this.scheduleSessionSave();
  }

  handlePageZoomDelta(index, delta = 0.15) {
    if (!this.state.allPageImages[index]) {
      return;
    }
    const current = typeof this.state.getPageTransform === 'function'
      ? this.state.getPageTransform(index)
      : (this.state.pageTransforms?.[index] || { fit: 'fit', zoom: 1, pan: { x: 0, y: 0 } });
    const nextZoom = Math.round(Math.max(1, Math.min(2.5, (current.zoom || 1) + delta)) * 100) / 100;
    if (nextZoom === (current.zoom || 1)) {
      return;
    }
    this._pushSnapshot(`Page ${index + 1} zoom ${Math.round(nextZoom * 100)}%`);
    const updated = typeof this.state.setPageTransform === 'function'
      ? this.state.setPageTransform(index, { zoom: nextZoom })
      : { ...current, zoom: nextZoom };
    this.state.resetWorkflowStatus();
    this.ui.setPageFraming?.(index, updated);
    this.updateWorkspaceUi();
    this.scheduleSessionSave();
  }

  handlePagePanChanged(index, pan = { x: 0, y: 0 }, committed = false) {
    if (!this.state.allPageImages[index]) {
      return;
    }
    if (committed) {
      this._pushSnapshot(`Page ${index + 1} pan adjusted`);
    }
    const updated = typeof this.state.setPageTransform === 'function'
      ? this.state.setPageTransform(index, { pan })
      : { fit: this.state.pageZooms[index] ? 'fill' : 'fit', zoom: 1, pan };
    this.ui.setPageFraming?.(index, updated);
    if (committed) {
      this.state.resetWorkflowStatus();
      this.updateWorkspaceUi();
      this.scheduleSessionSave();
    }
  }

  handlePageFramingReset(index) {
    if (!this.state.allPageImages[index]) {
      return;
    }
    this._pushSnapshot(`Page ${index + 1} framing reset`);
    const updated = typeof this.state.resetPageTransform === 'function'
      ? this.state.resetPageTransform(index, { resetFit: true })
      : { fit: 'fit', zoom: 1, pan: { x: 0, y: 0 } };
    this.state.pageZooms[index] = false;
    this.state.resetWorkflowStatus();
    this.ui.setPageFraming?.(index, updated);
    this.updateWorkspaceUi();
    this.scheduleSessionSave();
  }

  handlePageDuplicated(index) {
    const sourceUrl = this.state.allPageImages[index];
    if (!sourceUrl) {
      return;
    }
    const targetIndex = this.state.allPageImages.findIndex((url, candidate) => (!url || url === this.state._blankPageUrl) && candidate !== index);
    if (targetIndex < 0) {
      toast.info('Sheet is full', 'Remove an existing slot before duplicating this page.');
      return;
    }
    this._pushSnapshot(`Page ${index + 1} duplicated`);
    this.state.allPageImages[targetIndex] = sourceUrl;
    this.state.pageFlips[targetIndex] = Boolean(this.state.pageFlips[index]);
    if (this.state.pageRotations) {
      this.state.pageRotations[targetIndex] = this.state.pageRotations[index] || 0;
    }
    this.state.pageZooms[targetIndex] = Boolean(this.state.pageZooms[index]);
    this.state.pageTransforms[targetIndex] = structuredClone(this.state.pageTransforms[index] || {});
    this.state.totalPages = this.state.getFilledPageCount();
    this.state.resetWorkflowStatus();
    this.renderCurrentLayout();
  }

  ensureSinglePageEditor() {
    if (!this.singlePageEditor) {
      const container = document.getElementById('single-page-editor');
      if (container) {
        this.singlePageEditor = new SinglePageEditor({
          container,
          state: this.state,
          onStateMutated: (description) => {
            if (description) {
              this._pushSnapshot(description);
            }
            this.state.resetWorkflowStatus();
            this.updateWorkspaceUi();
            this.scheduleSessionSave();
          },
          onPageAction: (pageIndex, op) => {
            if (op === 'replace') {
              this.ui.triggerFileUpload(pageIndex);
            } else if (op === 'crop') {
              this.handlePageCropToggled(pageIndex);
            } else if (op === 'rotate') {
              this.handlePageRotated(pageIndex, 90);
            }
          },
          onClose: () => {
            const previewArea = document.getElementById('preview-area');
            previewArea?.classList.remove('hidden');
            this.renderCurrentLayout();
          }
        });
      }
    }
    return this.singlePageEditor;
  }

  handleOpenPageEditor({ pageIndex = 0, stickerId = null, initialTool = 'select' } = {}) {
    const editor = this.ensureSinglePageEditor();
    if (!editor) {
      this.handlePageAddText(pageIndex);
      return;
    }

    let targetSelectId = stickerId;
    const existingStickers = this.state.getPageTexts(pageIndex);
    if (!targetSelectId && initialTool === 'text' && existingStickers.length === 0) {
      this._pushSnapshot(`Add text to Page ${pageIndex + 1}`);
      const created = this.state.addPageText(pageIndex, {
        text: 'Type here...',
        x: 18,
        y: 34,
        fontSize: 22,
        fontFamily: 'sans',
        color: '#111827',
        bg: 'rgba(255,255,255,0.92)',
        bgEnabled: true,
        isBold: true,
        align: 'left'
      });
      targetSelectId = created.id;
      this.state.resetWorkflowStatus();
      this.updateWorkspaceUi();
      this.scheduleSessionSave();
    }

    const previewArea = document.getElementById('preview-area');
    previewArea?.classList.add('hidden');
    editor.open(pageIndex, { selectId: targetSelectId, initialTool });
  }

  handlePageAddText(index) {
    this.handleOpenPageEditor({ pageIndex: index, stickerId: null, initialTool: 'text' });
  }

  handlePageTextUpdated(pageIndex, stickerId, patch) {
    this.state.updatePageText(pageIndex, stickerId, patch);
    this.state.resetWorkflowStatus();
    this.scheduleSessionSave();
  }

  handlePageTextRemoved(pageIndex, stickerId) {
    this._pushSnapshot(`Delete text on Page ${pageIndex + 1}`);
    this.state.removePageText(pageIndex, stickerId);
    this.state.resetWorkflowStatus();
    this.renderCurrentLayout();
  }

  handlePageRemoved(index) {
    const currentUrl = this.state.allPageImages[index];
    if (!currentUrl) {
      return;
    }

    const urlToRevoke = (currentUrl !== this.state._blankPageUrl) ? currentUrl : null;
    this._pushSnapshot(`Page ${index + 1} removed`, {
      onPrune: () => {
        if (urlToRevoke) { this.pdfProcessor.revokeBlobUrl(urlToRevoke); }
      }
    });

    this.state.allPageImages[index] = null;
    this.state.pageFlips[index] = false;
    if (this.state.pageRotations) {
      this.state.pageRotations[index] = 0;
    }
    this.state.pageZooms[index] = false;
    delete this.state.pageTransforms[index];
    this.state.totalPages = this.state.getFilledPageCount();
    this.state.resetWorkflowStatus();

    if (this.state.totalPages === 0) {
      this.clearBlankSlots();
    }

    this.renderCurrentLayout();
  }

  handlePagesSwapped({ fromIndex, toIndex }) {
    this._pushSnapshot(`Pages ${fromIndex + 1} and ${toIndex + 1} swapped`);

    const tempImg = this.state.allPageImages[fromIndex];
    this.state.allPageImages[fromIndex] = this.state.allPageImages[toIndex];
    this.state.allPageImages[toIndex] = tempImg;

    const tempFlip = this.state.pageFlips[fromIndex];
    this.state.pageFlips[fromIndex] = this.state.pageFlips[toIndex];
    this.state.pageFlips[toIndex] = tempFlip;

    if (this.state.pageRotations) {
      const tempRot = this.state.pageRotations[fromIndex] || 0;
      this.state.pageRotations[fromIndex] = this.state.pageRotations[toIndex] || 0;
      this.state.pageRotations[toIndex] = tempRot;
    }

    const tempZoom = this.state.pageZooms[fromIndex];
    this.state.pageZooms[fromIndex] = this.state.pageZooms[toIndex];
    this.state.pageZooms[toIndex] = tempZoom;

    if (this.state.pageTransforms) {
      const tempTransform = this.state.pageTransforms[fromIndex];
      this.state.pageTransforms[fromIndex] = this.state.pageTransforms[toIndex];
      this.state.pageTransforms[toIndex] = tempTransform;
    }

    this.state.resetWorkflowStatus();
    this.renderCurrentLayout();
  }

  handleClearAll() {
    const filledCount = this.state.getFilledPageCount();
    const nonEmptyCount = typeof this.state.getNonEmptySlotCount === 'function'
      ? this.state.getNonEmptySlotCount()
      : filledCount;
    if (!filledCount && !nonEmptyCount) {
      return;
    }

    const previousUrls = [...this.state.allPageImages];
    this._pushSnapshot('All pages cleared', {
      onPrune: () => {
        previousUrls.forEach((url) => {
          if (url && url !== this.state._blankPageUrl) {
            this.pdfProcessor.revokeBlobUrl(url);
          }
        });
      }
    });

    for (let index = 0; index < this.state.allPageImages.length; index++) {
      this.state.allPageImages[index] = null;
      this.state.pageFlips[index] = false;
      if (this.state.pageRotations) {
        this.state.pageRotations[index] = 0;
      }
      this.state.pageZooms[index] = false;
    }
    this.state.pageTransforms = {};

    this.state.totalPages = 0;
    this.state.uploadedFiles = [];
    this.state.fileQueue = [];
    this.state.isProcessingQueue = false;
    this.revokePreviewAssetUrls();
    this.ui.toggle3DModal(false);
    this.state.resetWorkflowStatus();
    this.ui.updateUploadedFilesList([]);
    this.ui.setStatus('');
    void this.persistence?.clear?.();
    this.renderCurrentLayout();
    toast.info('Cleared', 'All pages have been removed.');
  }

  ensurePrintPreviewModal() {
    if (!this.printPreviewModal) {
      const modalEl = document.getElementById('print-preview-modal');
      if (modalEl) {
        this.printPreviewModal = new PrintPreviewModal({
          modalEl,
          onPrint: () => this.executeDirectPrint(),
          onExportPdf: () => this.handleExport()
        });
      }
    }
    return this.printPreviewModal;
  }

  handlePrint() {
    if (!this.state.getFilledPageCount()) {
      toast.warning('No pages yet', 'Upload a PDF or images to get started');
      return;
    }

    const previewModal = this.ensurePrintPreviewModal();
    if (previewModal) {
      const sheetsHtml = this.exportService.buildSheetsHtml();
      const dimensions = this.exportService.getPaperDimensions();
      previewModal.open({
        sheetsHtml,
        dimensions,
        state: this.state
      });
      return;
    }

    this.executeDirectPrint();
  }

  executeDirectPrint() {
    this.exportService.handlePrint().catch((error) => {
      toast.error('Print Failed', error.message || 'Unable to print.');
    });
  }

  async getZine3DViewerClass() {
    if (!this.zine3dViewerClassPromise) {
      this.zine3dViewerClassPromise = import('../components/Zine3DViewer.js')
        .then((module) => module.Zine3DViewer);
    }

    return this.zine3dViewerClassPromise;
  }

  ensureBookletPreview() {
    if (!this.bookletPreview) {
      this.bookletPreview = new BookletPreview({
        container: this.ui.elements.bookletPreviewContainer,
        prevButton: this.ui.elements.bookletPrevBtn,
        nextButton: this.ui.elements.bookletNextBtn,
        statusElement: this.ui.elements.bookletStatus,
        onSpreadChange: (spreadIndex) => {
          this.ui.set3DBookletSpread?.(spreadIndex);
          this.viewer3d?.setBookletSpread?.(spreadIndex);
        }
      });
    }
  }

  async initViewer3d(container) {
    this.ui.set3DLoadingState?.(true);
    const spinner = document.createElement('div');
    spinner.className = 'zine-3d-spinner';
    const spinnerIcon = document.createElement('div');
    spinnerIcon.className = 'spinner';
    const spinnerText = document.createElement('p');
    spinnerText.textContent = 'Loading 3D Viewer...';
    spinner.appendChild(spinnerIcon);
    spinner.appendChild(spinnerText);
    spinner.style.cssText = 'position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); display: flex; flex-direction: column; align-items: center; justify-content: center; z-index: 10;';
    if (spinnerIcon) {
      spinnerIcon.style.cssText = 'border: 4px solid rgba(255, 255, 255, 0.15); border-left-color: #e63946; border-radius: 50%; width: 40px; height: 40px; animation: spin 1s linear infinite; margin-bottom: 10px;';
    }

    if (!document.getElementById('spin-keyframe')) {
      const style = document.createElement('style');
      style.id = 'spin-keyframe';
      style.textContent = '@keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }';
      document.head.appendChild(style);
    }

    container.style.position = 'relative';
    container.appendChild(spinner);

    const Zine3DViewer = await this.getZine3DViewerClass();

    if (container.contains(spinner)) {
      container.removeChild(spinner);
    }

    try {
      this.viewer3d = new Zine3DViewer(container);
      this.ui.set3DLoadingState?.(false);
      return true;
    } catch {
      this.ui.set3DLoadingState?.(false);
      const fallback = container.querySelector('.zine-3d-fallback-canvas');
      if (fallback) {
        fallback.remove();
      }
      this.viewer3d = null;
      this.ui.toggle3DModal(false);
      toast.error('3D Preview Failed', 'Unable to initialize the fold preview.');
      return false;
    }
  }

  async handleView3d() {
    if (!this.state.isMiniZineLayout()) {
      this.handleGridSizeChanged({ rows: 2, cols: 4, layoutPresetId: 'mini-8' });
      toast.info('Switched to 8-Page Mini', 'Fold preview is designed for 8-page mini zines.');
    }

    this.ui.set3DLoadingState?.(true);
    try {
      this.revokePreviewAssetUrls();
      const pages = (this.state.allPageImages || []).slice(0, 8);
      while (pages.length < 8) {
        pages.push(null);
      }
      const imageUrls = new Array(8);
      const asyncPromises = [];

      for (let index = 0; index < 8; index++) {
        const pageNumber = index + 1;
        const url = pages[index];
        const isFlipped = Boolean(this.state.pageFlips?.[index]);
        const rotation = typeof this.state.getPageRotation === 'function'
          ? this.state.getPageRotation(index)
          : (isFlipped ? 180 : 0);
        const transform = typeof this.state.getPageTransform === 'function'
          ? this.state.getPageTransform(index)
          : (this.state.pageTransforms?.[index] || {});
        const isZoomed = Boolean(this.state.pageZooms?.[index]) || transform.fit === 'fill' || transform.fit === 'cover';
        const zoom = Number.isFinite(transform.zoom) ? transform.zoom : 1;
        const panX = Number.isFinite(transform.pan?.x) ? transform.pan.x : 0;
        const panY = Number.isFinite(transform.pan?.y) ? transform.pan.y : 0;

        const stickers = typeof this.state.getPageTexts === 'function'
          ? this.state.getPageTexts(index)
          : (this.state.pageTexts?.[index] || []);

        asyncPromises.push((async () => {
          const sourceUrl = url || (await this.ensurePlaceholderPageUrl(pageNumber));
          let previewUrl = sourceUrl;
          if (url || stickers.length > 0) {
            previewUrl = await this.buildPreviewAsset(sourceUrl, { isFlipped, rotation, isZoomed, zoom, panX, panY, stickers });
          }
          imageUrls[index] = {
            sourceUrl,
            previewUrl,
            pageNumber,
            isFlipped,
            isZoomed
          };
        })());
      }

      await Promise.all(asyncPromises);

      this.ensureBookletPreview();
      this.ui.toggle3DModal(true);
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });

      if (!this.viewer3d) {
        const container = this.ui.elements.zine3dContainer;
        if (container) {
          const initialized = await this.initViewer3d(container);
          if (!initialized) {
            return;
          }
        }
      }

      this.viewer3d?.loadPages(imageUrls);
      this.viewer3d?.refreshLayout?.();
      this.bookletPreview?.loadPages(imageUrls);
      this.ui.set3DBookletSpread?.(0);
      this.ui.setFoldProgressControl(0);
      this.state.markPreviewed();
      this.updateWorkspaceUi();
    } catch (error) {
      toast.error('3D Preview Failed', error.message || 'Unable to load the fold preview.');
    } finally {
      this.ui.set3DLoadingState?.(false);
    }
  }

  handleFoldProgress(value) {
    this.viewer3d?.setFoldProgress(value);
  }

  handleBookletSpreadChanged(spreadIndex) {
    this.viewer3d?.setBookletSpread?.(spreadIndex);
    this.bookletPreview?.jumpToSpread?.(spreadIndex, { emitChange: false });
  }

  async handleExport() {
    if (!this.state.getFilledPageCount()) {
      toast.warning('No pages yet', 'Upload a PDF or images to export');
      return;
    }

    this.ui.modal.showProgress(true, 'Generating PDF...');
    try {
      await this.exportService.handleExport();
      this.state.markExported();
      this.updateWorkspaceUi();
      toast.success('PDF ready', 'Download to print or share your zine');
      showPressStamp();
    } catch (error) {
      toast.error('Export Failed', error.message);
    } finally {
      this.ui.modal.showProgress(false);
    }
  }
}
