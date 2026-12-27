// CSV cell encoding for every export, kept apart from export.ts (which pulls in the PDF library)
// so it can be tested on its own.

/// RFC 4180 quoting: wrap every field and double any embedded quote. Notes routinely contain
/// commas and the occasional quotation mark, and an unescaped one silently shifts every
/// column after it.
///
/// And formula neutralisation. A spreadsheet runs a cell that begins with = + - @ (or a tab or a
/// carriage return ahead of one) as a formula, so a note like =HYPERLINK("http://...") - typed by
/// the OTHER partner, or by anyone whose name is on a record - would execute in whoever opened the
/// export (audit M-8). Such text is prefixed with an apostrophe, which spreadsheets show as text.
/// A plain signed number (the Amount column) is left alone so it stays numeric.
export function csvCell(value: unknown): string {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}
