// Request-body validation shared by every route that accepts financial input: new entries,
// edits, corrections, amendments and restores. One definition, so no path can be looser than
// another - before this existed, three routes each had their own copy and all three accepted
// "0x10" as sixteen rupees and 2026-02-31 as the third of March.
import { HttpError } from '../middleware/errorHandler.js';
import { MoneyParseError, paiseToDecimalString, parseAmountToPaise, type Paise } from './money.js';
import { isValidCategory, type TransactionType } from './categories.js';

export interface ParsedAmount {
  paise: Paise;
  /// Exact Decimal(14,2) string for the database.
  decimal: string;
}

export function parseAmount(value: unknown): ParsedAmount {
  try {
    const paise = parseAmountToPaise(value);
    return { paise, decimal: paiseToDecimalString(paise) };
  } catch (err) {
    if (err instanceof MoneyParseError) throw new HttpError(400, err.message, 'INVALID_AMOUNT');
    throw err;
  }
}

/// Business dates are bounded to a sane range. The lower bound also closes a real bug: Date.UTC
/// maps years 0-99 onto 1900-1999, so "0050-01-01" used to be stored as 1950.
const MIN_YEAR = 1900;
const MAX_YEAR = 2999;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/// Accepts only a real calendar date as YYYY-MM-DD and returns it at UTC midnight, matching how
/// the DATE column reads back. 2026-02-31 and 2025-02-29 are rejected, not rolled forward.
export function parseDate(value: unknown): Date {
  const invalid = () => new HttpError(400, 'Enter a valid date (YYYY-MM-DD)', 'INVALID_DATE');
  if (typeof value !== 'string') throw invalid();
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (!match) throw invalid();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12) throw invalid();
  if (day < 1 || day > daysInMonth(year, month)) throw invalid();
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw invalid();
  }
  return date;
}

/// A DATE value as YYYY-MM-DD, without timezone shifting.
export function formatDateOnly(value: Date): string {
  return `${String(value.getUTCFullYear()).padStart(4, '0')}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(
    value.getUTCDate(),
  ).padStart(2, '0')}`;
}

export function parseType(value: unknown): TransactionType {
  if (value === 'received' || value === 'expense') return value;
  throw new HttpError(400, 'Choose Received or Expense', 'INVALID_TYPE');
}

export function parseCategory(type: TransactionType, value: unknown): string {
  if (typeof value !== 'string' || !isValidCategory(type, value)) {
    throw new HttpError(400, 'Choose a valid category', 'INVALID_CATEGORY');
  }
  return value;
}

export function parseNotes(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'Notes must be text', 'INVALID_NOTES');
  const notes = value.trim();
  if (notes.length > 500) throw new HttpError(400, 'Notes are too long (500 characters max)', 'INVALID_NOTES');
  return notes;
}

/// Why a financially meaningful change is being made. Required for corrections and for undoing a
/// payment confirmation, so the history always says why it changed and not only that it did.
export function parseReason(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'Give a reason for this change', 'REASON_REQUIRED');
  }
  const reason = value.trim();
  if (reason.length < 3) throw new HttpError(400, 'Give a reason for this change', 'REASON_REQUIRED');
  if (reason.length > 500) throw new HttpError(400, 'The reason is too long (500 characters max)', 'REASON_REQUIRED');
  return reason;
}

/// An id from a request body: a non-empty string of plausible id characters, or undefined.
export function parseOptionalId(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new HttpError(400, `Invalid ${label}`, 'INVALID_ID');
  }
  return value;
}

export function parseRequiredId(value: unknown, label: string): string {
  const parsed = parseOptionalId(value, label);
  if (!parsed) throw new HttpError(400, `Missing ${label}`, 'INVALID_ID');
  return parsed;
}
