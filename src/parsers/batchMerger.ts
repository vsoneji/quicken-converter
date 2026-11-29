import type {
  ActiveImport,
  ImportedFileSummary,
  SkippedRowRecord,
  TransactionRecord,
} from '../types/models';
import { hasDetectedAccountNumber, makeId } from './normalizers';
import type { ParseOutput } from './types';

export async function computeBufferHash(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Deterministic fallback for environments without WebCrypto subtle
  const bytes = new Uint8Array(buffer);
  let h1 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
  }
  return `fnv-${bytes.length}-${(h1 >>> 0).toString(16)}`;
}

export function txDedupeSignature(tx: Pick<TransactionRecord, 'txDate' | 'amount' | 'rawRemarks'>): string {
  const cents = Math.round(tx.amount * 100);
  const normRemarks = tx.rawRemarks.toLowerCase().replace(/\s+/g, ' ').trim();
  return `${tx.txDate}|${cents}|${normRemarks}`;
}

export function computeDateRange(txs: TransactionRecord[]): { min: string; max: string } | undefined {
  if (txs.length === 0) return undefined;
  let min = txs[0].txDate;
  let max = txs[0].txDate;
  for (const t of txs) {
    if (t.txDate < min) min = t.txDate;
    if (t.txDate > max) max = t.txDate;
  }
  return { min, max };
}

export interface AnchorProfile {
  importKind: ActiveImport['importKind'];
  hasAccountNumber: boolean;
  accountKey: string;
  accountCount: number;
  existingFileHashes: Set<string>;
}

export function extractAnchorProfileFromOutput(output: ParseOutput): {
  hasAccountNumber: boolean;
  accountKey: string;
  accountCount: number;
} {
  const firstAcc = output.accounts[0];
  if (!firstAcc) {
    return { hasAccountNumber: false, accountKey: '', accountCount: 0 };
  }
  return {
    hasAccountNumber: hasDetectedAccountNumber(firstAcc.accountNumberMasked),
    accountKey: firstAcc.accountKey,
    accountCount: output.accounts.length,
  };
}

export function checkFileCompatibility(
  anchor: AnchorProfile,
  candidateHash: string,
  candidate: ParseOutput
): { compatible: true } | { compatible: false; reason: string } {
  // Rule: Exact duplicate file
  if (anchor.existingFileHashes.has(candidateHash)) {
    return { compatible: false, reason: 'Duplicate file (already loaded in this import)' };
  }

  // Rule 4: Holdings snapshots are strictly 1 file at a time
  if (anchor.importKind === 'holdings') {
    return {
      compatible: false,
      reason: 'Holdings snapshots are processed one file at a time only',
    };
  }

  // Rule: Candidate must be transactions (not holdings, summary_only, or needs_mapping)
  if (candidate.importKind === 'holdings') {
    return {
      compatible: false,
      reason: 'Incompatible file type (investment holdings cannot be merged with bank transactions)',
    };
  }
  if (candidate.importKind === 'needs_mapping' || candidate.status === 'needs_mapping') {
    return {
      compatible: false,
      reason: 'Unrecognized format (does not match the anchor layout or any saved template)',
    };
  }
  if (candidate.importKind !== 'transactions') {
    return {
      compatible: false,
      reason: 'No exportable transactions found in this file',
    };
  }
  if (candidate.transactions.length === 0 && candidate.accounts.length === 0) {
    return {
      compatible: false,
      reason: 'No exportable transactions or matching account found in this file',
    };
  }

  // Rule 5: Multi-account mismatch (1 vs >1 accounts)
  const candProfile = extractAnchorProfileFromOutput(candidate);
  if (anchor.accountCount === 1 && candProfile.accountCount > 1) {
    return {
      compatible: false,
      reason: `Multi-account file (${candProfile.accountCount} accounts) cannot be merged into a single-account import`,
    };
  }
  if (anchor.accountCount > 1 && candProfile.accountCount !== anchor.accountCount) {
    return {
      compatible: false,
      reason: `Account count mismatch (expected ${anchor.accountCount} accounts, found ${candProfile.accountCount})`,
    };
  }

  // Rule 2: All-or-None Account Number Rule
  if (anchor.hasAccountNumber && !candProfile.hasAccountNumber) {
    return {
      compatible: false,
      reason: `No account number detected (anchor file has account ${anchor.accountKey})`,
    };
  }
  if (!anchor.hasAccountNumber && candProfile.hasAccountNumber) {
    return {
      compatible: false,
      reason: `Account number detected (${candProfile.accountKey}), but anchor file has no account number`,
    };
  }
  if (anchor.hasAccountNumber && candProfile.hasAccountNumber) {
    if (candProfile.accountKey !== anchor.accountKey) {
      return {
        compatible: false,
        reason: `Different account detected (${candProfile.accountKey} vs. anchor ${anchor.accountKey})`,
      };
    }
  }

  return { compatible: true };
}

