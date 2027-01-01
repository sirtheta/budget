import { randomUUID } from "crypto";
import { holdingEntryStatement } from "@/lib/btc-history";
import {
  Prisma,
  type ImportRule,
  type PrismaClient,
  type Transaction,
  type TransactionSource,
} from "@prisma/client";
import { addDays, daysBetween } from "@/lib/date";
import { matchRule } from "@/lib/import/rules";

/**
 * Accepted by the transfer-leg helpers below so they can run either
 * standalone (the top-level `PrismaClient`) or nested inside a caller's own
 * interactive transaction (a `Prisma.TransactionClient`) — see `atomic()`.
 */
export type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Runs `fn` atomically. When `db` is the top-level client, wraps it in its
 * own transaction; when `db` is already an interactive transaction, just
 * runs `fn` directly against it — SQLite has no nested transactions, and the
 * outer transaction already covers atomicity in that case.
 */
function atomic<T>(db: Db, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return "$transaction" in db ? db.$transaction(fn) : fn(db);
}

/**
 * Transfers between the household's own accounts.
 *
 * A transfer is stored as two rows sharing a `transferGroupId`: a negative one
 * on the source account and a positive one on the target. Both carry no
 * category, which is what keeps them out of every income/expense evaluation
 * (see lib/budget.ts and lib/analytics.ts) while each account's balance stays
 * a plain sum of its own rows.
 *
 * The alternative — one row with a counter-account column — would make every
 * balance query a two-sided special case. This shape keeps the common path
 * simple at the cost of one extra row.
 */

/**
 * How many days apart the two legs of an auto-detected transfer (see
 * `applyAutoTransfer` / `planLegAdoptions`) may post on their
 * respective accounts and still count as the same movement. Interbank
 * transfers (e.g. into Revolut or a credit card settlement) routinely clear a
 * day or two apart on each side's statement.
 */
export const TRANSFER_MATCH_TOLERANCE_DAYS = 5;

export interface TransferInput {
  fromAccountId: number;
  toAccountId: number;
  date: string;
  /** Positive magnitude in Rappen; the sign per leg is derived. */
  amountCents: number;
  description: string;
  notes?: string | null;
  createdById?: number | null;
  source?: TransactionSource;
}

export async function createTransfer(
  prisma: PrismaClient,
  input: TransferInput
): Promise<[Transaction, Transaction]> {
  if (input.fromAccountId === input.toAccountId) {
    throw new Error("Quell- und Zielkonto müssen unterschiedlich sein.");
  }
  const amount = Math.abs(input.amountCents);
  if (amount === 0) throw new Error("Der Betrag einer Umbuchung darf nicht 0 sein.");

  // Crypto accounts carry no transaction ledger of their own — their balance
  // is btcAmount times the live rate (see lib/balances.ts), so a transfer leg
  // posted here would move CHF off the source and then vanish. BTC only
  // enters via recordBtcPurchase below.
  const involvedAccounts = await prisma.account.findMany({
    where: { id: { in: [input.fromAccountId, input.toAccountId] } },
    select: { type: true },
  });
  if (involvedAccounts.some((account) => account.type === "Crypto")) {
    throw new Error("Bitcoin-Wallets können nicht Teil einer Umbuchung sein.");
  }

  const transferGroupId = randomUUID();
  const shared = {
    date: input.date,
    description: input.description,
    notes: input.notes ?? null,
    transferGroupId,
    categoryId: null,
    source: input.source ?? "Manual",
    createdById: input.createdById ?? null,
  };

  return prisma.$transaction([
    prisma.transaction.create({
      data: { ...shared, accountId: input.fromAccountId, amountCents: -amount },
    }),
    prisma.transaction.create({
      data: { ...shared, accountId: input.toAccountId, amountCents: amount },
    }),
  ]);
}

/**
 * Updates both legs of a transfer at once. Editing only the row the user
 * happened to click would leave the two sides inconsistent.
 */
