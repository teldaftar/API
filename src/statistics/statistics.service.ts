import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  enumerateLocalDates,
  firstDayOfCurrentMonth,
  localDateEndExclusiveUtc,
  localDateStartUtc,
  todayLocalDateString,
} from '../common';
import { QueryStatisticsDto } from './dto/query-statistics.dto';
import {
  AccessoryStatsDto,
  DailyStatRowDto,
  StatisticsSummaryDto,
  TopPhoneRowDto,
  TopPhonesDto,
} from './dto/statistics.dto';
import { normalizePhoneModel } from './phone-model.util';

/** Coerce a pg numeric/bigint (returned as string) to number. */
function num(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(n) ? n : 0;
}

interface ResolvedRange {
  from: string;
  to: string;
  fromUtc: Date;
  toExclusiveUtc: Date;
}

@Injectable()
export class StatisticsService {
  constructor(private readonly dataSource: DataSource) {}

  private resolveRange(query: QueryStatisticsDto): ResolvedRange {
    const from = query.from ?? firstDayOfCurrentMonth();
    const to = query.to ?? todayLocalDateString();
    return {
      from,
      to,
      fromUtc: localDateStartUtc(from),
      toExclusiveUtc: localDateEndExclusiveUtc(to),
    };
  }

  async summary(
    shopId: string,
    query: QueryStatisticsDto,
  ): Promise<StatisticsSummaryDto> {
    const range = this.resolveRange(query);

    const [phones] = await this.dataSource.query(
      `
      SELECT
        COALESCE(SUM(unit_price * net), 0)      AS sold_amount,
        COALESCE(SUM(cost_price * net), 0)      AS sold_cost_amount,
        COALESCE(SUM(net), 0)                   AS sold_count
      FROM (
        SELECT si.unit_price, si.cost_price,
               (si.quantity - si.returned_quantity) AS net
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        WHERE si.shop_id = $1
          AND si.item_type = 'PHONE'
          AND s.sold_at >= $2 AND s.sold_at < $3
      ) t
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const [phonesIntake] = await this.dataSource.query(
      `
      SELECT COUNT(*) AS purchased_count,
             COALESCE(SUM(purchase_price), 0) AS purchased_amount
      FROM phones
      WHERE shop_id = $1 AND deleted_at IS NULL
        AND created_at >= $2 AND created_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const [phonesReturns] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(sr.quantity), 0) AS returned_count,
             COALESCE(SUM(sr.amount), 0)   AS returned_amount
      FROM sale_returns sr
      JOIN sale_items si ON si.id = sr.sale_item_id
      WHERE sr.shop_id = $1 AND si.item_type = 'PHONE'
        AND sr.created_at >= $2 AND sr.created_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const [phonesDebt] = await this.dataSource.query(
      `
      SELECT COUNT(*) AS cnt, COALESCE(SUM(s.debt_amount), 0) AS amount
      FROM debts d
      JOIN sales s ON s.id = d.sale_id
      WHERE d.shop_id = $1 AND s.type = 'PHONE'
        AND s.sold_at >= $2 AND s.sold_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const [phonesStock] = await this.dataSource.query(
      `
      SELECT COUNT(*) AS in_stock_count,
             COALESCE(SUM(purchase_price), 0) AS in_stock_cost_amount
      FROM phones
      WHERE shop_id = $1 AND deleted_at IS NULL AND status = 'IN_STOCK'
      `,
      [shopId],
    );

    // Accessories and keypad phones share the batch engine but report
    // separately — split by sale-line item_type and accessory kind.
    const accessoryStats = await this.accessoryKindStats(
      shopId,
      range,
      'ACCESSORY',
    );
    const keypadStats = await this.accessoryKindStats(
      shopId,
      range,
      'KEYPAD_PHONE',
    );

    const [expenses] = await this.dataSource.query(
      `
      SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
      FROM expenses
      WHERE shop_id = $1 AND deleted_at IS NULL
        AND spent_at >= $2 AND spent_at <= $3
      `,
      [shopId, range.from, range.to],
    );

    const [debtsOpen] = await this.dataSource.query(
      `
      SELECT
        COUNT(*) FILTER (WHERE status = 'OPEN') AS open_count,
        COALESCE(SUM(amount) FILTER (WHERE status = 'OPEN'), 0) AS open_amount,
        COUNT(*) FILTER (WHERE status = 'OPEN' AND due_date < $2::date) AS overdue_count,
        COALESCE(SUM(amount) FILTER (WHERE status = 'OPEN' AND due_date < $2::date), 0) AS overdue_amount
      FROM debts
      WHERE shop_id = $1
      `,
      [shopId, todayLocalDateString()],
    );

    const [debtsCreated] = await this.dataSource.query(
      `
      SELECT COUNT(*) AS cnt, COALESCE(SUM(s.debt_amount), 0) AS amount
      FROM debts d
      JOIN sales s ON s.id = d.sale_id
      WHERE d.shop_id = $1 AND d.created_at >= $2 AND d.created_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const [debtsCollected] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(amount), 0) AS collected
      FROM debt_payments
      WHERE shop_id = $1 AND paid_at >= $2 AND paid_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const [salesPaid] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(paid_amount), 0) AS paid
      FROM sales
      WHERE shop_id = $1 AND sold_at >= $2 AND sold_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    // Cash refunded to customers on returns (by return date) — a cash outflow.
    const [refundsPaid] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(amount), 0) AS refunded
      FROM sale_returns
      WHERE shop_id = $1 AND created_at >= $2 AND created_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    // Amount retained on returned units (customer paid unit_price, was refunded
    // less) is real profit — the goods came back to stock. Attributed to the
    // sale period, consistent with the per-sale profit in the sales history.
    const [phonesRetained] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(si.unit_price * si.returned_quantity), 0)
             - COALESCE(SUM(rr.refunded), 0) AS retained
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      LEFT JOIN (
        SELECT sale_item_id, SUM(amount) AS refunded
        FROM sale_returns WHERE shop_id = $1 GROUP BY sale_item_id
      ) rr ON rr.sale_item_id = si.id
      WHERE si.shop_id = $1 AND si.item_type = 'PHONE'
        AND s.sold_at >= $2 AND s.sold_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const phoneProfit =
      num(phones.sold_amount) -
      num(phones.sold_cost_amount) +
      num(phonesRetained.retained);
    const grossProfit =
      phoneProfit + accessoryStats.profit + keypadStats.profit;
    const expensesTotal = num(expenses.total);
    const purchasesTotal =
      num(phonesIntake.purchased_amount) +
      accessoryStats.purchasedAmount +
      keypadStats.purchasedAmount;

    return {
      range: { from: range.from, to: range.to },
      phones: {
        purchasedCount: num(phonesIntake.purchased_count),
        purchasedAmount: num(phonesIntake.purchased_amount),
        soldCount: num(phones.sold_count),
        soldAmount: num(phones.sold_amount),
        soldCostAmount: num(phones.sold_cost_amount),
        profit: this.round2(phoneProfit),
        returnedCount: num(phonesReturns.returned_count),
        returnedAmount: num(phonesReturns.returned_amount),
        soldOnDebtCount: num(phonesDebt.cnt),
        soldOnDebtAmount: num(phonesDebt.amount),
        inStockCount: num(phonesStock.in_stock_count),
        inStockCostAmount: num(phonesStock.in_stock_cost_amount),
      },
      accessories: accessoryStats.stats,
      keypadPhones: keypadStats.stats,
      expenses: {
        count: num(expenses.cnt),
        total: expensesTotal,
      },
      debts: {
        openCount: num(debtsOpen.open_count),
        openAmount: num(debtsOpen.open_amount),
        overdueCount: num(debtsOpen.overdue_count),
        overdueAmount: num(debtsOpen.overdue_amount),
        createdInRangeCount: num(debtsCreated.cnt),
        createdInRangeAmount: num(debtsCreated.amount),
        collectedInRange: num(debtsCollected.collected),
      },
      totals: {
        grossProfit: this.round2(grossProfit),
        netProfit: this.round2(grossProfit - expensesTotal),
        cashIn: this.round2(
          num(salesPaid.paid) + num(debtsCollected.collected),
        ),
        cashOut: this.round2(
          expensesTotal + purchasesTotal + num(refundsPaid.refunded),
        ),
      },
    };
  }

  /**
   * Accessory-shaped stats (purchased / sold / returned / remaining + profit)
   * for one accessory kind. `kind` is used both as the accessory discriminator
   * (for intake/remaining, via a join to accessories) and as the sale-line
   * item_type (for sold/returned/retained) — the two line up 1:1. Shared by the
   * accessories and keypad-phones sections of the summary.
   */
  private async accessoryKindStats(
    shopId: string,
    range: ResolvedRange,
    kind: 'ACCESSORY' | 'KEYPAD_PHONE',
  ): Promise<{
    stats: AccessoryStatsDto;
    profit: number;
    purchasedAmount: number;
  }> {
    const [sold] = await this.dataSource.query(
      `
      SELECT
        COALESCE(SUM(unit_price * net), 0) AS sold_amount,
        COALESCE(SUM(cost_price * net), 0) AS sold_cost_amount,
        COALESCE(SUM(net), 0)              AS sold_qty
      FROM (
        SELECT si.unit_price, si.cost_price,
               (si.quantity - si.returned_quantity) AS net
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        WHERE si.shop_id = $1
          AND si.item_type = $4
          AND s.sold_at >= $2 AND s.sold_at < $3
      ) t
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc, kind],
    );

    // Intake layers for this kind (excludes returned-goods layers).
    const [intake] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(ase.quantity), 0) AS purchased_qty,
             COALESCE(SUM(ase.quantity * ase.purchase_price), 0) AS purchased_amount
      FROM accessory_stock_entries ase
      JOIN accessories a ON a.id = ase.accessory_id
      WHERE ase.shop_id = $1 AND ase.created_at >= $2 AND ase.created_at < $3
        AND ase.sale_return_id IS NULL AND a.kind = $4
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc, kind],
    );

    const [returns] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(sr.quantity), 0) AS returned_qty,
             COALESCE(SUM(sr.amount), 0)   AS returned_amount
      FROM sale_returns sr
      JOIN sale_items si ON si.id = sr.sale_item_id
      WHERE sr.shop_id = $1 AND si.item_type = $4
        AND sr.created_at >= $2 AND sr.created_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc, kind],
    );

    // Remaining stock valued FIFO — sum each layer's on-hand units at its cost.
    const [stock] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(ase.remaining_quantity), 0) AS remaining_qty,
             COALESCE(SUM(ase.remaining_quantity * ase.purchase_price), 0) AS remaining_cost_amount
      FROM accessory_stock_entries ase
      JOIN accessories a ON a.id = ase.accessory_id
      WHERE ase.shop_id = $1 AND a.kind = $2
      `,
      [shopId, kind],
    );

    const [retained] = await this.dataSource.query(
      `
      SELECT COALESCE(SUM(si.unit_price * si.returned_quantity), 0)
             - COALESCE(SUM(rr.refunded), 0) AS retained
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      LEFT JOIN (
        SELECT sale_item_id, SUM(amount) AS refunded
        FROM sale_returns WHERE shop_id = $1 GROUP BY sale_item_id
      ) rr ON rr.sale_item_id = si.id
      WHERE si.shop_id = $1 AND si.item_type = $4
        AND s.sold_at >= $2 AND s.sold_at < $3
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc, kind],
    );

    const profit =
      num(sold.sold_amount) -
      num(sold.sold_cost_amount) +
      num(retained.retained);

    return {
      profit,
      purchasedAmount: num(intake.purchased_amount),
      stats: {
        purchasedQty: num(intake.purchased_qty),
        purchasedAmount: num(intake.purchased_amount),
        soldQty: num(sold.sold_qty),
        soldAmount: num(sold.sold_amount),
        soldCostAmount: num(sold.sold_cost_amount),
        profit: this.round2(profit),
        returnedQty: num(returns.returned_qty),
        returnedAmount: num(returns.returned_amount),
        remainingQty: num(stock.remaining_qty),
        remainingCostAmount: num(stock.remaining_cost_amount),
      },
    };
  }

  /**
   * Best-selling phone models in the range. Phone names are free text, so lines
   * are grouped in JS by {@link normalizePhoneModel} ("Iphone11 128" and
   * "iPhone 11 64gb" both count as "iPhone 11"). Units fully returned don't count.
   */
  async topPhones(
    shopId: string,
    query: QueryStatisticsDto,
  ): Promise<TopPhonesDto> {
    const range = this.resolveRange(query);
    const rows: {
      name: string;
      unit_price: string;
      cost_price: string;
      net: string;
    }[] = await this.dataSource.query(
      `
      SELECT p.name, si.unit_price, si.cost_price,
             (si.quantity - si.returned_quantity) AS net
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      JOIN phones p ON p.id = si.phone_id
      WHERE si.shop_id = $1
        AND si.item_type = 'PHONE'
        AND s.sold_at >= $2 AND s.sold_at < $3
        AND si.quantity - si.returned_quantity > 0
      `,
      [shopId, range.fromUtc, range.toExclusiveUtc],
    );

    const groups = new Map<
      string,
      TopPhoneRowDto & { labels: Map<string, number> }
    >();
    for (const row of rows) {
      const net = num(row.net);
      const price = num(row.unit_price);
      const cost = num(row.cost_price);
      const { key, label } = normalizePhoneModel(row.name);
      let g = groups.get(key);
      if (!g) {
        g = {
          key,
          name: label,
          soldCount: 0,
          totalAmount: 0,
          avgPrice: 0,
          minPrice: price,
          maxPrice: price,
          profit: 0,
          variants: [],
          labels: new Map(),
        };
        groups.set(key, g);
      }
      g.soldCount += net;
      g.totalAmount += price * net;
      g.profit += (price - cost) * net;
      g.minPrice = Math.min(g.minPrice, price);
      g.maxPrice = Math.max(g.maxPrice, price);
      g.labels.set(label, (g.labels.get(label) ?? 0) + net);
      const typed = row.name.trim().replace(/\s+/g, ' ');
      if (!g.variants.includes(typed)) g.variants.push(typed);
    }

    const items = [...groups.values()]
      .map(({ labels, ...g }) => ({
        ...g,
        // Spellings in one group differ only by brand words ("A54" vs
        // "Samsung A54"), so the longest label is the most complete one.
        name: [...labels.keys()].sort((a, b) => b.length - a.length)[0],
        totalAmount: this.round2(g.totalAmount),
        profit: this.round2(g.profit),
        avgPrice: this.round2(g.totalAmount / g.soldCount),
        variants: g.variants.slice(0, 10),
      }))
      .sort(
        (a, b) =>
          b.soldCount - a.soldCount ||
          b.totalAmount - a.totalAmount ||
          a.name.localeCompare(b.name),
      );

    return { range: { from: range.from, to: range.to }, items };
  }

  async daily(
    shopId: string,
    query: QueryStatisticsDto,
  ): Promise<DailyStatRowDto[]> {
    const range = this.resolveRange(query);
    const offset = `${5} hours`; // Asia/Tashkent = UTC+5, fixed

    // Sales amount + profit per shop-local day (net of returns).
    const salesRows: Array<{ d: string; amount: string; profit: string }> =
      await this.dataSource.query(
        `
        SELECT to_char((s.sold_at + interval '${offset}')::date, 'YYYY-MM-DD') AS d,
               COALESCE(SUM(si.unit_price * (si.quantity - si.returned_quantity)), 0) AS amount,
               COALESCE(SUM(
                 (si.unit_price - si.cost_price) * (si.quantity - si.returned_quantity)
                 + (si.unit_price * si.returned_quantity - COALESCE(rr.refunded, 0))
               ), 0) AS profit
        FROM sales s
        JOIN sale_items si ON si.sale_id = s.id
        LEFT JOIN (
          SELECT sale_item_id, SUM(amount) AS refunded
          FROM sale_returns WHERE shop_id = $1 GROUP BY sale_item_id
        ) rr ON rr.sale_item_id = si.id
        WHERE s.shop_id = $1 AND s.sold_at >= $2 AND s.sold_at < $3
        GROUP BY d
        `,
        [shopId, range.fromUtc, range.toExclusiveUtc],
      );

    const expenseRows: Array<{ d: string; total: string }> =
      await this.dataSource.query(
        `
        SELECT to_char(spent_at, 'YYYY-MM-DD') AS d,
               COALESCE(SUM(amount), 0) AS total
        FROM expenses
        WHERE shop_id = $1 AND deleted_at IS NULL
          AND spent_at >= $2 AND spent_at <= $3
        GROUP BY d
        `,
        [shopId, range.from, range.to],
      );

    const debtRows: Array<{ d: string; collected: string }> =
      await this.dataSource.query(
        `
        SELECT to_char((paid_at + interval '${offset}')::date, 'YYYY-MM-DD') AS d,
               COALESCE(SUM(amount), 0) AS collected
        FROM debt_payments
        WHERE shop_id = $1 AND paid_at >= $2 AND paid_at < $3
        GROUP BY d
        `,
        [shopId, range.fromUtc, range.toExclusiveUtc],
      );

    const salesMap = new Map(salesRows.map((r) => [r.d, r]));
    const expenseMap = new Map(expenseRows.map((r) => [r.d, r]));
    const debtMap = new Map(debtRows.map((r) => [r.d, r]));

    // Gap-fill every day in the range with zeros.
    return enumerateLocalDates(range.from, range.to).map((date) => ({
      date,
      salesAmount: this.round2(num(salesMap.get(date)?.amount)),
      profit: this.round2(num(salesMap.get(date)?.profit)),
      expenses: this.round2(num(expenseMap.get(date)?.total)),
      debtCollected: this.round2(num(debtMap.get(date)?.collected)),
    }));
  }

  private round2(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }
}
