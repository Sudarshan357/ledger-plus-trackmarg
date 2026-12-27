// Financial model for individual records (35-42) and the phrasing of every verdict.
import { describe, expect, it } from 'vitest';
import {
  decimalToPaise,
  describeIndividualVerdict,
  describePartnershipVerdict,
  emptyTotals,
  ENTRY_EFFECT,
  entryLabel,
  formatRupeesExact,
  individualVerdict,
  INDIVIDUAL_ENTRY_KINDS,
  MAX_ENTRY_PAISE,
  outstandingFromTotals,
  outstandingOf,
  paiseToDecimal,
  type IndividualEntryKind,
} from './ledgerDomain.js';
import { computeSettlement } from '../services/money.js';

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

describe('individual-record semantics table', () => {
  // The table from the design, turned directly into assertions.
  it.each([
    ['expense', 1],
    ['payment_made', 1],
    ['incoming', -1],
    ['payment_received', -1],
  ] as const)('%s has effect %i', (kind, effect) => {
    expect(ENTRY_EFFECT[kind]).toBe(effect);
    expect(outstandingOf([{ kind, amount: '500.00' }])).toBe(BigInt(effect) * 50_000n);
  });

  it('names every kind in plain language', () => {
    expect(entryLabel('expense', 'Rahul')).toBe('You paid for Rahul');
    expect(entryLabel('payment_made', 'Rahul')).toBe('You paid Rahul');
    expect(entryLabel('incoming', 'Rahul')).toBe('You received from Rahul');
    expect(entryLabel('payment_received', 'Rahul')).toBe('Rahul paid you');
  });
});

describe('individual balance and verdict', () => {
  it('35-37: expense, incoming and payments combine to one outstanding figure', () => {
    // The prompt's example: expense 800, incoming 300, payment 500 -> 0.
    expect(outstandingOf([
      { kind: 'expense', amount: '800' },
      { kind: 'incoming', amount: '300' },
      { kind: 'payment_received', amount: '500' },
    ])).toBe(0n);
  });

  it('38: zero balance is settled', () => {
    const v = individualVerdict(0n);
    expect(v).toEqual({ status: 'settled', payer: null, payee: null, amountPaise: 0n });
    expect(describeIndividualVerdict(v, 'Rahul')).toBe('Settled — no outstanding amount');
  });

  it('39: positive outstanding means the person pays you', () => {
    const v = individualVerdict(outstandingOf([{ kind: 'expense', amount: '3000' }, { kind: 'payment_received', amount: '500' }]));
    expect(v).toMatchObject({ status: 'person_owes_you', payer: 'person', payee: 'you', amountPaise: 250_000n });
    expect(describeIndividualVerdict(v, 'Rahul')).toBe('Rahul owes you ₹2,500');
  });

  it('40: negative outstanding means you pay the person', () => {
    const v = individualVerdict(outstandingOf([{ kind: 'incoming', amount: '800' }]));
    expect(v).toMatchObject({ status: 'you_owe_person', payer: 'you', payee: 'person', amountPaise: 80_000n });
    expect(describeIndividualVerdict(v, 'Sarthak')).toBe('You owe Sarthak ₹800');
  });

  it('41: odd paise are exact, never rounded', () => {
    const v = individualVerdict(outstandingOf([{ kind: 'expense', amount: '0.01' }, { kind: 'expense', amount: '0.02' }]));
    expect(v.amountPaise).toBe(3n);
    expect(describeIndividualVerdict(v, 'A')).toBe('A owes you ₹0.03');
  });

  it('42: large totals stay exact beyond 2^53 paise', () => {
    const entries = Array.from({ length: 300 }, () => ({ kind: 'expense' as const, amount: paiseToDecimal(MAX_ENTRY_PAISE) }));
    const outstanding = outstandingOf(entries);
    expect(outstanding).toBe(MAX_ENTRY_PAISE * 300n);
    expect(outstanding > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it('refuses amounts that are not exact decimal strings', () => {
    for (const bad of ['1e3', '1.005', '', ' 1', '0x10', 'NaN']) {
      expect(decimalToPaise(bad), bad).toBeNull();
    }
    expect(() => outstandingOf([{ kind: 'expense', amount: '1.005' }])).toThrow();
  });

  it('formats Indian grouping exactly', () => {
    expect(formatRupeesExact(10_795_000n)).toBe('₹1,07,950');
    expect(formatRupeesExact(12_345_678_901n)).toBe('₹12,34,56,789.01');
    expect(formatRupeesExact(-50n)).toBe('₹0.50');
    expect(formatRupeesExact(0n)).toBe('₹0');
  });
});

describe('property: outstanding is the deterministic aggregation of entries (3,000 ledgers)', () => {
  it('matches a per-entry signed sum, is order independent, and the verdict mirrors its sign', () => {
    const next = rng(8080);
    for (let run = 0; run < 3000; run++) {
      const count = Math.floor(next() * 30);
      const entries: Array<{ kind: IndividualEntryKind; amount: string }> = [];
      let expected = 0n;
      const totals = emptyTotals();
      for (let i = 0; i < count; i++) {
        const kind = INDIVIDUAL_ENTRY_KINDS[Math.floor(next() * 4)];
        const paise = 1n + BigInt(Math.floor(next() * 1e9));
        entries.push({ kind, amount: paiseToDecimal(paise) });
        expected += kind === 'expense' || kind === 'payment_made' ? paise : -paise;
        totals[kind] += paise;
      }
      const outstanding = outstandingOf(entries);
      expect(outstanding).toBe(expected);
      expect(outstandingFromTotals(totals)).toBe(expected);
      expect(outstandingOf([...entries].reverse())).toBe(expected);

      const v = individualVerdict(outstanding);
      expect(v.amountPaise >= 0n).toBe(true);
      if (outstanding > 0n) expect(v.payer).toBe('person');
      if (outstanding < 0n) expect(v.payer).toBe('you');
      if (outstanding === 0n) expect(v.status).toBe('settled');

      // A payment of exactly the verdict amount settles it.
      const settle = v.status === 'person_owes_you' ? 'payment_received' : 'payment_made';
      if (v.status !== 'settled') {
        expect(outstandingOf([...entries, { kind: settle, amount: paiseToDecimal(v.amountPaise) }])).toBe(0n);
      }
    }
  });
});

describe('partnership verdict phrasing (engine unchanged)', () => {
  const a = { userId: 'a', name: 'Asha' };
  const b = { userId: 'b', name: 'Rahul' };

  it('phrases the server settlement for each reader', () => {
    const c = computeSettlement([a, b], [{ ownerId: 'a', type: 'received', amount: '2500.00' }]);
    const settlement = { payer: c.from, payee: c.to, amountPaise: c.amount };
    expect(describePartnershipVerdict(settlement, 'a')).toBe('You pay Rahul ₹1,250');
    expect(describePartnershipVerdict(settlement, 'b')).toBe('Asha pays you ₹1,250');
    expect(describePartnershipVerdict(settlement, 'support')).toBe('Asha pays Rahul ₹1,250');
  });

  it('says settled when nothing is due', () => {
    const c = computeSettlement([a, b], []);
    expect(describePartnershipVerdict({ payer: c.from, payee: c.to, amountPaise: c.amount }, 'a')).toBe('Settled — no payment required');
  });
});
