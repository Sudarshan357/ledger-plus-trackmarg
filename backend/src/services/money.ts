import { Prisma } from '@prisma/client';

// Every calculation in Ledger+ runs on integer PAISE held as BigInt, never on floating-point
// rupees. Money enters the system only as a canonical decimal STRING, which is converted to paise
// digit by digit - it never passes through Number(), parseFloat() or toFixed(), so there is no
// point at which binary floating point can round it. Rupees as JS numbers exist only at the JSON
// boundary, for display (toRupees).
//
// Supported currency precision: INR, two decimal places (paise). Supported magnitude per entry:
// 0.01 to 999,999,999,999.99, the range of the Decimal(14,2) columns.

export type Paise = bigint;

/// 999,999,999,999.99 - the largest value a Decimal(14,2) column holds.
export const MAX_STORABLE_PAISE: Paise = 99_999_999_999_999n;

export type MoneyParseFailure = 'type' | 'format' | 'precision' | 'zero' | 'range';

export class MoneyParseError extends Error {
  readonly reason: MoneyParseFailure;
  constructor(reason: MoneyParseFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

/// Integer part 1-12 digits with no leading zeros (or exactly "0"), then optionally a point and
/// one or two digits. Nothing else: no sign, whitespace, exponent, separators, hex or "Infinity".
const CANONICAL = /^(0|[1-9][0-9]{0,11})(?:\.([0-9]{1,2}))?$/;
const TOO_PRECISE = /^(0|[1-9][0-9]*)\.[0-9]{3,}$/;
const TOO_LARGE = /^[1-9][0-9]{12,}(?:\.[0-9]*)?$/;

/// Parses a positive amount of money from its canonical decimal string. Rejects - never rounds,
/// trims or coerces - anything else, including JSON numbers: by the time a JSON number reaches
/// the server it has already been through binary floating point.
export function parseAmountToPaise(input: unknown): Paise {
  if (typeof input !== 'string') {
    throw new MoneyParseError('type', 'Send the amount as a decimal string, for example "1250.50"');
  }
  if (TOO_PRECISE.test(input)) {
    throw new MoneyParseError('precision', 'Amounts can have at most two decimal places (paise)');
  }
  if (TOO_LARGE.test(input)) {
    throw new MoneyParseError('range', 'That amount is too large');
  }
  const match = CANONICAL.exec(input);
  if (!match) {
    throw new MoneyParseError('format', 'Enter an amount like 1250 or 1250.50');
  }
  const paise = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  if (paise <= 0n) throw new MoneyParseError('zero', 'Enter an amount greater than zero');
  if (paise > MAX_STORABLE_PAISE) throw new MoneyParseError('range', 'That amount is too large');
  return paise;
}

/// Paise -> "1234.50", the exact string written to a Decimal(14,2) column.
export function paiseToDecimalString(paise: Paise): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  return `${negative ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

/// A Decimal(14,2) value read from the database -> paise, exactly. Decimal.toFixed(2) is
/// arbitrary-precision decimal formatting, not floating point.
export function toPaise(value: Prisma.Decimal | string): Paise {
  const text = value instanceof Prisma.Decimal ? value.toFixed(2) : value;
  const match = /^(-)?([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(text);
  if (!match) throw new Error(`Not a two-decimal money value: ${text}`);
  const abs = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'));
  return match[1] ? -abs : abs;
}

/// For JSON display only. Exact for every value a money column can hold (|paise| < 2^53), which
/// covers every stored figure; aggregates beyond that are still returned, rounded by the double.
export function toRupees(paise: Paise): number {
  return Number(paise) / 100;
}

export function isStorable(paise: Paise): boolean {
  return paise >= -MAX_STORABLE_PAISE && paise <= MAX_STORABLE_PAISE;
}

/// Integer division rounding half away from zero - the rounding people expect for money.
export function divRoundHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('denominator must be positive');
  const quotient = numerator / denominator; // truncates toward zero
  const remainder = numerator % denominator;
  const absRemainder = remainder < 0n ? -remainder : remainder;
  if (2n * absRemainder >= denominator) return numerator < 0n ? quotient - 1n : quotient + 1n;
  return quotient;
}

export interface TxnLike {
  ownerId: string;
  type: string;
  amount: Prisma.Decimal | string;
  /// A reversal cancels the entry it names, so it counts with the opposite sign.
  reversalOfId?: string | null;
}

export interface PartnerRef {
  userId: string;
  name: string;
}

export interface PartnerTotals extends PartnerRef {
  received: Paise;
  expense: Paise;
  net: Paise;
  /// This partner's equal share of the profit minus what they are actually holding.
  /// Positive = money is coming TO them; negative = they must pay that much out.
  shareBalance: Paise;
}

export interface SettlementComputation {
  partners: PartnerTotals[];
  totalReceived: Paise;
  totalExpense: Paise;
  totalProfit: Paise;
  sharePerPartner: Paise;
  /// Who pays. Null when the session is already square (or there is only one partner).
  from: PartnerRef | null;
  to: PartnerRef | null;
  amount: Paise;
  /// 0 or 1. A difference of an odd number of paise cannot be halved; the one indivisible paise
  /// is what remains between the partners after the transfer. Reported, never hidden.
  roundingResidual: Paise;
}

const abs = (value: bigint): bigint => (value < 0n ? -value : value);

/// The whole financial model in one function.
///
/// Each partner's `net` is what they personally took in minus what they personally paid out -
/// how much of the partnership's money they are currently holding. The profit is the sum of the
/// nets, and every partner is entitled to an equal share of it, so:
///
///     shareBalance = (totalProfit / partnerCount) - net
///
/// A partner holding MORE than their share has a negative balance and pays the difference out.
///
/// For two partners the transfer reduces to |netA - netB| / 2, computed once so the two share
/// balances are exact mirrors (they always sum to zero). When |netA - netB| is odd the half-paise
/// is rounded away from zero and reported as `roundingResidual`.
export function computeSettlement(partners: PartnerRef[], transactions: TxnLike[]): SettlementComputation {
  const byPartner = new Map<string, { received: Paise; expense: Paise }>();
  for (const partner of partners) byPartner.set(partner.userId, { received: 0n, expense: 0n });

  for (const txn of transactions) {
    // An entry whose owner is no longer a member still counts toward the business totals -
    // dropping it would silently change the profit - so the bucket is created on demand.
    let bucket = byPartner.get(txn.ownerId);
    if (!bucket) {
      bucket = { received: 0n, expense: 0n };
      byPartner.set(txn.ownerId, bucket);
    }
    const signed = txn.reversalOfId ? -toPaise(txn.amount) : toPaise(txn.amount);
    if (txn.type === 'received') bucket.received += signed;
    else bucket.expense += signed;
  }

  const totals: PartnerTotals[] = partners.map((partner) => {
    const bucket = byPartner.get(partner.userId) ?? { received: 0n, expense: 0n };
    return {
      ...partner,
      received: bucket.received,
      expense: bucket.expense,
      net: bucket.received - bucket.expense,
      shareBalance: 0n,
    };
  });

  // Business totals include entries of owners who are no longer partners.
  let totalReceived = 0n;
  let totalExpense = 0n;
  for (const bucket of byPartner.values()) {
    totalReceived += bucket.received;
    totalExpense += bucket.expense;
  }
  const totalProfit = totalReceived - totalExpense;
  const count = BigInt(totals.length || 1);
  const sharePerPartner = divRoundHalfAwayFromZero(totalProfit, count);

  if (totals.length === 2) {
    const [a, b] = totals;
    const difference = a.net - b.net;
    const amount = divRoundHalfAwayFromZero(abs(difference), 2n);
    // The higher net is the partner holding more than their share, so they are the payer.
    const aPays = difference > 0n;
    a.shareBalance = aPays ? -amount : amount;
    b.shareBalance = -a.shareBalance;
    const payer = aPays ? a : b;
    const receiver = aPays ? b : a;

    return {
      partners: totals,
      totalReceived,
      totalExpense,
      totalProfit,
      sharePerPartner,
      from: amount === 0n ? null : { userId: payer.userId, name: payer.name },
      to: amount === 0n ? null : { userId: receiver.userId, name: receiver.name },
      amount,
      roundingResidual: abs(abs(difference) - 2n * amount),
    };
  }

  // One partner (waiting for the second), or a hypothetical larger group: balances still say
  // where each partner stands; a single pay-this-person instruction only exists for two.
  for (const partner of totals) partner.shareBalance = sharePerPartner - partner.net;
  return {
    partners: totals,
    totalReceived,
    totalExpense,
    totalProfit,
    sharePerPartner,
    from: null,
    to: null,
    amount: 0n,
    roundingResidual: 0n,
  };
}
