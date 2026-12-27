// A. Financial arithmetic, B. money parsing, S. property tests.
import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  computeSettlement,
  divRoundHalfAwayFromZero,
  MAX_STORABLE_PAISE,
  MoneyParseError,
  paiseToDecimalString,
  parseAmountToPaise,
  toPaise,
  toRupees,
  type TxnLike,
} from './money.js';

/// Deterministic PRNG so a failing property run can be reproduced from its seed.
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPaise(next: () => number, max: bigint): bigint {
  // Mix small, medium and near-maximum magnitudes.
  const bucket = next();
  const limit = bucket < 0.4 ? 100_00n : bucket < 0.8 ? 10_000_000_00n : max;
  return 1n + (BigInt(Math.floor(next() * 2 ** 52)) * 4096n + BigInt(Math.floor(next() * 4096))) % limit;
}

describe('B. money parsing', () => {
  // Expected paise as strings: the test runner cannot serialize BigInt table parameters.
  it.each([
    ['100', '10000'],
    ['100.5', '10050'],
    ['100.50', '10050'],
    ['0.01', '1'],
    ['0.1', '10'],
    ['1', '100'],
    ['999999999999.99', MAX_STORABLE_PAISE.toString()],
    ['999999999999', '99999999999900'],
  ])('parses %j to %s paise', (input, paise) => {
    expect(parseAmountToPaise(input)).toBe(BigInt(paise));
  });

  it.each([
    ['1.005', 'precision'],
    ['0.001', 'precision'],
    ['100.123', 'precision'],
    ['1e3', 'format'],
    ['1E3', 'format'],
    ['Infinity', 'format'],
    ['-Infinity', 'format'],
    ['NaN', 'format'],
    ['-100', 'format'],
    ['+100', 'format'],
    [' 100', 'format'],
    ['100 ', 'format'],
    ['100\n', 'format'],
    ['0x10', 'format'],
    ['1,000', 'format'],
    ['1_000', 'format'],
    ['', 'format'],
    ['.5', 'format'],
    ['100.', 'format'],
    ['0100', 'format'],
    ['00.50', 'format'],
    ['１２', 'format'],
    ['0', 'zero'],
    ['0.0', 'zero'],
    ['0.00', 'zero'],
    ['1000000000000', 'range'],
    ['9999999999999.99', 'range'],
  ])('rejects %j (%s)', (input, reason) => {
    try {
      parseAmountToPaise(input);
      expect.unreachable(`accepted ${JSON.stringify(input)}`);
    } catch (err) {
      expect(err).toBeInstanceOf(MoneyParseError);
      expect((err as MoneyParseError).reason).toBe(reason);
    }
  });

  it.each([[100], [1.005], [0.1], [true], [null], [undefined], [{}], [[]]])(
    'rejects the non-string %j - a JSON number has already been through floating point',
    (input) => {
      expect(() => parseAmountToPaise(input)).toThrow(MoneyParseError);
    },
  );

  it('rejects a BigInt too', () => {
    expect(() => parseAmountToPaise(10n)).toThrow(MoneyParseError);
  });

  it('round-trips every formatted value exactly (property, 5,000 samples)', () => {
    const next = rng(1234);
    for (let i = 0; i < 5000; i++) {
      const paise = randomPaise(next, MAX_STORABLE_PAISE);
      const text = paiseToDecimalString(paise);
      expect(text).toMatch(/^(0|[1-9][0-9]*)\.[0-9]{2}$/);
      expect(parseAmountToPaise(text)).toBe(paise);
      expect(toPaise(new Prisma.Decimal(text))).toBe(paise);
    }
  });

  it('reads Decimal values exactly, including the largest a column holds and negatives', () => {
    expect(toPaise(new Prisma.Decimal('999999999999.99'))).toBe(MAX_STORABLE_PAISE);
    expect(toPaise('-12.30')).toBe(-1230n);
    expect(toPaise('0.07')).toBe(7n);
    expect(paiseToDecimalString(-1230n)).toBe('-12.30');
    // A value a float would get wrong: 0.07 * 100 is 7.000000000000001.
    expect(toRupees(7n)).toBe(0.07);
  });
});

