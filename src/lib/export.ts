import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { formatDate, formatDateShort, formatDateTime } from './format';
import type { ExportBundle, IndividualExportBundle } from './types';
import { csvCell } from './csv';

// jsPDF's built-in fonts are WinAnsi-encoded and have no glyph for the rupee sign, so a "₹"
// written into a PDF comes out as a wrong character. Embedding a Unicode font to fix that
// would add a few hundred KB to the bundle for one symbol, so printed documents use "Rs."
// instead. The CSV is UTF-8 and carries plain numbers, which is what a spreadsheet wants.
function rs(amount: number): string {
  const abs = Math.abs(amount).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  return `${amount < 0 ? '-' : ''}Rs. ${abs}`;
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoking immediately can cancel the download on some mobile browsers before it starts.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function safeName(value: string): string {
  return value.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'ledger';
}

// ── PDF ───────────────────────────────────────────────────────────────────

export function exportPdf(bundle: ExportBundle): void {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 40;
  let y = 48;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text(bundle.group.name, margin, y);

  y += 18;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(110);
  doc.text(
    `Partnership Ledger  |  Group code ${bundle.group.displayCode}  |  Generated ${formatDateTime(
      bundle.generatedAt,
    )}`,
    margin,
    y,
  );

  y += 22;
  doc.setDrawColor(220);
  doc.line(margin, y, pageWidth - margin, y);
  y += 24;

  // Partners
  doc.setTextColor(20);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('Partners', margin, y);
  y += 6;
  autoTable(doc, {
    startY: y + 4,
    margin: { left: margin, right: margin },
    head: [['Name', 'Phone', 'Role', 'Joined']],
    body: bundle.partners.map((p) => [p.name, p.phone, p.role, formatDateShort(p.joinedAt)]),
    theme: 'grid',
    headStyles: { fillColor: [17, 24, 39], fontSize: 9 },
    bodyStyles: { fontSize: 9 },
  });
  y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 26;

  // Current session
  const session = bundle.currentSession;
  const current = bundle.current;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text(
    `Current session #${String(session.seq).padStart(3, '0')}  (from ${formatDateShort(
      session.startedAt,
    )})`,
    margin,
    y,
  );

  autoTable(doc, {
    startY: y + 10,
    margin: { left: margin, right: margin },
    head: [['Partner', 'Received', 'Expenses', 'Net', 'Share balance']],
    body: [
      ...current.partners.map((p) => [
        p.name,
        rs(p.received),
        rs(p.expense),
        rs(p.net),
        `${p.shareBalance > 0 ? '+' : ''}${rs(p.shareBalance)}`,
      ]),
      [
        { content: 'Total', styles: { fontStyle: 'bold' as const } },
        { content: rs(current.totalReceived), styles: { fontStyle: 'bold' as const } },
        { content: rs(current.totalExpense), styles: { fontStyle: 'bold' as const } },
        { content: rs(current.totalProfit), styles: { fontStyle: 'bold' as const } },
        { content: `${rs(current.sharePerPartner)} each`, styles: { fontStyle: 'bold' as const } },
      ],
    ],
    theme: 'grid',
    headStyles: { fillColor: [17, 24, 39], fontSize: 9 },
    bodyStyles: { fontSize: 9 },
  });
  y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 18;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  if (current.from && current.to && current.amount > 0) {
    doc.text(`Settlement: ${current.from.name} pays ${current.to.name} ${rs(current.amount)}`, margin, y);
  } else {
    doc.text('Settlement: all square - nothing to transfer.', margin, y);
  }
  y += 26;

  // Transaction history
  doc.setFontSize(12);
  doc.text('Transaction history', margin, y);
  autoTable(doc, {
    startY: y + 10,
    margin: { left: margin, right: margin },
    head: [['Date', 'Session', 'Type', 'Category', 'Partner', 'Amount', 'Notes']],
    body: bundle.transactions.map((t) => [
      formatDate(t.date),
      `#${String(t.sessionSeq ?? 0).padStart(3, '0')}`,
      `${t.type === 'received' ? 'Received' : 'Expense'}${t.isReversal ? ' (reversal)' : t.correctionOfId ? ' (correction)' : ''}`,
      t.category,
      t.ownerName,
      `${(t.type === 'received') !== Boolean(t.isReversal) ? '+' : '-'}${rs(t.amount)}`,
      t.notes,
    ]),
    theme: 'striped',
    headStyles: { fillColor: [17, 24, 39], fontSize: 9 },
    bodyStyles: { fontSize: 8.5 },
    columnStyles: { 6: { cellWidth: 110 } },
  });
  y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 26;

  // Past settlements
  if (bundle.settlements.length > 0) {
    if (y > doc.internal.pageSize.getHeight() - 140) {
      doc.addPage();
      y = 48;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.text('Settlement history', margin, y);
    autoTable(doc, {
      startY: y + 10,
      margin: { left: margin, right: margin },
      head: [['Settlement', 'Period', 'Received', 'Expenses', 'Profit', 'Direction', 'Amount']],
      body: bundle.settlements.map((s) => [
        s.label,
        `${formatDateShort(s.startedAt)} - ${formatDateShort(s.closedAt)}`,
        rs(s.totalReceived),
        rs(s.totalExpense),
        rs(s.totalProfit),
        s.fromUserName ? `${s.fromUserName} -> ${s.toUserName}` : 'All square',
        rs(s.amount),
      ]),
      theme: 'grid',
      headStyles: { fillColor: [17, 24, 39], fontSize: 9 },
      bodyStyles: { fontSize: 8.5 },
    });
  }

  // Footer on every page, added at the end so the total page count is known.
  const pages = doc.getNumberOfPages();
  for (let page = 1; page <= pages; page += 1) {
    doc.setPage(page);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(140);
    doc.text(
      `Ledger+  |  Powered by Trackmarg  |  Page ${page} of ${pages}`,
      margin,
      doc.internal.pageSize.getHeight() - 22,
    );
  }

  doc.save(`${safeName(bundle.group.name)}-ledger-${bundle.generatedAt.slice(0, 10)}.pdf`);
}

// ── Individual records ────────────────────────────────────────────────────
// A statement of what stands between one person and the people they keep records about.
//
// Kept separate from the partnership document rather than parameterised out of it, because they
// answer different questions and share no sections: there is no profit to split here, no partner
// to name, no settlement between account holders, and no group code to print in the header. What
// they do share - the page furniture, the "Rs." convention, the download - is shared.

function scopeLine(bundle: IndividualExportBundle): string {
  const range = bundle.scope.allHistory
    ? 'All history'
    : `${bundle.scope.from ? formatDate(bundle.scope.from) : 'the beginning'} to ${
        bundle.scope.to ? formatDate(bundle.scope.to) : 'today'
      }`;
  const who = bundle.scope.personId ? '1 person' : `${bundle.records.length} people`;
  return `${who}  |  ${range}  |  Generated ${formatDateTime(bundle.generatedAt)}`;
}

export function exportIndividualPdf(bundle: IndividualExportBundle): void {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 40;
  let y = 48;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text('Personal records', margin, y);

  y += 18;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(110);
  doc.text(`${bundle.owner.name}  |  ${scopeLine(bundle)}`, margin, y);

  y += 22;
  doc.setDrawColor(220);
  doc.line(margin, y, pageWidth - margin, y);
  y += 26;

  for (const record of bundle.records) {
    if (y > doc.internal.pageSize.getHeight() - 140) {
      doc.addPage();
      y = 48;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.setTextColor(20);
    doc.text(record.displayName, margin, y);
    y += 15;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(110);
    doc.text(record.verdict.summary.replace('₹', 'Rs. '), margin, y);
    y += 16;

    if (record.entries.length > 0) {
      autoTable(doc, {
        startY: y,
        margin: { left: margin, right: margin },
        head: [['Date', 'Entry', 'Amount', 'Note', 'Status']],
        body: record.entries.map((entry) => [
          formatDate(entry.date),
          entry.label,
          rs(Number(entry.amountExact)),
          entry.notes || '',
          // Voided and corrected entries stay in the document, marked. An export that quietly
          // dropped them would not be the history it claims to be.
          entry.voided ? `Voided: ${entry.voidReason ?? ''}` : entry.replacesEntryId ? 'Correction' : '',
        ]),
        styles: { fontSize: 9, cellPadding: 4 },
        headStyles: { fillColor: [245, 245, 245], textColor: 60 },
      });
      y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 14;
    } else {
      doc.text('No entries in this range.', margin, y);
      y += 16;
    }

    const closed = record.sessions.filter((session) => session.status === 'closed');
    if (closed.length > 0) {
      autoTable(doc, {
        startY: y,
        margin: { left: margin, right: margin },
        head: [['Session', 'Closed', 'Result', 'Settled']],
        body: closed.map((session) => [
          `#${session.seq}`,
          session.closedAt ? formatDateShort(session.closedAt) : '',
          (session.result ?? '').replace('₹', 'Rs. '),
          session.settled ? 'Yes' : 'No',
        ]),
        styles: { fontSize: 9, cellPadding: 4 },
        headStyles: { fillColor: [245, 245, 245], textColor: 60 },
      });
      y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 20;
    } else {
      y += 6;
    }
  }

  if (bundle.records.length === 0) {
    doc.setTextColor(110);
    doc.text('No records to export.', margin, y);
  }

  const pages = doc.getNumberOfPages();
  for (let page = 1; page <= pages; page++) {
    doc.setPage(page);
    doc.setFontSize(8);
    doc.setTextColor(150);
    doc.text(`Page ${page} of ${pages}`, margin, doc.internal.pageSize.getHeight() - 22);
  }

  const who = bundle.records.length === 1 ? safeName(bundle.records[0].displayName) : 'all';
  doc.save(`personal-records-${who}-${bundle.generatedAt.slice(0, 10)}.pdf`);
}

export function exportIndividualCsv(bundle: IndividualExportBundle): void {
  const header = ['Person', 'Entry ID', 'Date', 'Entry', 'Kind', 'Amount', 'Note', 'Category', 'Session', 'Status'];
  const seqById = new Map<string, number>();
  for (const record of bundle.records) {
    for (const session of record.sessions) seqById.set(session.id, session.seq);
  }

  const rows = bundle.records.flatMap((record) =>
    record.entries.map((entry) => [
      record.displayName,
      entry.id,
      entry.date,
      entry.label,
      entry.kind,
      // Signed by what it does to the balance, and 0 for a voided entry, which no longer counts -
      // so a SUM over the column is what these entries come to, not the turnover. Exact, from the
      // decimal string, and unformatted, so a spreadsheet keeps it numeric.
      entry.voided ? '0.00' : signedExact(entry.amountExact, entry.effect < 0),
      entry.notes,
      entry.category,
      seqById.get(entry.sessionId) ?? '',
      entry.voided ? `voided: ${entry.voidReason ?? ''}` : entry.replacesEntryId ? 'correction' : 'live',
    ]),
  );

  const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  const blob = new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8;' });
  const who = bundle.records.length === 1 ? safeName(bundle.records[0].displayName) : 'all';
  download(blob, `personal-records-${who}-${bundle.generatedAt.slice(0, 10)}.csv`);
}

// ── CSV ───────────────────────────────────────────────────────────────────

/// "1500.00" -> "-1500.00" when negative. String-only, so no amount passes through a float.
function signedExact(exact: string, negative: boolean): string {
  const abs = exact.startsWith('-') ? exact.slice(1) : exact;
  return negative && !/^0(\.0+)?$/.test(abs) ? `-${abs}` : abs;
}

/// What a partnership entry is, beyond its type: a reversal cancels an earlier entry and counts the
/// other way; a correction replaces one.
function lineageOf(t: { isReversal?: boolean; reversalOfId?: string | null; correctionOfId?: string | null; reason?: string | null }): string {
  if (t.isReversal) return `Reversal of ${t.reversalOfId}${t.reason ? ` - ${t.reason}` : ''}`;
  if (t.correctionOfId) return `Correction of ${t.correctionOfId}${t.reason ? ` - ${t.reason}` : ''}`;
  return '';
}

export function exportCsv(bundle: ExportBundle): void {
  const header = [
    'Transaction ID',
    'Date',
    'Type',
    'Category',
    'Amount',
    'Owner',
    'Notes',
    'Created At',
    'Session ID',
    'Session No',
    'Status',
  ];

  const rows = bundle.transactions.map((t) => [
    t.id,
    t.date,
    t.type,
    t.category,
    // Unformatted so the column stays numeric in a spreadsheet; signed so a SUM over it is the
    // actual net rather than the turnover - and a reversal counts the opposite way to its type,
    // which is what it does in every total (it used to be signed by type alone, audit M-11).
    signedExact(t.amountExact, (t.type === 'received') === Boolean(t.isReversal)),
    t.ownerName,
    t.notes,
    t.createdAt,
    t.sessionId,
    t.sessionSeq ?? '',
    lineageOf(t),
  ]);

  const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');

  // The BOM is what makes Excel read this as UTF-8 rather than the local codepage - without
  // it, any non-ASCII character in a name or note is mangled on open.
  const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8;' });
  download(blob, `${safeName(bundle.group.name)}-transactions-${bundle.generatedAt.slice(0, 10)}.csv`);
}
