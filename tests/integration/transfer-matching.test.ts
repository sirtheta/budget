import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { createTestDb, seedBasics } from "./helpers";

const { prismaHolder, sessionHolder } = vi.hoisted(() => ({
  prismaHolder: { current: undefined as unknown },
  sessionHolder: { current: { user: { id: "1", role: "Editor", name: "Editor", email: "e@test.ch" } } },
}));

vi.mock("@/lib/prisma", () => ({
  get default() {
    return prismaHolder.current;
  },
  getDbPath: () => "/unused",
}));
vi.mock("@/lib/permissions", () => ({
  requireEditor: vi.fn(async () => sessionHolder.current),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { commitImportAction, previewImportAction } from "@/app/(app)/import/actions";
import { applyAutoTransfer } from "@/lib/transactions";

/**
 * Three movements of the same amount within a few days of each other: a
 * standing order to a charity, a transfer to the wallet, and a wallet top-up
 * from the credit card. Only the rules tell them apart.
 */
let prisma: PrismaClient;
let cleanup: () => Promise<void>;
let fixtures: Awaited<ReturnType<typeof seedBasics>>;
let bankId: number;
let walletId: number;
let cardId: number;
let mappingId: number;

beforeAll(async () => {
  const db = createTestDb();
  prisma = db.prisma;
  cleanup = db.cleanup;
  prismaHolder.current = prisma;
  fixtures = await seedBasics(prisma);
  const editor = await prisma.user.create({
    data: { email: "e@test.ch", name: "Editor", passwordHash: "x", role: "Editor" },
  });
  sessionHolder.current.user.id = String(editor.id);
  bankId = fixtures.account.id;
  walletId = (await prisma.account.create({ data: { name: "Wallet" } })).id;
  cardId = (await prisma.account.create({ data: { name: "Karte", type: "CreditCard" } })).id;
  mappingId = (
    await prisma.csvMapping.create({
      data: {
        name: "Testbank",
        delimiter: ";",
        dateColumn: 0,
        dateFormat: "YYYY-MM-DD",
        descriptionColumn: 1,
        amountColumn: 2,
        decimalSeparator: ".",
        thousandsSeparator: "'",
      },
    })
  ).id;
  await prisma.importRule.createMany({
    data: [
      { name: "Spende", pattern: "Spende", categoryId: fixtures.groceries.id },
      { name: "An Wallet", pattern: "An Wallet", transferAccountId: walletId },
      { name: "Vom Lohnkonto", pattern: "Vom Lohnkonto", transferAccountId: bankId },
      { name: "Von Karte", pattern: "Von Karte", transferAccountId: cardId },
    ],
  });
});

afterAll(async () => cleanup());

beforeEach(async () => {
  await prisma.transaction.deleteMany();
  await prisma.importBatch.deleteMany();
});

async function importCsv(accountId: number, lines: string[]) {
  const data = new FormData();
  data.append("file", new File([["Datum;Text;Betrag", ...lines].join("\n")], "s.csv", { type: "text/csv" }));
  data.append("format", "Csv");
  data.append("mappingId", String(mappingId));
  data.append("accountId", String(accountId));
  const { preview, error } = await previewImportAction(undefined, data);
  expect(error).toBeUndefined();
  const result = await commitImportAction({
    accountId,
    filename: "s.csv",
    format: "Csv",
    periodFrom: preview!.periodFrom,
    periodTo: preview!.periodTo,
    closingBalanceCents: null,
    rows: preview!.rows,
  });
  expect(result.success).toBe(true);
  return preview!;
}

const find = (accountId: number, description: string) =>
  prisma.transaction.findFirstOrThrow({ where: { accountId, description } });

async function counterpartOf(accountId: number, description: string) {
  const row = await find(accountId, description);
  if (!row.transferGroupId) return null;
  return prisma.transaction.findFirst({
    where: { transferGroupId: row.transferGroupId, id: { not: row.id } },
  });
}

describe("matching transfer legs of equal amount", () => {
  it("adopts the leg whose counter account the row's rule names, not the earliest one in range", async () => {
    await importCsv(bankId, ["2026-12-28;Spende;-150.00", "2026-12-31;An Wallet;-150.00"]);
    const preview = await importCsv(walletId, [
      "2026-12-26;Von Karte;150.00",
      "2026-12-31;Vom Lohnkonto;150.00",
    ]);

    expect(preview.rows.map((row) => row.isAdopted)).toEqual([false, true]);
    expect((await counterpartOf(walletId, "Vom Lohnkonto"))?.description).toBe("An Wallet");
    expect((await counterpartOf(walletId, "Von Karte"))?.accountId).toBe(cardId);
    const donation = await find(bankId, "Spende");
    expect(donation.transferGroupId).toBeNull();
    expect(donation.categoryId).toBe(fixtures.groceries.id);
  });

  it("does not let a row with a category rule adopt a pending leg", async () => {
    await importCsv(walletId, ["2026-12-31;Vom Lohnkonto;150.00"]);
    const preview = await importCsv(bankId, ["2026-12-28;Spende;-150.00", "2026-12-31;An Wallet;-150.00"]);

    expect(preview.rows.map((row) => row.isAdopted)).toEqual([false, true]);
    expect((await counterpartOf(walletId, "Vom Lohnkonto"))?.description).toBe("An Wallet");
    expect((await find(bankId, "Spende")).categoryId).toBe(fixtures.groceries.id);
    expect(await prisma.transaction.count()).toBe(3);
  });

  it("gives a pending leg to the row closest in date when no rule decides", async () => {
    await importCsv(bankId, ["2026-12-31;An Wallet;-150.00"]);
    const preview = await importCsv(walletId, ["2026-12-27;Gutschrift A;150.00", "2026-12-31;Gutschrift B;150.00"]);

    expect(preview.rows.map((row) => row.isAdopted)).toEqual([false, true]);
    expect(await counterpartOf(walletId, "Gutschrift A")).toBeNull();
    expect((await counterpartOf(walletId, "Gutschrift B"))?.description).toBe("An Wallet");
  });
});

describe("applyAutoTransfer with several candidates", () => {
  const book = (accountId: number, date: string, amountCents: number, description: string, categoryId?: number) =>
    prisma.transaction.create({ data: { accountId, date, amountCents, description, categoryId, source: "Import" } });

  it("links the candidate closest in date", async () => {
    await book(bankId, "2026-12-28", -15000, "Früher");
    await book(bankId, "2026-12-31", -15000, "Gleicher Tag");
    const source = await book(walletId, "2026-12-31", 15000, "Eingang");

    await applyAutoTransfer(prisma, { transactionId: source.id, targetAccountId: bankId });

    expect((await counterpartOf(walletId, "Eingang"))?.description).toBe("Gleicher Tag");
    expect(await counterpartOf(bankId, "Früher")).toBeNull();
  });

  it("leaves a booking with a category rule alone and creates the counterpart instead", async () => {
    await book(bankId, "2026-12-28", -15000, "Spende", fixtures.groceries.id);
    const source = await book(walletId, "2026-12-31", 15000, "Eingang");

    await applyAutoTransfer(prisma, { transactionId: source.id, targetAccountId: bankId });

    const donation = await find(bankId, "Spende");
    expect(donation.transferGroupId).toBeNull();
    expect(donation.categoryId).toBe(fixtures.groceries.id);
    expect((await counterpartOf(walletId, "Eingang"))?.source).toBe("Manual");
  });

  it("leaves a booking whose rule names another counter account alone", async () => {
    await book(walletId, "2026-12-30", 15000, "Von Karte");
    const source = await book(bankId, "2026-12-31", -15000, "An Wallet");

    await applyAutoTransfer(prisma, { transactionId: source.id, targetAccountId: walletId });

    expect((await find(walletId, "Von Karte")).transferGroupId).toBeNull();
  });
});
