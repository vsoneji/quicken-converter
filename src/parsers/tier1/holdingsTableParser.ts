import type { HoldingRecord, ParsedFileInput, SkippedRowRecord } from '../../types/models';
import {
  buildNormalizedAccountKey,
  makeId,
  matchSkipPattern,
  parseAmount,
  parseDateToIso,
} from '../normalizers';
import type { ParseContext, ParsedAccountDraft, ParseOutput, StatementParser } from '../types';

interface HoldingsColumnIndices {
  headerRowIndex: number;
  nameCol: number;
  symbolCol: number;
  isinCol: number;
  qtyCol: number;
  priceCol: number;
  valueCol: number;
  dateCol: number;
}

function detectHoldingsHeader(rows: string[][]): HoldingsColumnIndices | null {
  const scanLimit = Math.min(rows.length, 25);

  for (let i = 0; i < scanLimit; i++) {
    const cells = rows[i].map((c) => c.trim().toLowerCase().replace(/\s+/g, ' '));
    let nameCol = -1;
    let symbolCol = -1;
    let isinCol = -1;
    let qtyCol = -1;
    let priceCol = -1;
    let valueCol = -1;
    let dateCol = -1;

    cells.forEach((c, idx) => {
      if (!c) return;
      if (isinCol === -1 && /^isin(\s*code|\s*no\.?)?$/.test(c)) {
        isinCol = idx;
      } else if (
        nameCol === -1 &&
        /^(stock\s*name|security\s*name|scrip\s*name|company\s*name|instrument|security|fund\s*name|scheme\s*name)$/.test(c)
      ) {
        nameCol = idx;
      } else if (
        symbolCol === -1 &&
        /^(stock|symbol|ticker|scrip\s*code|nse\s*symbol|bse\s*code)$/.test(c)
      ) {
        symbolCol = idx;
      } else if (
        qtyCol === -1 &&
        /^(allocated\s*quantity|total\s*quantity|quantity|qty\.?|units|shares|holding\s*qty|free\s*quantity|balance\s*qty)$/.test(c)
      ) {
        qtyCol = idx;
      } else if (
        priceCol === -1 &&
        /^(current\s*market\s*price|market\s*price|ltp|last\s*price|close\s*price|closing\s*price|unit\s*price|nav|price|cmp)$/.test(c)
      ) {
        priceCol = idx;
      } else if (
        valueCol === -1 &&
        /^(market\s*value|current\s*value|present\s*value|valuation|total\s*value|value)$/.test(c)
      ) {
        valueCol = idx;
      } else if (
        dateCol === -1 &&
        /^(as\s*of\s*date|valuation\s*date|price\s*date|date)$/.test(c)
      ) {
        dateCol = idx;
      }
    });

    const hasIdentifier = nameCol >= 0 || isinCol >= 0 || symbolCol >= 0;
    const hasQty = qtyCol >= 0;
    const hasPriceOrValue = priceCol >= 0 || valueCol >= 0;

    // Avoid mistaking bank statements (which have withdrawal/deposit/particulars)
    const isBankStatement = cells.some((c) =>
      /withdrawal|deposit|debit|credit|particulars|narration|transaction remarks/.test(c)
    );

    if (hasIdentifier && hasQty && hasPriceOrValue && !isBankStatement) {
      return {
        headerRowIndex: i,
        nameCol,
        symbolCol,
        isinCol,
        qtyCol,
        priceCol,
        valueCol,
        dateCol,
      };
    }
  }

  return null;
}