/**
 * Occurrence-aware cross-file deduplication:
 * Counts how many times each signature appears in existingTransactions (from prior files).
 * If a new file contains a signature that already appeared N times in prior files,
 * up to N occurrences in the new file are treated as cross-file duplicates and omitted
 * (logged into skippedRows). Legitimate identical transactions within the same file
 * are preserved as long as they exceed prior-file occurrences.
 */
export function mergeTransactionsWithDedup(
  existingTransactions: TransactionRecord[],
  incomingTransactions: TransactionRecord[],
  importId: string,
  fileId: string,
  sourceFilename: string
): {
  merged: TransactionRecord[];
  addedCount: number;
  dedupedCount: number;
  dedupSkippedRows: SkippedRowRecord[];
} {
  const existingCounts = new Map<string, number>();
  for (const tx of existingTransactions) {
    const sig = txDedupeSignature(tx);
    existingCounts.set(sig, (existingCounts.get(sig) ?? 0) + 1);
  }

  const seenInIncoming = new Map<string, number>();
  const accepted: TransactionRecord[] = [];
  const dedupSkippedRows: SkippedRowRecord[] = [];

  for (const tx of incomingTransactions) {
    const sig = txDedupeSignature(tx);
    const priorCount = existingCounts.get(sig) ?? 0;
    const incomingSoFar = seenInIncoming.get(sig) ?? 0;
    seenInIncoming.set(sig, incomingSoFar + 1);

    if (incomingSoFar < priorCount) {
      dedupSkippedRows.push({
        id: makeId('skip'),
        importId,
        fileId,
        sourceFilename,
        rowIndex: tx.rowIndex,
        reason: `Auto-deduplicated (already present in an earlier loaded file)`,
        rawContent: `${tx.txDate} | ${tx.amount.toFixed(2)} | ${tx.rawRemarks}`,
      });
      continue;
    }

    accepted.push({
      ...tx,
      fileId,
      sourceFilename,
    });
  }

  const merged = [...existingTransactions, ...accepted].sort((a, b) => {
    const dateCmp = a.txDate.localeCompare(b.txDate);
    if (dateCmp !== 0) return dateCmp;
    return a.rowIndex - b.rowIndex;
  });

  return {
    merged,
    addedCount: accepted.length,
    dedupedCount: dedupSkippedRows.length,
    dedupSkippedRows,
  };
}

export function buildRejectedFileSummary(params: {
  filename: string;
  fileSize: number;
  fileHash: string;
  fileType: ImportedFileSummary['fileType'];
  detectedFormat?: string;
  parserTier?: ImportedFileSummary['parserTier'];
  reason: string;
}): ImportedFileSummary {
  return {
    fileId: makeId('file'),
    filename: params.filename,
    fileSize: params.fileSize,
    fileHash: params.fileHash,
    fileType: params.fileType,
    detectedFormat: params.detectedFormat ?? 'Incompatible File',
    parserTier: params.parserTier ?? 'tier3',
    status: 'rejected',
    rejectionReason: params.reason,
    isAnchor: false,
    rowCount: 0,
    uploadedAt: new Date().toISOString(),
  };
}
