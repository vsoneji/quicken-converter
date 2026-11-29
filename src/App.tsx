import { useEffect, useState } from 'react';
import { ExternalLink, Info, RotateCcw, Settings, ShieldCheck } from 'lucide-react';
import {
  DEFAULT_CONFIG,
  type AccountRecord,
  type ActiveImport,
  type AppConfig,
  type HoldingRecord,
  type ImportedFileSummary,
  type MappingTemplate,
  type ParsedFileInput,
  type SkippedRowRecord,
  type TransactionRecord,
} from './types/models';
import { detectFileType, readStatementBuffer } from './readers';
import { runParsingPipeline } from './parsers/pipeline';
import { findMatchingTemplate, parseWithTemplate } from './parsers/templateParser';
import { makeId } from './parsers/normalizers';
import {
  buildRejectedFileSummary,
  checkFileCompatibility,
  computeBufferHash,
  computeDateRange,
  extractAnchorProfileFromOutput,
  mergeTransactionsWithDedup,
  type AnchorProfile,
} from './parsers/batchMerger';
import type { ParseOutput } from './parsers/types';
import {
  clearActiveWorkspace,
  deleteTemplate,
  getActiveWorkspace,
  getAllAccounts,
  getAllTemplates,
  loadConfig,
  saveActiveWorkspace,
  saveConfig,
  saveTemplate,
  updateAccount,
  updateHolding,
  updateTransaction,
  upsertAccount,
} from './storage/db';
import { UploadPage } from './pages/UploadPage';
import { ColumnMapperPage } from './pages/ColumnMapperPage';
import { PreviewPage } from './pages/PreviewPage';
import { ConfigPage } from './pages/ConfigPage';
import { AboutPage } from './pages/AboutPage';

type ViewName = 'upload' | 'mapper' | 'preview' | 'config' | 'about';