describe('A. arithmetic', () => {
  it('rounds half away from zero in integer division', () => {
    expect(divRoundHalfAwayFromZero(5n, 2n)).toBe(3n);
    expect(divRoundHalfAwayFromZero(-5n, 2n)).toBe(-3n);
    expect(divRoundHalfAwayFromZero(4n, 2n)).toBe(2n);
    expect(divRoundHalfAwayFromZero(7n, 3n)).toBe(2n);
    expect(divRoundHalfAwayFromZero(-7n, 3n)).toBe(-2n);
    expect(divRoundHalfAwayFromZero(0n, 2n)).toBe(0n);
  });

  it('reproduces the reference settlement exactly', () => {
    const partners = [
      { userId: 'a', name: 'Sahadev Pol' },
      { userId: 'b', name: 'Pandurang Patil' },
    ];
    const rows: TxnLike[] = [
      { ownerId: 'a', type: 'received', amount: '100000.00' },
      { ownerId: 'a', type: 'received', amount: '10000.00' },
      { ownerId: 'a', type: 'expense', amount: '2000.00' },
      { ownerId: 'b', type: 'expense', amount: '50.00' },
    ];
    const c = computeSettlement(partners, rows);
    expect(c.totalReceived).toBe(11_000_000n);
    expect(c.totalExpense).toBe(205_000n);
    expect(c.totalProfit).toBe(10_795_000n);
    expect(c.sharePerPartner).toBe(5_397_500n);
    expect(c.partners[0].shareBalance).toBe(-5_402_500n);
    expect(c.partners[1].shareBalance).toBe(5_402_500n);
    expect(c.from?.userId).toBe('a');
    expect(c.amount).toBe(5_402_500n);
    expect(c.roundingResidual).toBe(0n);
  });

  it('is exact where floating point is not: a thousand 0.10 entries total exactly 100.00', () => {
    const rows: TxnLike[] = Array.from({ length: 1000 }, () => ({ ownerId: 'a', type: 'received', amount: '0.10' }));
    let float = 0;
    for (let i = 0; i < 1000; i++) float += 0.1;
    expect(float).not.toBe(100);
    expect(computeSettlement([{ userId: 'a', name: 'A' }], rows).totalReceived).toBe(10_000n);
  });

  it('stays exact beyond 2^53 paise, where JS numbers would lose precision', () => {
    const rows: TxnLike[] = Array.from({ length: 200 }, () => ({ ownerId: 'a', type: 'received', amount: '999999999999.99' }));
    const total = computeSettlement([{ userId: 'a', name: 'A' }], rows).totalReceived;
    expect(total).toBe(MAX_STORABLE_PAISE * 200n);
    expect(total > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it('reports the single indivisible paise of an odd difference instead of hiding it', () => {
    const c = computeSettlement(
      [{ userId: 'a', name: 'A' }, { userId: 'b', name: 'B' }],
      [{ ownerId: 'a', type: 'received', amount: '0.01' }],
    );
    expect(c.amount).toBe(1n);
    expect(c.roundingResidual).toBe(1n);
  });

  it('counts a reversal negatively, so reversing an entry cancels it', () => {
    const partners = [{ userId: 'a', name: 'A' }, { userId: 'b', name: 'B' }];
    const c = computeSettlement(partners, [
      { ownerId: 'a', type: 'received', amount: '500.00' },
      { ownerId: 'a', type: 'received', amount: '500.00', reversalOfId: 'x' },
    ]);
    expect(c.totalReceived).toBe(0n);
    expect(c.amount).toBe(0n);
    expect(c.from).toBeNull();
  });
});

describe('S. settlement invariants (property, 2,000 random ledgers)', () => {
  it('holds every invariant for any valid two-partner ledger', () => {
    const next = rng(20260914);
    const partners = [{ userId: 'a', name: 'A' }, { userId: 'b', name: 'B' }];

    for (let run = 0; run < 2000; run++) {
      const count = Math.floor(next() * 40);
      const rows: TxnLike[] = [];
      for (let i = 0; i < count; i++) {
        const row: TxnLike = {
          ownerId: next() < 0.5 ? 'a' : 'b',
          type: next() < 0.5 ? 'received' : 'expense',
          amount: paiseToDecimalString(randomPaise(next, 10_000_000_00n)),
        };
        rows.push(row);
        if (next() < 0.1) rows.push({ ...row, reversalOfId: `r${i}` });
      }

      const c = computeSettlement(partners, rows);
      const [pa, pb] = c.partners;

      // Share balances are exact mirrors.
      expect(pa.shareBalance + pb.shareBalance).toBe(0n);
      // Totals are the partners' sums.
      expect(pa.received + pb.received).toBe(c.totalReceived);
      expect(pa.expense + pb.expense).toBe(c.totalExpense);
      expect(c.totalProfit).toBe(c.totalReceived - c.totalExpense);

      // After the transfer the partners hold equal shares, up to the one reported paise.
      const payerIsA = c.from?.userId === 'a';
      const after = c.from
        ? { a: pa.net + (payerIsA ? -c.amount : c.amount), b: pb.net + (payerIsA ? c.amount : -c.amount) }
        : { a: pa.net, b: pb.net };
      const remaining = after.a - after.b;
      expect(remaining < 0n ? -remaining : remaining).toBe(c.roundingResidual);
      expect(c.roundingResidual === 0n || c.roundingResidual === 1n).toBe(true);

      // Order of entries is irrelevant.
      const shuffled = [...rows].sort(() => next() - 0.5);
      expect(computeSettlement(partners, shuffled).amount).toBe(c.amount);

      // Reversing every original entry returns the ledger to zero.
      const reversedAll = [
        ...rows,
        ...rows.map((r) => ({ ...r, reversalOfId: r.reversalOfId ? null : 'rev' })),
      ];
      const zero = computeSettlement(partners, reversedAll);
      expect(zero.totalReceived).toBe(0n);
      expect(zero.totalExpense).toBe(0n);
      expect(zero.amount).toBe(0n);
    }
  });
});
