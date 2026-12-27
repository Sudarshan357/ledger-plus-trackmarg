// The financial definitions shared by the server and the web client.
//
// This file has NO imports and no platform dependencies on purpose: the backend imports it for
// authoritative calculations, and the web client imports the very same file for provisional,
// offline arithmetic. There is exactly one definition of what each individual-record entry does
// to a balance, and one definition of how a verdict is phrased. SQL only ever sums amounts per
// kind; it never re-implements the signs.

// ── Money (paise as BigInt) ─────────────────────────────────────────────────

/// 999,999,999,999.99 - the largest value a Decimal(14,2) column holds.
export const MAX_ENTRY_PAISE = 99_999_999_999_999n;

/// A decimal amount as the server returns it ("2500.00", "-800.50", "12") -> paise. Exact.
/// Returns null for anything that is not such a string; never rounds.
export function decimalToPaise(text: string): bigint | null {
  const match = /^(-)?([0-9]{1,16})(?:\.([0-9]{1,2}))?$/.exec(text);
  if (!match) return null;
  const abs = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'));
  return match[1] ? -abs : abs;
}

export function paiseToDecimal(paise: bigint): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  return `${negative ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

/// "₹2,500", "₹1,07,950.50" - Indian digit grouping, exact from paise. Paise are shown only when
/// there are any. The absolute value is formatted; direction is always stated in words.
export function formatRupeesExact(paise: bigint): string {
  const abs = paise < 0n ? -paise : paise;
  const rupees = (abs / 100n).toString();
  const fraction = abs % 100n;
  const lastThree = rupees.slice(-3);
  const rest = rupees.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${lastThree}` : lastThree;
  return `₹${grouped}${fraction === 0n ? '' : `.${fraction.toString().padStart(2, '0')}`}`;
}

// ── Individual records ──────────────────────────────────────────────────────

/// Balance convention for an individual record, used everywhere:
///   outstanding > 0  -> the person owes you
///   outstanding < 0  -> you owe the person
export const INDIVIDUAL_ENTRY_KINDS = ['expense', 'payment_made', 'incoming', 'payment_received'] as const;
export type IndividualEntryKind = (typeof INDIVIDUAL_ENTRY_KINDS)[number];

/// What each kind does to the outstanding balance. THE definition.
///   expense           You paid for them (money spent on their behalf, goods given)  +
///   payment_made      You paid them (for example, settling what you owe them)       +
///   incoming          They gave you money that is not a repayment (advance/deposit) -
///   payment_received  They paid you toward what they owe                            -
export const ENTRY_EFFECT: Readonly<Record<IndividualEntryKind, 1 | -1>> = {
  expense: 1,
  payment_made: 1,
  incoming: -1,
  payment_received: -1,
};

export function isIndividualEntryKind(value: unknown): value is IndividualEntryKind {
  return typeof value === 'string' && (INDIVIDUAL_ENTRY_KINDS as readonly string[]).includes(value);
}

/// Plain-language labels. `{name}` is replaced with the person's display name.
export const ENTRY_LABEL: Readonly<Record<IndividualEntryKind, string>> = {
  expense: 'You paid for {name}',
  payment_made: 'You paid {name}',
  incoming: 'You received from {name}',
  payment_received: '{name} paid you',
};

export function entryLabel(kind: IndividualEntryKind, name: string): string {
  return ENTRY_LABEL[kind].replace('{name}', name);
}

export type EntryTotals = Record<IndividualEntryKind, bigint>;

export function emptyTotals(): EntryTotals {
  return { expense: 0n, payment_made: 0n, incoming: 0n, payment_received: 0n };
}

/// Sum of amounts per kind -> outstanding, using ENTRY_EFFECT and nothing else.
export function outstandingFromTotals(totals: EntryTotals): bigint {
  let outstanding = 0n;
  for (const kind of INDIVIDUAL_ENTRY_KINDS) outstanding += BigInt(ENTRY_EFFECT[kind]) * totals[kind];
  return outstanding;
}

/// Outstanding over a list of live (not voided) entries whose amounts are exact decimal strings.
export function outstandingOf(entries: ReadonlyArray<{ kind: IndividualEntryKind; amount: string }>): bigint {
  const totals = emptyTotals();
  for (const entry of entries) {
    const paise = decimalToPaise(entry.amount);
    if (paise === null) throw new Error(`Not an exact amount: ${entry.amount}`);
    totals[entry.kind] += paise;
  }
  return outstandingFromTotals(totals);
}

export type IndividualVerdictStatus = 'person_owes_you' | 'you_owe_person' | 'settled';

export interface IndividualVerdict {
  status: IndividualVerdictStatus;
  /// Who pays and who is paid. Null when settled.
  payer: 'person' | 'you' | null;
  payee: 'person' | 'you' | null;
  /// Always non-negative: the size of the payment that would settle it.
  amountPaise: bigint;
}

export function individualVerdict(outstanding: bigint): IndividualVerdict {
  if (outstanding > 0n) return { status: 'person_owes_you', payer: 'person', payee: 'you', amountPaise: outstanding };
  if (outstanding < 0n) return { status: 'you_owe_person', payer: 'you', payee: 'person', amountPaise: -outstanding };
  return { status: 'settled', payer: null, payee: null, amountPaise: 0n };
}

export function describeIndividualVerdict(verdict: IndividualVerdict, personName: string): string {
  if (verdict.status === 'person_owes_you') return `${personName} owes you ${formatRupeesExact(verdict.amountPaise)}`;
  if (verdict.status === 'you_owe_person') return `You owe ${personName} ${formatRupeesExact(verdict.amountPaise)}`;
  return 'Settled — no outstanding amount';
}

// ── Partnerships ────────────────────────────────────────────────────────────

export interface PartyRef {
  userId: string;
  name: string;
}

/// The settlement ENGINE for partnerships stays in services/money.ts (computeSettlement). This
/// only phrases its result for a particular reader, so every screen says it the same way.
export function describePartnershipVerdict(
  settlement: { payer: PartyRef | null; payee: PartyRef | null; amountPaise: bigint },
  viewerUserId: string | null,
): string {
  const { payer, payee, amountPaise } = settlement;
  if (!payer || !payee || amountPaise === 0n) return 'Settled — no payment required';
  const amount = formatRupeesExact(amountPaise);
  if (payer.userId === viewerUserId) return `You pay ${payee.name} ${amount}`;
  if (payee.userId === viewerUserId) return `${payer.name} pays you ${amount}`;
  return `${payer.name} pays ${payee.name} ${amount}`;
}