export async function updateTransfer(
  prisma: PrismaClient,
  transferGroupId: string,
  input: Omit<TransferInput, "createdById" | "source">
): Promise<void> {
  if (input.fromAccountId === input.toAccountId) {
    throw new Error("Quell- und Zielkonto müssen unterschiedlich sein.");
  }
  const involvedAccounts = await prisma.account.findMany({
    where: { id: { in: [input.fromAccountId, input.toAccountId] } },
    select: { type: true },
  });
  if (involvedAccounts.some((account) => account.type === "Crypto")) {
    throw new Error("Bitcoin-Wallets können nicht Teil einer Umbuchung sein.");
  }
  const amount = Math.abs(input.amountCents);
  const legs = await prisma.transaction.findMany({
    where: { transferGroupId },
    orderBy: { amountCents: "asc" },
  });
  if (legs.length !== 2) throw new Error("Umbuchung nicht gefunden.");

  const [outgoing, incoming] = legs;
  await prisma.$transaction([
    prisma.transaction.update({
      where: { id: outgoing.id },
      data: {
        accountId: input.fromAccountId,
        amountCents: -amount,
        date: input.date,
        description: input.description,
        notes: input.notes ?? null,
      },
    }),
    prisma.transaction.update({
      where: { id: incoming.id },
      data: {
        accountId: input.toAccountId,
        amountCents: amount,
        date: input.date,
        description: input.description,
        notes: input.notes ?? null,
      },
    }),
  ]);
}

/** Deletes both legs of a transfer. Returns the number of rows removed. */
export async function deleteTransfer(
  prisma: PrismaClient,
  transferGroupId: string
): Promise<number> {
  const { count } = await prisma.transaction.deleteMany({ where: { transferGroupId } });
  return count;
}

export function isTransfer(transaction: Pick<Transaction, "transferGroupId">): boolean {
  return transaction.transferGroupId !== null;
}

/**
 * Splitting one booked amount across several categories.
 *
 * The parts are ordinary rows sharing a `splitGroupId`, each with its own
 * amountCents and categoryId, the same shape used for transfer legs. That
 * keeps balances (a plain sum per account) and dedupe unaffected — only the
 * category breakdown changes — at the cost of one extra row per extra part.
 */

export interface SplitPartInput {
  categoryId: number;
  /** Positive magnitude in Rappen; the sign is derived from the original booking. */
  amountCents: number;
}

/**
 * Splits (or re-splits) a booking into `parts`, which must sum to the
 * booking's current magnitude. Re-splitting an already-split booking
 * replaces every existing part with the new ones.
 */
export async function splitTransaction(
  db: Db,
  transactionId: number,
  parts: SplitPartInput[]
): Promise<{ splitGroupId: string }> {
  if (parts.length < 2) throw new Error("Eine Aufteilung braucht mindestens 2 Kategorien.");
  if (parts.some((p) => p.amountCents <= 0)) {
    throw new Error("Jeder Teilbetrag muss grösser als 0 sein.");
  }

  return atomic(db, async (tx) => {
    const source = await tx.transaction.findUnique({ where: { id: transactionId } });
    if (!source) throw new Error("Buchung nicht gefunden.");
    if (source.transferGroupId) throw new Error("Umbuchungen können nicht aufgeteilt werden.");
    if (source.btcWalletId) throw new Error("Bitcoin-Käufe können nicht aufgeteilt werden.");

    const group = source.splitGroupId
      ? await tx.transaction.findMany({
          where: { splitGroupId: source.splitGroupId },
          orderBy: { id: "asc" },
        })
      : [source];

    const totalCents = group.reduce((sum, t) => sum + t.amountCents, 0);
    const direction = totalCents < 0 ? -1 : 1;
    const totalMagnitude = Math.abs(totalCents);

    const partsSum = parts.reduce((sum, p) => sum + p.amountCents, 0);
    if (partsSum !== totalMagnitude) {
      throw new Error(
        `Die Summe der Teilbeträge (${(partsSum / 100).toFixed(2)} CHF) muss dem ` +
          `Buchungsbetrag (${(totalMagnitude / 100).toFixed(2)} CHF) entsprechen.`
      );
    }

    const categories = await tx.category.findMany({
      where: { id: { in: parts.map((p) => p.categoryId) } },
    });
    for (const part of parts) {
      const category = categories.find((c) => c.id === part.categoryId);
      if (!category) throw new Error("Kategorie nicht gefunden.");
      // Same sign-vs-category-kind guard as a normal booking (see
      // saveTransactionAction) — a split part inherits the original
      // booking's direction and can't contradict it.
      if (direction > 0 && category.kind !== "Income") {
        throw new Error(`"${category.name}" ist keine Einnahmekategorie.`);
      }
      if (direction < 0 && category.kind !== "Expense") {
        throw new Error(`"${category.name}" ist keine Ausgabekategorie.`);
      }
    }

    const shared = group[0];
    const splitGroupId = randomUUID();

    await tx.transaction.deleteMany({ where: { id: { in: group.map((t) => t.id) } } });

    for (const [index, part] of parts.entries()) {
      await tx.transaction.create({
        data: {
          date: shared.date,
          amountCents: direction * part.amountCents,
          accountId: shared.accountId,
          categoryId: part.categoryId,
          description: shared.description,
          counterparty: shared.counterparty,
          notes: shared.notes,
          splitGroupId,
          source: shared.source,
          // The unique importHash follows only the first part, so a
          // re-import of the same statement still dedupes against it
          // instead of creating a duplicate for the full amount.
          importHash: index === 0 ? shared.importHash : null,
          importBatchId: shared.importBatchId,
          bankReference: shared.bankReference,
          createdById: shared.createdById,
        },
      });
    }

    return { splitGroupId };
  });
}

