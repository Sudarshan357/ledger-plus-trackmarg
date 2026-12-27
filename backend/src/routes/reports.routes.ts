import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import { CHART_CATEGORY_ORDER } from '../services/categories.js';
import { computeSettlement, toPaise, toRupees } from '../services/money.js';
import { serializePartnerTotals } from '../services/serializers.js';
import { loadPartners } from '../services/ledgerQueries.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';

export const reportsRouter = Router();

// Reports are CALENDAR-scoped, not session-scoped: "August 2026" means everything dated in August
// 2026, whichever session it fell in. A reversal carries its original's date, so a corrected
// month reports the corrected figures.
//
// Aggregated in SQL: the database returns one row per (owner, type, category) for the period, so
// a report costs the same however many years of entries the partnership has.

const MIN_YEAR = 1900;
const MAX_YEAR = 2999;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function monthRange(period: string): { start: string; end: string; label: string } {
  const match = /^([0-9]{4})-([0-9]{2})$/.exec(period);
  const year = match ? Number(match[1]) : NaN;
  const month = match ? Number(match[2]) : NaN;
  if (!match || month < 1 || month > 12 || year < MIN_YEAR || year > MAX_YEAR) {
    throw new HttpError(400, 'Expected a period of the form YYYY-MM', 'INVALID_PERIOD');
  }
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    start: `${year}-${pad(month)}-01`,
    end: `${nextYear}-${pad(nextMonth)}-01`,
    label: new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-IN', {
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    }),
  };
}

function yearRange(period: string): { start: string; end: string; label: string } {
  const match = /^([0-9]{4})$/.exec(period);
  const year = match ? Number(match[1]) : NaN;
  if (!match || year < MIN_YEAR || year > MAX_YEAR) {
    throw new HttpError(400, 'Expected a period of the form YYYY', 'INVALID_PERIOD');
  }
  return { start: `${year}-01-01`, end: `${year + 1}-01-01`, label: String(year) };
}

reportsRouter.get('/', async (req, res, next) => {
  try {
    const { groupId } = auth(req);
    const mode = req.query.mode === 'yearly' ? 'yearly' : 'monthly';
    const period = String(req.query.period || '');
    const { start, end, label } = mode === 'yearly' ? yearRange(period) : monthRange(period);

    const [{ partners }, groups] = await Promise.all([
      loadPartners(groupId),
      prisma.$queryRaw<Array<{ ownerId: string; type: string; category: string; total: string; count: bigint }>>`
        SELECT "ownerId", "type", "category",
               SUM(CASE WHEN "reversalOfId" IS NULL THEN "amount" ELSE -"amount" END)::text AS "total",
               COUNT(*) AS "count"
        FROM "ledger"."LedgerTransaction"
        WHERE "groupId" = ${groupId}
          AND "deletedAt" IS NULL
          AND "date" >= ${start}::date
          AND "date" < ${end}::date
        GROUP BY "ownerId", "type", "category"
      `,
    ]);

    // Each group row is already signed and summed exactly by the database; feeding them through
    // the same computation keeps reports and settlements on one definition of the maths.
    const computation = computeSettlement(
      partners,
      groups.map((g) => ({ ownerId: g.ownerId, type: g.type, amount: g.total })),
    );

    const byCategoryPaise = new Map<string, bigint>(CHART_CATEGORY_ORDER.map((c) => [c, 0n]));
    let transactionCount = 0;
    for (const g of groups) {
      transactionCount += Number(g.count);
      if (g.type !== 'expense') continue;
      byCategoryPaise.set(g.category, (byCategoryPaise.get(g.category) ?? 0n) + toPaise(g.total));
    }

    res.json({
      mode,
      period,
      label,
      received: toRupees(computation.totalReceived),
      expense: toRupees(computation.totalExpense),
      profit: toRupees(computation.totalProfit),
      transactionCount,
      byCategory: [...byCategoryPaise.entries()].map(([category, paise]) => ({ category, amount: toRupees(paise) })),
      perPartner: computation.partners.map(serializePartnerTotals),
    });
  } catch (err) {
    next(err);
  }
});
