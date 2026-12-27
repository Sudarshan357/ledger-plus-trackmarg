import { describe, expect, it } from 'vitest';
import { csvCell } from './csv';

describe('csvCell', () => {
  it('neutralises anything a spreadsheet would run as a formula (audit M-8)', () => {
    for (const hostile of ['=1+1', '=HYPERLINK("http://evil","x")', '+cmd|/c calc', '-2+3', '@SUM(A1)', '\t=1+1', '\r=1+1']) {
      const cell = csvCell(hostile);
      expect(cell.startsWith(`"'`), hostile).toBe(true);
    }
  });

  it('leaves amounts numeric, including negative ones', () => {
    expect(csvCell('-1500.00')).toBe('"-1500.00"');
    expect(csvCell('250.50')).toBe('"250.50"');
    expect(csvCell('0.00')).toBe('"0.00"');
  });

  it('still quotes commas, quotes and newlines, and keeps ordinary text as it is', () => {
    expect(csvCell('Rent, March')).toBe('"Rent, March"');
    expect(csvCell('He said "pay"')).toBe('"He said ""pay"""');
    expect(csvCell('line one\nline two')).toBe('"line one\nline two"');
    expect(csvCell('राहुल ₹500')).toBe('"राहुल ₹500"');
    expect(csvCell(null)).toBe('""');
  });
});
