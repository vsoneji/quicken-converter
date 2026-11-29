import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type TransactionRecord } from '../src/types/models';
import { readStatementBuffer } from '../src/readers';
import { runParsingPipeline } from '../src/parsers/pipeline';
import {
  checkFileCompatibility,
  computeBufferHash,
  extractAnchorProfileFromOutput,
  mergeTransactionsWithDedup,
  type AnchorProfile,
} from '../src/parsers/batchMerger';

function loadSample(filename: string): ArrayBuffer {
  const buf = readFileSync(resolve(process.cwd(), 'samples', filename));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

describe('Multi-file compatibility & automatic deduplication', () => {
  it('Rule 1: accepts different extensions (.csv + .pdf) when both share the same account number', async () => {
    // monthly-statement-noisy-01.csv has XXXXXXXX1001; bank-statement-01.pdf has 009901071001 (both last 4 = 1001)
    const csvBuf = loadSample('monthly-statement-noisy-01.csv');
    const pdfBuf = loadSample('bank-statement-01.pdf');

    const csvOut = runParsingPipeline(
      await readStatementBuffer('monthly-statement-noisy-01.csv', csvBuf),
      { importId: 'imp-1', config: DEFAULT_CONFIG, savedTemplates: [] }
    );
    const pdfOut = runParsingPipeline(
      await readStatementBuffer('bank-statement-01.pdf', pdfBuf),
      { importId: 'imp-1', config: DEFAULT_CONFIG, savedTemplates: [] }
    );

    const anchorInfo = extractAnchorProfileFromOutput(csvOut);
    const anchor: AnchorProfile = {
      importKind: csvOut.importKind,
      hasAccountNumber: anchorInfo.hasAccountNumber,
      accountKey: anchorInfo.accountKey,
      accountCount: anchorInfo.accountCount,
      existingFileHashes: new Set([await computeBufferHash(csvBuf)]),
    };

    const res = checkFileCompatibility(anchor, await computeBufferHash(pdfBuf), pdfOut);
    expect(res.compatible).toBe(true);
  });

  it('Rule 2: rejects different account number and rejects mixing account-number with no-account-number', async () => {
    // monthly-statement-noisy-01.csv (1001) vs detailed-statement-01.xlsx (2002)
    const csvBuf = loadSample('monthly-statement-noisy-01.csv');
    const xlsxBuf = loadSample('detailed-statement-01.xlsx');

    const csvOut = runParsingPipeline(
      await readStatementBuffer('monthly-statement-noisy-01.csv', csvBuf),
      { importId: 'imp-2', config: DEFAULT_CONFIG, savedTemplates: [] }
    );
    const xlsxOut = runParsingPipeline(
      await readStatementBuffer('detailed-statement-01.xlsx', xlsxBuf),
      { importId: 'imp-2', config: DEFAULT_CONFIG, savedTemplates: [] }
    );

    const anchorInfo = extractAnchorProfileFromOutput(csvOut);
    const anchor: AnchorProfile = {
      importKind: csvOut.importKind,
      hasAccountNumber: anchorInfo.hasAccountNumber,
      accountKey: anchorInfo.accountKey,
      accountCount: anchorInfo.accountCount,
      existingFileHashes: new Set([await computeBufferHash(csvBuf)]),
    };

    const diffAcct = checkFileCompatibility(anchor, await computeBufferHash(xlsxBuf), xlsxOut);
    expect(diffAcct.compatible).toBe(false);
    if (!diffAcct.compatible) {
      expect(diffAcct.reason).toContain('Different account');
    }

    // Mixing with a file that has NO account number
    const noAcctCsv = new TextEncoder().encode(
      'Date,Description,Amount\n2025-01-05,Coffee,-5.00\n'
    );
    const noAcctOut = runParsingPipeline(
      await readStatementBuffer('generic.csv', noAcctCsv.buffer),
      { importId: 'imp-2', config: DEFAULT_CONFIG, savedTemplates: [] }
    );
    const mixed = checkFileCompatibility(anchor, 'hash-no-acct', noAcctOut);
    expect(mixed.compatible).toBe(false);
    if (!mixed.compatible) {
      expect(mixed.reason).toContain('No account number');
    }

    // Two files both with NO account number -> compatible!
    const noAcctAnchorInfo = extractAnchorProfileFromOutput(noAcctOut);
    const noAcctAnchor: AnchorProfile = {
      importKind: 'transactions',
      hasAccountNumber: noAcctAnchorInfo.hasAccountNumber,
      accountKey: noAcctAnchorInfo.accountKey,
      accountCount: 1,
      existingFileHashes: new Set(['hash-no-acct']),
    };
    const resBothNone = checkFileCompatibility(noAcctAnchor, 'hash-no-acct-2', noAcctOut);
    expect(resBothNone.compatible).toBe(true);
  });

  it('Rule 3: auto-deduplicates overlapping cross-file rows while preserving identical intra-file rows', () => {
    const makeTx = (id: string, date: string, amount: number, remarks: string): TransactionRecord => ({
      id,
      importId: 'imp-3',
      accountId: 'acc-1',
      rowIndex: 1,
      txDate: date,
      amount,
      rawRemarks: remarks,
      payee: remarks,
      memo: remarks,
      category: '',
      clearedStatus: '',
      isIncluded: true,
      warnings: [],
    });

    // File 1 has 1 coffee purchase on Jan 5 and 1 salary on Jan 10
    const existing = [
      makeTx('t1', '2025-01-05', -5, 'COFFEE SHOP'),
      makeTx('t2', '2025-01-10', 5000, 'PAYROLL'),
    ];

    // File 2 overlaps Jan 5 (with TWO identical coffee purchases — 1 overlaps File 1, 1 is a legitimate second coffee!)
    // plus a new Jan 12 grocery purchase
    const incoming = [
      makeTx('t3', '2025-01-05', -5, '  coffee   shop  '),
      makeTx('t4', '2025-01-05', -5, 'COFFEE SHOP'),
      makeTx('t5', '2025-01-12', -120, 'GROCERY'),
    ];

    const res = mergeTransactionsWithDedup(existing, incoming, 'imp-3', 'file-2', 'feb.csv');
    expect(res.dedupedCount).toBe(1);
    expect(res.addedCount).toBe(2);
    expect(res.merged).toHaveLength(4);
    expect(res.dedupSkippedRows).toHaveLength(1);
    expect(res.merged.map((t) => t.txDate)).toEqual([
      '2025-01-05',
      '2025-01-05',
      '2025-01-10',
      '2025-01-12',
    ]);
  });

  it('Rule 4: rejects adding any second file when anchor is a holdings snapshot', async () => {
    const holdBuf = loadSample('demat-holdings-01.csv');
    const holdOut = runParsingPipeline(
      await readStatementBuffer('demat-holdings-01.csv', holdBuf),
      { importId: 'imp-4', config: DEFAULT_CONFIG, savedTemplates: [] }
    );
    const anchor: AnchorProfile = {
      importKind: holdOut.importKind,
      hasAccountNumber: false,
      accountKey: holdOut.accounts[0].accountKey,
      accountCount: 1,
      existingFileHashes: new Set(['hash-1']),
    };

    const res = checkFileCompatibility(anchor, 'hash-2', holdOut);
    expect(res.compatible).toBe(false);
    if (!res.compatible) {
      expect(res.reason).toContain('one file at a time');
    }
  });

  it('Rule 5: rejects multi-account file when anchor is single-account', async () => {
    const singleBuf = loadSample('monthly-statement-noisy-01.csv');
    const multiBuf = loadSample('sbi-multi-account-01.csv');

    const singleOut = runParsingPipeline(
      await readStatementBuffer('monthly-statement-noisy-01.csv', singleBuf),
      { importId: 'imp-5', config: DEFAULT_CONFIG, savedTemplates: [] }
    );
    const multiOut = runParsingPipeline(
      await readStatementBuffer('sbi-multi-account-01.csv', multiBuf),
      { importId: 'imp-5', config: DEFAULT_CONFIG, savedTemplates: [] }
    );

    const anchorInfo = extractAnchorProfileFromOutput(singleOut);
    const anchor: AnchorProfile = {
      importKind: 'transactions',
      hasAccountNumber: anchorInfo.hasAccountNumber,
      accountKey: anchorInfo.accountKey,
      accountCount: anchorInfo.accountCount,
      existingFileHashes: new Set(['hash-single']),
    };

    const res = checkFileCompatibility(anchor, 'hash-multi', multiOut);
    expect(res.compatible).toBe(false);
    if (!res.compatible) {
      expect(res.reason).toContain('Multi-account');
    }
  });

  it('rejects exact duplicate files by SHA-256 hash', async () => {
    const buf = loadSample('monthly-statement-noisy-01.csv');
    const hash = await computeBufferHash(buf);
    const out = runParsingPipeline(
      await readStatementBuffer('monthly-statement-noisy-01.csv', buf),
      { importId: 'imp-6', config: DEFAULT_CONFIG, savedTemplates: [] }
    );
    const anchorInfo = extractAnchorProfileFromOutput(out);
    const anchor: AnchorProfile = {
      importKind: 'transactions',
      hasAccountNumber: anchorInfo.hasAccountNumber,
      accountKey: anchorInfo.accountKey,
      accountCount: anchorInfo.accountCount,
      existingFileHashes: new Set([hash]),
    };

    const res = checkFileCompatibility(anchor, hash, out);
    expect(res.compatible).toBe(false);
    if (!res.compatible) {
      expect(res.reason).toContain('Duplicate file');
    }
  });

  it('accepts a 0-transaction monthly statement for the same account instead of rejecting it', async () => {
    const activeBuf = loadSample('monthly-statement-noisy-01.csv'); // account XXXXXXXX1001
    const activeOut = runParsingPipeline(
      await readStatementBuffer('monthly-statement-noisy-01.csv', activeBuf),
      { importId: 'imp-7', config: DEFAULT_CONFIG, savedTemplates: [] }
    );

    const emptyMonthCsv = new TextEncoder().encode(
      [
        'STATEMENT SUMMARY for Customer ID : XXXXX0001 as on May 31  2025',
        'ACCOUNT DETAILS - INR',
        'ACCOUNT TYPE,A/C. BALANCE (I), FIXED DEPOSITS (LINKED) BAL. (II), TOTAL BALANCE (I+II), NOMINATION',
        'Savings - NRE A/c XXXXXXXX1001,105420.50,0.00,105420.50,Registered',
        'Total,105420.50,0.00,105420.50',
        '',
        'Account Related Other Information',
        'ACCOUNT TYPE, ACCOUNT NUMBER, MICR CODE, IFS CODE, NAME OF NOMINEE*, NAME OF MANDATE HOLDER',
        'Savings - NRE,XXXXXXXX1001,400229000,BANK0000099,-,JORDAN TAYLOR',
      ].join('\n')
    );

    const emptyOut = runParsingPipeline(
      await readStatementBuffer('monthly-empty-2025-05.csv', emptyMonthCsv.buffer),
      { importId: 'imp-7', config: DEFAULT_CONFIG, savedTemplates: [] }
    );

    expect(emptyOut.parserTier).toBe('tier1');
    expect(emptyOut.importKind).toBe('transactions');
    expect(emptyOut.transactions).toHaveLength(0);
    expect(emptyOut.accounts).toHaveLength(1);
    expect(emptyOut.accounts[0].accountKey).toBe('BANK-1001');

    const anchorInfo = extractAnchorProfileFromOutput(activeOut);
    const anchor: AnchorProfile = {
      importKind: activeOut.importKind,
      hasAccountNumber: anchorInfo.hasAccountNumber,
      accountKey: anchorInfo.accountKey,
      accountCount: anchorInfo.accountCount,
      existingFileHashes: new Set(['hash-active']),
    };

    const res = checkFileCompatibility(anchor, 'hash-empty-same-acct', emptyOut);
    expect(res.compatible).toBe(true);
  });

  it('accepts a 0-transaction monthly bank statement PDF for the same account', () => {
    const emptyPdfOut = runParsingPipeline(
      {
        filename: 'monthly-empty-2026-08.pdf',
        fileSize: 1024,
        fileType: 'pdf',
        sheets: [],
        pdfPages: [
          {
            pageNumber: 1,
            items: [
              { str: 'Summary of Accounts held under Customer ID : XXXXX0001 as on August 31, 2026.', x: 34, y: 553, width: 300 },
              { str: 'ACCOUNT DETAILS - INR', x: 34, y: 534, width: 120 },
              { str: 'Savings - NRO A/c XXXXXXXX1001', x: 37, y: 495, width: 150 },
              { str: '68,683.08', x: 417, y: 495, width: 45 },
            ],
          },
        ],
      },
      { importId: 'imp-8', config: DEFAULT_CONFIG, savedTemplates: [] }
    );

    expect(emptyPdfOut.parserTier).toBe('tier1');
    expect(emptyPdfOut.importKind).toBe('transactions');
    expect(emptyPdfOut.transactions).toHaveLength(0);
    expect(emptyPdfOut.accounts).toHaveLength(1);
    expect(emptyPdfOut.accounts[0].accountKey).toBe('BANK-1001');

    const anchor: AnchorProfile = {
      importKind: 'transactions',
      hasAccountNumber: true,
      accountKey: 'BANK-1001',
      accountCount: 1,
      existingFileHashes: new Set(['hash-csv-1001']),
    };
    const res = checkFileCompatibility(anchor, 'hash-empty-pdf-1001', emptyPdfOut);
    expect(res.compatible).toBe(true);
  });
});