/** Collapses a split group back into a single, uncategorised booking. */
export async function mergeSplit(db: Db, splitGroupId: string): Promise<Transaction> {
  return atomic(db, async (tx) => {
    const group = await tx.transaction.findMany({
      where: { splitGroupId },
      orderBy: { id: "asc" },
    });
    if (group.length === 0) throw new Error("Aufteilung nicht gefunden.");

    const shared = group[0];
    const totalCents = group.reduce((sum, t) => sum + t.amountCents, 0);

    await tx.transaction.deleteMany({ where: { id: { in: group.map((t) => t.id) } } });

    return tx.transaction.create({
      data: {
        date: shared.date,
        amountCents: totalCents,
        accountId: shared.accountId,
        categoryId: null,
        description: shared.description,
        counterparty: shared.counterparty,
        notes: shared.notes,
        source: shared.source,
        importHash: shared.importHash,
        importBatchId: shared.importBatchId,
        bankReference: shared.bankReference,
        createdById: shared.createdById,
      },
    });
  });
}

export function isSplit(transaction: Pick<Transaction, "splitGroupId">): boolean {
  return transaction.splitGroupId !== null;
}

/**
 * Records a Bitcoin purchase: money leaving a normal account and BTC landing
 * in a wallet.
 *
 * This is deliberately not a transfer. A transfer moves the same value
 * between two Rappen balances; a BTC purchase moves CHF for an amount of a
 * different asset, chosen by the user because only the exchange knows the
 * exact price and fee actually paid — the app's own rate lookup is an
 * approximation (see lib/crypto-price.ts). The CHF leg is a normal booking
 * (categorisable, shows up in budget/analytics as a real outflow) and the
 * wallet's `btcAmount` is incremented directly rather than derived, since a
 * crypto account carries no transaction ledger of its own.
 */
export interface BtcPurchaseInput {
  sourceAccountId: number;
  cryptoAccountId: number;
  date: string;
  /** Total CHF that left the source account, including any fee, in Rappen. */
  chfAmountCents: number;
  /** BTC actually received, as reported by the exchange. */
  btcAmount: number;
  categoryId?: number | null;
  description: string;
  notes?: string | null;
  createdById?: number | null;
}

export async function recordBtcPurchase(
  prisma: PrismaClient,
  input: BtcPurchaseInput
): Promise<Transaction> {
  if (input.chfAmountCents <= 0) throw new Error("Der CHF-Betrag muss positiv sein.");
  if (input.btcAmount <= 0) throw new Error("Die BTC-Menge muss positiv sein.");

  const [source, cryptoAccount] = await Promise.all([
    prisma.account.findUnique({ where: { id: input.sourceAccountId } }),
    prisma.account.findUnique({ where: { id: input.cryptoAccountId } }),
  ]);
  if (!source || source.type === "Crypto") {
    throw new Error("Quellkonto ist kein gültiges CHF-Konto.");
  }
  if (!cryptoAccount || cryptoAccount.type !== "Crypto") {
    throw new Error("Zielkonto ist kein Bitcoin-Wallet.");
  }

  const [transaction] = await prisma.$transaction([
    prisma.transaction.create({
      data: {
        date: input.date,
        amountCents: -input.chfAmountCents,
        accountId: input.sourceAccountId,
        categoryId: input.categoryId ?? null,
        description: input.description,
        notes: input.notes ?? null,
        source: "Manual",
        createdById: input.createdById ?? null,
        // Links this CHF leg to the wallet it funded, so deleting or
        // otherwise reversing it later (see deleteBtcPurchase) knows how
        // much to take back out of btcAmount/btcCostBasisCents — the wallet
        // itself carries no ledger row of its own.
        btcWalletId: input.cryptoAccountId,
        btcQuantity: input.btcAmount,
      },
    }),
    // Atomic, NULL-safe increment. `{ btcAmount: { increment } }` compiles to
    // `SET btcAmount = btcAmount + ?`, which stays NULL for a wallet that has
    // never held BTC before (Float? has no column default); COALESCE is what
    // makes the first purchase land instead of vanishing. Doing this as a
    // read (`cryptoAccount.btcAmount ?? 0`) then a plain `update` — the
    // previous approach — read the balance before this transaction started,
    // so two concurrent purchases (double-click, two tabs) could both start
    // from the same value and the second write would silently discard the
    // first's BTC.
    prisma.$executeRaw`UPDATE "Account" SET "btcAmount" = COALESCE("btcAmount", 0) + ${input.btcAmount}, "btcCostBasisCents" = COALESCE("btcCostBasisCents", 0) + ${input.chfAmountCents} WHERE "id" = ${input.cryptoAccountId}`,
    holdingEntryStatement(prisma, {
      accountId: input.cryptoAccountId,
      kind: "Purchase",
      btcDelta: input.btcAmount,
      costDeltaCents: input.chfAmountCents,
      createdById: input.createdById,
    }),
  ]);

  return transaction;
}