export const holdingsTableParser: StatementParser = {
  id: 'tier1-holdings-table',
  name: 'Investment / Demat Holdings Snapshot (CSV / Excel)',

  canParse(input: ParsedFileInput): number {
    if (input.sheets.length === 0) return 0;
    for (const sheet of input.sheets) {
      if (detectHoldingsHeader(sheet.rows)) {
        return 0.95;
      }
    }
    return 0;
  },

  parse(input: ParsedFileInput, ctx: ParseContext): ParseOutput {
    const skippedRows: SkippedRowRecord[] = [];
    const holdings: HoldingRecord[] = [];
    const warnings: string[] = [];

    // Try extracting account/client digits from filename (e.g., 7510065245_Demat.csv)
    const fileDigitsMatch = /(\d{4,})/.exec(input.filename);
    const rawAccountNum = fileDigitsMatch ? fileDigitsMatch[1] : input.filename.replace(/\.[^.]+$/, '');
    const masked = rawAccountNum.length > 4 ? `XXXX${rawAccountNum.slice(-4)}` : rawAccountNum;

    const accountId = makeId('acc');
    const accountDraft: ParsedAccountDraft = {
      id: accountId,
      accountKey: buildNormalizedAccountKey('INVST', rawAccountNum, 'demat-holdings'),
      accountNumberMasked: masked,
      detectedType: 'Investment / Demat Account',
      currency: ctx.config.currency,
      defaultQuickenName: fileDigitsMatch
        ? `Investment Account (${rawAccountNum.slice(-4)})`
        : 'Investment Account',
      defaultQuickenType: 'Invst',
    };

    const todayIso = new Date().toISOString().slice(0, 10);

    for (const sheet of input.sheets) {
      const cols = detectHoldingsHeader(sheet.rows);
      if (!cols) continue;

      for (let i = 0; i < cols.headerRowIndex; i++) {
        const raw = sheet.rows[i].filter((c) => c.trim()).join(' | ');
        if (raw) {
          skippedRows.push({
            id: makeId('skip'),
            importId: ctx.importId,
            rowIndex: i + 1,
            reason: 'Preamble row above holdings header',
            rawContent: raw,
          });
        }
      }

      for (let rIdx = cols.headerRowIndex + 1; rIdx < sheet.rows.length; rIdx++) {
        const row = sheet.rows[rIdx];
        const rowNumber = rIdx + 1;
        const rawLine = row.filter((c) => c.trim()).join(' | ');
        if (!rawLine) continue;

        const skipReason = matchSkipPattern(row);
        if (skipReason) {
          skippedRows.push({
            id: makeId('skip'),
            importId: ctx.importId,
            rowIndex: rowNumber,
            reason: skipReason,
            rawContent: rawLine,
          });
          continue;
        }

        const rawName = cols.nameCol >= 0 ? (row[cols.nameCol] ?? '').trim() : '';
        const rawSymbol = cols.symbolCol >= 0 ? (row[cols.symbolCol] ?? '').trim() : '';
        const isin = cols.isinCol >= 0 ? (row[cols.isinCol] ?? '').trim() : '';
        const securityName = rawName || rawSymbol || isin;

        const quantity = parseAmount(row[cols.qtyCol] ?? '');
        const rawPrice = cols.priceCol >= 0 ? parseAmount(row[cols.priceCol] ?? '') : null;
        const rawValue = cols.valueCol >= 0 ? parseAmount(row[cols.valueCol] ?? '') : null;

        if (!securityName || quantity === null || quantity <= 0) {
          skippedRows.push({
            id: makeId('skip'),
            importId: ctx.importId,
            rowIndex: rowNumber,
            reason: 'Zero quantity or non-holding row',
            rawContent: rawLine,
          });
          continue;
        }

        const unitPrice =
          rawPrice !== null
            ? rawPrice
            : rawValue !== null
              ? Math.round((rawValue / quantity) * 100) / 100
              : 0;
        const marketValue =
          rawValue !== null
            ? Math.round(rawValue * 100) / 100
            : Math.round(unitPrice * quantity * 100) / 100;

        const parsedDate =
          cols.dateCol >= 0
            ? parseDateToIso(row[cols.dateCol] ?? '', ctx.config.defaultInputDateOrder)
            : null;

        holdings.push({
          id: makeId('hold'),
          importId: ctx.importId,
          accountId,
          isin,
          securityName,
          quantity,
          unitPrice,
          marketValue,
          asOfDate: parsedDate ?? todayIso,
          isIncluded: true,
        });
      }
    }

    return {
      importKind: holdings.length > 0 ? 'holdings' : 'summary_only',
      detectedFormat: 'Investment Holdings Snapshot (CSV / Excel)',
      parserTier: 'tier1',
      status: holdings.length > 0 ? 'parsed' : 'no_transactions',
      accounts: holdings.length > 0 ? [accountDraft] : [],
      transactions: [],
      holdings,
      skippedRows,
      warnings,
    };
  },
};