export function App() {
  const [view, setView] = useState<ViewName>('upload');
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [templates, setTemplates] = useState<MappingTemplate[]>([]);
  const [activeImport, setActiveImport] = useState<ActiveImport | null>(null);
  const [transactions, setTransactions] = useState<TransactionRecord[]>([]);
  const [holdings, setHoldings] = useState<HoldingRecord[]>([]);
  const [skippedRows, setSkippedRows] = useState<SkippedRowRecord[]>([]);
  const [pendingBatchFiles, setPendingBatchFiles] = useState<File[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 3500);
  };

  // Hydrate persisted config, accounts, templates, and active workspace from IndexedDB
  const hydrateAll = async () => {
    const [cfg, accs, tpls, ws] = await Promise.all([
      loadConfig(),
      getAllAccounts(),
      getAllTemplates(),
      getActiveWorkspace(),
    ]);
    setConfig(cfg);
    setAccounts(accs);
    setTemplates(tpls);
    setActiveImport(ws.activeImport);
    setTransactions(ws.transactions);
    setHoldings(ws.holdings);
    setSkippedRows(ws.skippedRows);
    if (ws.activeImport) {
      setView(ws.activeImport.status === 'needs_mapping' ? 'mapper' : 'preview');
    }
  };

  useEffect(() => {
    hydrateAll().catch(() => {
      // Fallback to empty defaults if IndexedDB is unavailable
    });
  }, []);

  /**
   * Append subsequent files onto an already-established anchor workspace.
   */
  const appendFilesToWorkspace = async (
    baseImport: ActiveImport,
    baseTransactions: TransactionRecord[],
    baseHoldings: HoldingRecord[],
    baseSkipped: SkippedRowRecord[],
    extraFiles: File[],
    availableTemplates: MappingTemplate[],
    forcedTemplate?: MappingTemplate
  ) => {
    let currImport: ActiveImport = {
      ...baseImport,
      files: [...(baseImport.files ?? [])],
      dedupedCount: baseImport.dedupedCount ?? 0,
    };
    let currTxs = [...baseTransactions];
    let currSkipped = [...baseSkipped];

    const existingHashes = new Set((currImport.files ?? []).map((f) => f.fileHash));
    const anchor: AnchorProfile = {
      importKind: currImport.importKind,
      hasAccountNumber: currImport.anchorHasAccountNumber ?? false,
      accountKey: currImport.anchorAccountKey ?? '',
      accountCount: currImport.anchorAccountCount ?? currImport.accountIds.length,
      existingFileHashes: existingHashes,
    };

    let acceptedFilesCount = 0;
    let rejectedFilesCount = 0;
    let addedTxTotal = 0;
    let addedDedupTotal = 0;

    for (const file of extraFiles) {
      const fallbackType = detectFileType(file.name) ?? 'csv';
      let buffer: ArrayBuffer;
      let fileHash: string;
      try {
        buffer = await file.arrayBuffer();
        fileHash = await computeBufferHash(buffer);
      } catch (err: unknown) {
        currImport.files!.push(
          buildRejectedFileSummary({
            filename: file.name,
            fileSize: file.size,
            fileHash: `err-${Date.now()}-${Math.random()}`,
            fileType: fallbackType,
            reason: (err as Error).message || 'Could not read file',
          })
        );
        rejectedFilesCount++;
        continue;
      }

      if (existingHashes.has(fileHash)) {
        currImport.files!.push(
          buildRejectedFileSummary({
            filename: file.name,
            fileSize: file.size,
            fileHash,
            fileType: fallbackType,
            reason: 'Duplicate file (already loaded in this import)',
          })
        );
        rejectedFilesCount++;
        continue;
      }

      let parsedInput: ParsedFileInput;
      try {
        parsedInput = await readStatementBuffer(file.name, buffer);
      } catch (err: unknown) {
        currImport.files!.push(
          buildRejectedFileSummary({
            filename: file.name,
            fileSize: file.size,
            fileHash,
            fileType: fallbackType,
            reason: (err as Error).message || 'Failed to parse file',
          })
        );
        rejectedFilesCount++;
        continue;
      }

      let output: ParseOutput;
      if (forcedTemplate) {
        const matched = findMatchingTemplate(parsedInput, [forcedTemplate]);
        if (!matched) {
          currImport.files!.push(
            buildRejectedFileSummary({
              filename: file.name,
              fileSize: file.size,
              fileHash,
              fileType: parsedInput.fileType,
              reason: `Header columns do not match the mapped template "${forcedTemplate.name}"`,
            })
          );
          rejectedFilesCount++;
          continue;
        }
        output = parseWithTemplate(
          parsedInput,
          forcedTemplate,
          { importId: currImport.id, config, savedTemplates: availableTemplates },
          matched.sheetIndex,
          matched.headerRowIndex
        );
      } else {
        output = runParsingPipeline(parsedInput, {
          importId: currImport.id,
          config,
          savedTemplates: availableTemplates,
        });
      }

      const compat = checkFileCompatibility(anchor, fileHash, output);
      if (!compat.compatible) {
        currImport.files!.push(
          buildRejectedFileSummary({
            filename: file.name,
            fileSize: file.size,
            fileHash,
            fileType: parsedInput.fileType,
            detectedFormat: output.detectedFormat,
            parserTier: output.parserTier,
            reason: compat.reason,
          })
        );
        rejectedFilesCount++;
        continue;
      }

      // Compatible! Map incoming transactions onto the anchor's persisted accountId(s)
      const fileId = makeId('file');
      const targetAccountId = currImport.accountIds[0];
      const remappedIncoming = output.transactions.map((t) => ({
        ...t,
        importId: currImport.id,
        accountId: targetAccountId ?? t.accountId,
        fileId,
        sourceFilename: file.name,
      }));

      const mergeRes = mergeTransactionsWithDedup(
        currTxs,
        remappedIncoming,
        currImport.id,
        fileId,
        file.name
      );

      currTxs = mergeRes.merged;
      const taggedSkipped = output.skippedRows.map((s) => ({
        ...s,
        importId: currImport.id,
        fileId,
        sourceFilename: file.name,
      }));
      currSkipped = [...currSkipped, ...taggedSkipped, ...mergeRes.dedupSkippedRows];

      const summary: ImportedFileSummary = {
        fileId,
        filename: file.name,
        fileSize: file.size,
        fileHash,
        fileType: parsedInput.fileType,
        detectedFormat: output.detectedFormat,
        parserTier: output.parserTier,
        status: 'accepted',
        isAnchor: false,
        rowCount: mergeRes.addedCount,
        dedupedCount: mergeRes.dedupedCount,
        dateRange: computeDateRange(remappedIncoming),
        uploadedAt: new Date().toISOString(),
      };

      currImport.files!.push(summary);
      currImport.dedupedCount = (currImport.dedupedCount ?? 0) + mergeRes.dedupedCount;
      existingHashes.add(fileHash);
      acceptedFilesCount++;
      addedTxTotal += mergeRes.addedCount;
      addedDedupTotal += mergeRes.dedupedCount;
    }

    await saveActiveWorkspace({
      activeImport: currImport,
      transactions: currTxs,
      holdings: baseHoldings,
      skippedRows: currSkipped,
    });

    setActiveImport(currImport);
    setTransactions(currTxs);
    setHoldings(baseHoldings);
    setSkippedRows(currSkipped);

    return { acceptedFilesCount, rejectedFilesCount, addedTxTotal, addedDedupTotal };
  };

  /**
   * Persist the anchor (first) file and optionally process remaining files in the same batch.
   */
  const persistAnchorAndBatch = async (
    parsedInput: ParsedFileInput,
    anchorHash: string,
    importId: string,
    output: ParseOutput,
    remainingFiles: File[],
    availableTemplates: MappingTemplate[],
    forcedTemplateForRemaining?: MappingTemplate
  ) => {
    const now = new Date().toISOString();
    const anchorFileId = makeId('file');
    const idRemap = new Map<string, string>();
    const persistedAccountIds: string[] = [];

    for (const draft of output.accounts) {
      const saved = await upsertAccount({
        id: draft.id,
        accountKey: draft.accountKey,
        accountNumberMasked: draft.accountNumberMasked,
        detectedType: draft.detectedType,
        currency: draft.currency,
        quickenName: draft.defaultQuickenName,
        quickenType: draft.defaultQuickenType,
        createdAt: now,
        updatedAt: now,
      });
      idRemap.set(draft.id, saved.id);
      persistedAccountIds.push(saved.id);
    }

    const mappedTxs = output.transactions
      .map((t) => ({
        ...t,
        accountId: idRemap.get(t.accountId) ?? t.accountId,
        fileId: anchorFileId,
        sourceFilename: parsedInput.filename,
      }))
      .sort((a, b) => a.txDate.localeCompare(b.txDate) || a.rowIndex - b.rowIndex);

    const mappedHoldings = output.holdings.map((h) => ({
      ...h,
      accountId: idRemap.get(h.accountId) ?? h.accountId,
      fileId: anchorFileId,
    }));

    const taggedSkipped = output.skippedRows.map((s) => ({
      ...s,
      fileId: anchorFileId,
      sourceFilename: parsedInput.filename,
    }));

    const anchorProfile = extractAnchorProfileFromOutput(output);
    const anchorFileSummary: ImportedFileSummary = {
      fileId: anchorFileId,
      filename: parsedInput.filename,
      fileSize: parsedInput.fileSize,
      fileHash: anchorHash,
      fileType: parsedInput.fileType,
      detectedFormat: output.detectedFormat,
      parserTier: output.parserTier,
      status: 'accepted',
      isAnchor: true,
      rowCount: output.importKind === 'holdings' ? mappedHoldings.length : mappedTxs.length,
      dedupedCount: 0,
      dateRange: computeDateRange(mappedTxs),
      uploadedAt: now,
    };

    const nextImport: ActiveImport = {
      id: importId,
      filename: parsedInput.filename,
      fileSize: parsedInput.fileSize,
      fileType: parsedInput.fileType,
      importKind: output.importKind,
      detectedFormat: output.detectedFormat,
      parserTier: output.parserTier,
      status: output.status,
      accountIds: persistedAccountIds,
      anchorHasAccountNumber: anchorProfile.hasAccountNumber,
      anchorAccountKey: anchorProfile.accountKey,
      anchorAccountCount: anchorProfile.accountCount,
      dedupedCount: 0,
      files: [anchorFileSummary],
      warnings: output.warnings,
      summaryTable: output.summaryTable,
      rawSheets: parsedInput.sheets.length > 0 ? parsedInput.sheets : undefined,
      uploadedAt: now,
    };

    await saveActiveWorkspace({
      activeImport: nextImport,
      transactions: mappedTxs,
      holdings: mappedHoldings,
      skippedRows: taggedSkipped,
    });

    const refreshedAccounts = await getAllAccounts();
    setAccounts(refreshedAccounts);
    setActiveImport(nextImport);
    setTransactions(mappedTxs);
    setHoldings(mappedHoldings);
    setSkippedRows(taggedSkipped);

    if (output.status === 'needs_mapping') {
      setPendingBatchFiles(remainingFiles);
      setView('mapper');
      showToast(
        remainingFiles.length > 0
          ? `Map "${parsedInput.filename}" first — ${remainingFiles.length} queued file(s) will use this mapping`
          : 'Unrecognized headers — opened Interactive Column Mapper'
      );
      return;
    }

    setPendingBatchFiles([]);
    setView('preview');

    if (remainingFiles.length > 0) {
      const batchRes = await appendFilesToWorkspace(
        nextImport,
        mappedTxs,
        mappedHoldings,
        taggedSkipped,
        remainingFiles,
        availableTemplates,
        forcedTemplateForRemaining
      );
      const parts = [`Loaded ${1 + batchRes.acceptedFilesCount} file(s)`];
      if (batchRes.addedDedupTotal > 0) parts.push(`${batchRes.addedDedupTotal} duplicates removed`);
      if (batchRes.rejectedFilesCount > 0) parts.push(`${batchRes.rejectedFilesCount} incompatible`);
      showToast(parts.join(' · '));
    } else {
      showToast(`Loaded ${parsedInput.filename}`);
    }
  };

  const handleFilesSelected = async (files: File[]) => {
    if (files.length === 0) return;
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const [firstFile, ...restFiles] = files;
      const buffer = await firstFile.arrayBuffer();
      const anchorHash = await computeBufferHash(buffer);
      const parsedInput = await readStatementBuffer(firstFile.name, buffer);
      const importId = makeId('imp');
      const output = runParsingPipeline(parsedInput, {
        importId,
        config,
        savedTemplates: templates,
      });
      await persistAnchorAndBatch(parsedInput, anchorHash, importId, output, restFiles, templates);
    } catch (err: unknown) {
      setErrorMessage((err as Error).message || 'Failed to parse file.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleAddMoreFiles = async (files: File[]) => {
    if (!activeImport || files.length === 0) return;
    setIsLoading(true);
    try {
      const res = await appendFilesToWorkspace(
        activeImport,
        transactions,
        holdings,
        skippedRows,
        files,
        templates
      );
      const parts: string[] = [];
      if (res.acceptedFilesCount > 0) {
        parts.push(`Added ${res.acceptedFilesCount} file(s) (+${res.addedTxTotal} txns)`);
      }
      if (res.addedDedupTotal > 0) {
        parts.push(`${res.addedDedupTotal} duplicates auto-removed`);
      }
      if (res.rejectedFilesCount > 0) {
        parts.push(`${res.rejectedFilesCount} incompatible file(s) rejected`);
      }
      showToast(parts.join(' · ') || 'No new transactions added');
    } finally {
      setIsLoading(false);
    }
  };

  const handleApplyColumnMapping = async (tpl: MappingTemplate, saveForReuse: boolean) => {
    if (!activeImport || !activeImport.rawSheets) return;
    let nextTemplates = templates;
    if (saveForReuse) {
      await saveTemplate(tpl);
      nextTemplates = await getAllTemplates();
      setTemplates(nextTemplates);
    }
    const parsedInput: ParsedFileInput = {
      filename: activeImport.filename,
      fileSize: activeImport.fileSize,
      fileType: activeImport.fileType,
      sheets: activeImport.rawSheets,
    };
    const importId = makeId('imp');
    const output = parseWithTemplate(parsedInput, tpl, {
      importId,
      config,
      savedTemplates: nextTemplates,
    });
    const anchorHash = activeImport.files?.[0]?.fileHash ?? `mapped-${Date.now()}`;
    const queued = [...pendingBatchFiles];
    await persistAnchorAndBatch(
      parsedInput,
      anchorHash,
      importId,
      output,
      queued,
      nextTemplates,
      tpl
    );
    if (saveForReuse && queued.length === 0) {
      showToast(`Applied mapping & saved template "${tpl.name}"`);
    }
  };

  const handleStartNewImport = async () => {
    await clearActiveWorkspace();
    setActiveImport(null);
    setTransactions([]);
    setHoldings([]);
    setSkippedRows([]);
    setPendingBatchFiles([]);
    setErrorMessage(null);
    setView('upload');
    showToast('Workspace cleared — ready for a new import');
  };

  const handleChangeConfig = async (next: AppConfig) => {
    setConfig(next);
    await saveConfig(next);
  };

  const handleDeleteTemplate = async (id: string) => {
    await deleteTemplate(id);
    setTemplates(await getAllTemplates());
    showToast('Template deleted');
  };

  const handleUpdateAccount = async (acc: AccountRecord) => {
    setAccounts((prev) => prev.map((a) => (a.id === acc.id ? acc : a)));
    await updateAccount(acc);
  };

  const handleUpdateTransaction = async (tx: TransactionRecord) => {
    setTransactions((prev) => prev.map((t) => (t.id === tx.id ? tx : t)));
    await updateTransaction(tx);
  };

  const handleBulkToggleTransactions = async (ids: string[], included: boolean) => {
    const idSet = new Set(ids);
    const updated: TransactionRecord[] = [];
    setTransactions((prev) =>
      prev.map((t) => {
        if (!idSet.has(t.id)) return t;
        const next = { ...t, isIncluded: included };
        updated.push(next);
        return next;
      })
    );
    await Promise.all(updated.map((t) => updateTransaction(t)));
  };

  const handleUpdateHolding = async (h: HoldingRecord) => {
    setHoldings((prev) => prev.map((x) => (x.id === h.id ? h : x)));
    await updateHolding(h);
  };

  const handleBulkToggleHoldings = async (ids: string[], included: boolean) => {
    const idSet = new Set(ids);
    const updated: HoldingRecord[] = [];
    setHoldings((prev) =>
      prev.map((h) => {
        if (!idSet.has(h.id)) return h;
        const next = { ...h, isIncluded: included };
        updated.push(next);
        return next;
      })
    );
    await Promise.all(updated.map((h) => updateHolding(h)));
  };

  const handleBulkUpdateHoldingsDate = async (asOfDate: string) => {
    if (!asOfDate) return;
    const updated: HoldingRecord[] = [];
    setHoldings((prev) =>
      prev.map((h) => {
        const next = { ...h, asOfDate };
        updated.push(next);
        return next;
      })
    );
    await Promise.all(updated.map((h) => updateHolding(h)));
  };

  const navBtnClass = (v: ViewName) =>
    `px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer flex items-center gap-1.5 ${
      view === v ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-100'
    }`;

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      {/* Header */}
      <header className="sticky top-0 z-30 bg-slate-900/95 backdrop-blur border-b border-slate-800 px-6 py-3">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center font-bold text-sm">
              Q
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-semibold tracking-tight text-slate-100">
                  Bank Statement → QIF Converter
                </h1>
                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  100% Offline
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Client-side CSV, XLS, XLSX &amp; PDF → Verified QIF
              </p>
            </div>
          </div>

          {/* Nav Tabs */}
          <nav className="flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800">
            <button onClick={() => setView('upload')} className={navBtnClass('upload')}>
              1. Upload
            </button>
            {activeImport?.rawSheets && activeImport.rawSheets.length > 0 && (
              <button onClick={() => setView('mapper')} className={navBtnClass('mapper')}>
                2. Mapper
              </button>
            )}
            {activeImport && activeImport.status !== 'needs_mapping' && (
              <button onClick={() => setView('preview')} className={navBtnClass('preview')}>
                Preview &amp; Export
              </button>
            )}
            <button onClick={() => setView('config')} className={navBtnClass('config')}>
              <Settings className="w-3.5 h-3.5" />
              Config
            </button>
            <button onClick={() => setView('about')} className={navBtnClass('about')}>
              <Info className="w-3.5 h-3.5" />
              About
            </button>
          </nav>

          {/* Start a New Import */}
          <div>
            {activeImport && (
              <button
                onClick={handleStartNewImport}
                className="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700 flex items-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Start a New Import
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-6 py-6">
        {view === 'upload' && (
          <UploadPage
            config={config}
            isLoading={isLoading}
            errorMessage={errorMessage}
            onFilesSelected={handleFilesSelected}
            onOpenConfig={() => setView('config')}
          />
        )}

        {view === 'mapper' && activeImport?.rawSheets && (
          <ColumnMapperPage
            filename={activeImport.filename}
            sheets={activeImport.rawSheets}
            onApplyMapping={handleApplyColumnMapping}
          />
        )}

        {view === 'preview' && activeImport && (
          <PreviewPage
            activeImport={activeImport}
            accounts={accounts}
            transactions={transactions}
            holdings={holdings}
            skippedRows={skippedRows}
            config={config}
            isAddingFiles={isLoading}
            onAddFiles={handleAddMoreFiles}
            onUpdateAccount={handleUpdateAccount}
            onUpdateTransaction={handleUpdateTransaction}
            onBulkToggleTransactions={handleBulkToggleTransactions}
            onUpdateHolding={handleUpdateHolding}
            onBulkToggleHoldings={handleBulkToggleHoldings}
            onBulkUpdateHoldingsDate={handleBulkUpdateHoldingsDate}
            onOpenMapper={() => setView('mapper')}
            onStartNewImport={handleStartNewImport}
            onToast={showToast}
          />
        )}

        {view === 'config' && (
          <ConfigPage
            config={config}
            templates={templates}
            onChangeConfig={handleChangeConfig}
            onDeleteTemplate={handleDeleteTemplate}
            onBackupRestored={async (summary) => {
              await hydrateAll();
              showToast(summary);
            }}
            onToast={showToast}
          />
        )}

        {view === 'about' && <AboutPage onGetStarted={() => setView('upload')} />}
      </main>

      {/* Footer */}
      <footer className="mt-10 border-t border-slate-800/80 bg-slate-900/60 px-6 py-5">
        <div className="max-w-6xl mx-auto flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs text-slate-400">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-slate-300 font-medium">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>100% Client-Side &amp; Offline — Your financial files never leave your browser.</span>
            </div>
            <p className="text-[11px] text-slate-500">
              Open-source (MIT License), shared as-is. Not affiliated with Quicken Inc. Always back up your Quicken data before importing.
            </p>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <button
              onClick={() => setView('about')}
              className="text-slate-400 hover:text-slate-100 transition cursor-pointer"
            >
              About
            </button>
            <a
              href="https://github.com/vsoneji/quicken-converter"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-indigo-400 hover:text-indigo-300 font-medium transition"
            >
              GitHub Repo
              <ExternalLink className="w-3 h-3" />
            </a>
            <a
              href="https://github.com/vsoneji/quicken-converter/blob/main/LICENSE"
              target="_blank"
              rel="noopener noreferrer"
              className="text-slate-400 hover:text-slate-100 transition"
            >
              MIT License
            </a>
          </div>
        </div>
      </footer>

      {/* Toast */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg bg-slate-900 border border-slate-700 shadow-xl text-xs font-medium text-slate-100 flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-emerald-400" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}
export default App;