/**
 * Reverses a booked BTC purchase: takes the CHF/BTC amounts it added back out
 * of the wallet (the mirror image of the `$executeRaw` increment in
 * `recordBtcPurchase`), then deletes the CHF leg. Used when such a booking is
 * deleted — without this, the wallet's `btcAmount` would keep BTC that no
 * longer has a corresponding booking anywhere.
 */
export async function deleteBtcPurchase(
  prisma: PrismaClient,
  transaction: Transaction,
  createdById?: number | null
): Promise<void> {
  if (transaction.btcWalletId === null || transaction.btcQuantity === null) {
    throw new Error("Buchung ist keinem Bitcoin-Kauf zugeordnet.");
  }
  await prisma.$transaction([
    prisma.$executeRaw`UPDATE "Account" SET "btcAmount" = COALESCE("btcAmount", 0) - ${transaction.btcQuantity}, "btcCostBasisCents" = COALESCE("btcCostBasisCents", 0) + ${transaction.amountCents} WHERE "id" = ${transaction.btcWalletId}`,
    holdingEntryStatement(prisma, {
      accountId: transaction.btcWalletId,
      kind: "PurchaseReversal",
      btcDelta: -transaction.btcQuantity,
      costDeltaCents: transaction.amountCents,
      createdById,
    }),
    prisma.transaction.delete({ where: { id: transaction.id } }),
  ]);
}

/**
 * Whether the import rules allow a booking to be one side of a transfer
 * between its own account and `counterAccountId`.
 *
 * Amount and date alone can't tell a standing order to a charity from a
 * transfer of the same amount booked three days later. A rule can: one that
 * assigns a category says the booking is no transfer at all, and one that names
 * a different account says it belongs to another transfer. A booking no rule
 * covers stays eligible.
 */
function rulesAllowTransfer(
  rules: ImportRule[],
  booking: Pick<Transaction, "accountId" | "date" | "amountCents" | "description" | "counterparty">,
  counterAccountId: number | null
): boolean {
  const rule = matchRule(rules, {
    date: booking.date,
    amountCents: booking.amountCents,
    description: booking.description,
    counterparty: booking.counterparty,
    bankReference: null,
  });
  if (!rule) return true;
  if (rule.transferAccountId === null) return rule.categoryId === null;
  // A rule naming the booking's own account is never applied, so it says nothing.
  if (rule.transferAccountId === booking.accountId || counterAccountId === null) return true;
  return rule.transferAccountId === counterAccountId;
}

function daysApart(a: string, b: string): number {
  return Math.abs(daysBetween(a, b));
}

export interface AdoptionRow {
  date: string;
  amountCents: number;
  description: string;
  counterparty: string | null;
  /** Counter account chosen for this row, by a rule or by the user in the preview. */
  transferAccountId: number | null;
}

/**
 * Decides which freshly imported rows belong to transfer legs that already
 * exist on the account: legs created by an earlier `applyAutoTransfer` call as
 * the synthetic counterpart of a booking on the *other* account, still without
 * an `importHash` because no statement has confirmed them yet. Returns the leg
 * id per row index.
 *
 * A pair needs the same amount, dates within `TRANSFER_MATCH_TOLERANCE_DAYS`,
 * and a row whose counter account doesn't contradict the leg's. All rows are
 * matched together, closest dates first: going row by row would let an earlier
 * booking of the same amount take the leg a same-day booking belongs to.
 */
export async function planLegAdoptions(
  db: Db,
  accountId: number,
  rows: AdoptionRow[],
  rules: ImportRule[]
): Promise<Map<number, number>> {
  const plan = new Map<number, number>();
  const legs = await db.transaction.findMany({
    where: { accountId, importHash: null, transferGroupId: { not: null } },
    select: { id: true, date: true, amountCents: true, transferGroupId: true },
  });
  if (legs.length === 0) return plan;

  const counterparts = await db.transaction.findMany({
    where: {
      transferGroupId: { in: legs.flatMap((leg) => leg.transferGroupId ?? []) },
      accountId: { not: accountId },
    },
    select: { accountId: true, transferGroupId: true },
  });
  const counterAccounts = new Map(counterparts.map((row) => [row.transferGroupId, row.accountId]));

  const pairs = rows.flatMap((row, index) =>
    legs.flatMap((leg) => {
      const distance = daysApart(leg.date, row.date);
      if (leg.amountCents !== row.amountCents || distance > TRANSFER_MATCH_TOLERANCE_DAYS) return [];
      const counterAccountId = counterAccounts.get(leg.transferGroupId) ?? null;
      const chosen = row.transferAccountId === accountId ? null : row.transferAccountId;
      const compatible =
        chosen !== null
          ? counterAccountId === null || chosen === counterAccountId
          : rulesAllowTransfer(rules, { ...row, accountId }, counterAccountId);
      return compatible ? [{ index, leg, distance }] : [];
    })
  );
  pairs.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.leg.date.localeCompare(b.leg.date) ||
      a.index - b.index ||
      a.leg.id - b.leg.id
  );

  const claimed = new Set<number>();
  for (const { index, leg } of pairs) {
    if (plan.has(index) || claimed.has(leg.id)) continue;
    plan.set(index, leg.id);
    claimed.add(leg.id);
  }
  return plan;
}

/**
 * Adopts an already-imported row into an existing synthetic transfer leg,
 * attaching the real bank data instead of creating a duplicate row. Used when
 * the *other* side of a transfer (e.g. the Revolut or credit-card account)
 * is later imported for real.
 */
export async function adoptTransferLeg(
  db: Db,
  legId: number,
  realData: {
    date: string;
    description: string;
    counterparty: string | null;
    bankReference: string | null;
    importHash: string;
    importBatchId: number;
  }
): Promise<void> {
  await db.transaction.update({
    where: { id: legId },
    data: { ...realData, source: "Import" },
  });
}

export interface AutoTransferInput {
  /** Id of the transaction row already created for the triggering side. */
  transactionId: number;
  targetAccountId: number;
}

/**
 * Turns a plain transaction into one leg of a transfer to `targetAccountId`.
 *
 * If a matching plain transaction already sits on the target account (it was
 * imported earlier and never categorised into this transfer), both rows are
 * linked as-is — the one closest in date, leaving out bookings the import rules
 * assign elsewhere (see `rulesAllowTransfer`). Otherwise a synthetic counterpart leg is created immediately
 * — same shape as manually booking "Neue Buchung → Umbuchung" — so the
 * transfer is complete and both balances are correct right away. It carries
 * no `importHash`, so a later real import of the target account's own
 * statement can adopt it instead of creating a duplicate (see
 * `planLegAdoptions`).
 */
export async function applyAutoTransfer(db: Db, input: AutoTransferInput): Promise<void> {
  const source = await db.transaction.findUnique({ where: { id: input.transactionId } });
  if (!source) throw new Error("Buchung nicht gefunden.");
  if (source.transferGroupId) return;
  if (source.accountId === input.targetAccountId) {
    throw new Error("Quell- und Zielkonto müssen unterschiedlich sein.");
  }

  const counterpartAmount = -source.amountCents;
  const groupId = randomUUID();

  const candidates = await db.transaction.findMany({
    where: {
      accountId: input.targetAccountId,
      transferGroupId: null,
      amountCents: counterpartAmount,
      date: {
        gte: addDays(source.date, -TRANSFER_MATCH_TOLERANCE_DAYS),
        lte: addDays(source.date, TRANSFER_MATCH_TOLERANCE_DAYS),
      },
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  const rules =
    candidates.length > 0 ? await db.importRule.findMany({ where: { isActive: true } }) : [];
  const candidate = candidates
    .filter((row) => rulesAllowTransfer(rules, row, source.accountId))
    .sort((a, b) => daysApart(a.date, source.date) - daysApart(b.date, source.date))[0];

  await atomic(db, async (tx) => {
    await tx.transaction.update({
      where: { id: source.id },
      data: { transferGroupId: groupId, categoryId: null },
    });
    if (candidate) {
      await tx.transaction.update({
        where: { id: candidate.id },
        data: { transferGroupId: groupId, categoryId: null },
      });
    } else {
      await tx.transaction.create({
        data: {
          date: source.date,
          amountCents: counterpartAmount,
          accountId: input.targetAccountId,
          description: source.description,
          transferGroupId: groupId,
          categoryId: null,
          source: "Manual",
        },
      });
    }
  });
}
