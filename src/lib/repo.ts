import 'server-only';
import fs from 'node:fs';

import type { Client, InStatement } from '@libsql/client';

import {
  databaseLabel,
  dbPath,
  defaultLotNumber,
  entryStatement,
  getDb,
  insertIfAbsentStatement,
  inventoryStatement,
  isRemoteDatabase,
  readSettings,
  rowToClientPro,
  rowToEntry,
  rowToInventory,
  rowToSale,
  rowToSaleLine,
  saleInsertStatement,
  saleLineInsertStatement,
  saleUpdateStatement,
  updateIfUnchangedStatement,
} from './db';
import { DEMO_OPENING_STOCK, demoStartISO, generateDemoDays } from './seed';
import {
  addStock,
  aggregate,
  emptyStock,
  isDayEmpty,
  mouvements,
  zeroDay,
} from './calc';
import { PRODUCTS } from './types';
import type {
  ClientPro,
  ClientType,
  DayComputed,
  DayEntry,
  InventoryEntry,
  MonthData,
  PaymentMethod,
  PriceGrid,
  Product,
  SaleEntry,
  SaleLine,
  SaleMovementType,
  SalesTotals,
  Settings,
  Stock,
  YearData,
} from './types';
import {
  daysInMonth,
  isoFromParts,
  monthEndISO,
  monthStartISO,
  todayISO,
} from './format';

/* ------------------------------------------------------------------ */
/*  Initialisation paresseuse                                          */
/* ------------------------------------------------------------------ */

/** Conservé pour compatibilité : la préparation est faite par getDb(). */
export async function ensureReady(): Promise<void> {
  await getDb();
}

type Row = Record<string, unknown>;

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/* ------------------------------------------------------------------ */
/*  Réglages                                                           */
/* ------------------------------------------------------------------ */

export async function getSettings(): Promise<Settings> {
  return readSettings(await getDb());
}

export type SettingsInput = {
  farmName?: string;
  tagline?: string;
  openingDate?: string;
  openingStock?: Partial<Stock>;
  prixStandard?: Partial<PriceGrid>;
  numeroLot?: string;
  siret?: string;
  adresse?: string;
  tvaMention?: string;
};

function clampPrice(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(n, 100_000) * 100) / 100;
}

export async function saveSettings(input: SettingsInput): Promise<Settings> {
  const db = await getDb();
  const current = await readSettings(db);
  const openingDate = DATE_RE.test(input.openingDate ?? '')
    ? (input.openingDate as string)
    : current.openingDate;
  const stock: Stock = {
    brousses: clampQty(input.openingStock?.brousses ?? current.openingStock.brousses),
    fromages: clampQty(input.openingStock?.fromages ?? current.openingStock.fromages),
    faisselles: clampQty(input.openingStock?.faisselles ?? current.openingStock.faisselles),
    tomes: clampQty(input.openingStock?.tomes ?? current.openingStock.tomes),
  };
  const prixStandard: PriceGrid = {
    brousses: clampPrice(input.prixStandard?.brousses ?? current.prixStandard.brousses),
    fromages: clampPrice(input.prixStandard?.fromages ?? current.prixStandard.fromages),
    faisselles: clampPrice(input.prixStandard?.faisselles ?? current.prixStandard.faisselles),
    tomes: clampPrice(input.prixStandard?.tomes ?? current.prixStandard.tomes),
  };
  const numeroLot =
    typeof input.numeroLot === 'string' && input.numeroLot.trim()
      ? input.numeroLot.trim().slice(0, 40)
      : current.numeroLot;

  const statements: InStatement[] = [];
  if (typeof input.farmName === 'string' && input.farmName.trim()) {
    statements.push(setting('farm_name', input.farmName.trim().slice(0, 80)));
  }
  if (typeof input.tagline === 'string') {
    statements.push(setting('tagline', input.tagline.trim().slice(0, 120)));
  }
  if (typeof input.siret === 'string') {
    statements.push(setting('siret', input.siret.trim().slice(0, 40)));
  }
  if (typeof input.adresse === 'string') {
    statements.push(setting('adresse', input.adresse.trim().slice(0, 200)));
  }
  if (typeof input.tvaMention === 'string') {
    statements.push(setting('tva_mention', input.tvaMention.trim().slice(0, 200)));
  }
  statements.push(setting('prix_brousse', String(prixStandard.brousses)));
  statements.push(setting('prix_fromage', String(prixStandard.fromages)));
  statements.push(setting('prix_faisselle', String(prixStandard.faisselles)));
  statements.push(setting('prix_tome', String(prixStandard.tomes)));
  statements.push(setting('numero_lot', numeroLot));
  statements.push(...openingStatements(openingDate, stock));
  await db.batch(statements, 'write');
  return readSettings(db);
}

function setting(key: string, value: string): InStatement {
  return {
    sql: 'INSERT INTO reglages (cle, valeur) VALUES (?, ?) ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur',
    args: [key, value],
  };
}

function openingStatements(date: string, stock: Stock): InStatement[] {
  return [
    setting('opening_date', date),
    setting('opening_brousses', String(stock.brousses)),
    setting('opening_fromages', String(stock.fromages)),
    setting('opening_faisselles', String(stock.faisselles)),
    setting('opening_tomes', String(stock.tomes)),
  ];
}

/* ------------------------------------------------------------------ */
/*  Journées                                                           */
/* ------------------------------------------------------------------ */

export async function getDay(date: string): Promise<DayEntry | null> {
  const db = await getDb();
  const res = await db.execute({ sql: 'SELECT * FROM jours WHERE date = ?', args: [date] });
  const row = res.rows[0] as Row | undefined;
  return row ? rowToEntry(row) : null;
}

export async function getDaysInRange(from: string, to: string): Promise<DayEntry[]> {
  const db = await getDb();
  const res = await db.execute({
    sql: 'SELECT * FROM jours WHERE date >= ? AND date <= ? ORDER BY date',
    args: [from, to],
  });
  return (res.rows as Row[]).map(rowToEntry);
}

/** Mouvements issus des jours : production - pertes déduites. Ventes/conso sont dans la table ventes. */
function stockMovementSql(alias = 'jours'): string {
  return `COALESCE(SUM(${alias}.nb_brousses  - CASE WHEN ${alias}.deduire_pertes <> 0 THEN ${alias}.perte_brousses  ELSE 0 END), 0) AS brousses,
       COALESCE(SUM(${alias}.nb_fromages  - CASE WHEN ${alias}.deduire_pertes <> 0 THEN ${alias}.perte_fromages  ELSE 0 END), 0) AS fromages,
       COALESCE(SUM(${alias}.nb_faisselles), 0) AS faisselles,
       COALESCE(SUM(${alias}.nb_tomes     - CASE WHEN ${alias}.deduire_pertes <> 0 THEN ${alias}.perte_tomes     ELSE 0 END), 0) AS tomes`;
}

/** Mouvements issus des ventes : ventes + consommations/dons enregistrés dans ventes. */
function salesMovementSql(alias = 'ventes'): string {
  return `COALESCE(SUM(-(${alias}.vente_brousses + ${alias}.conso_brousses)), 0) AS brousses,
       COALESCE(SUM(-(${alias}.vente_fromages + ${alias}.conso_fromages)), 0) AS fromages,
       COALESCE(SUM(-(${alias}.vente_faisselles + ${alias}.conso_faisselles)), 0) AS faisselles,
       COALESCE(SUM(-(${alias}.vente_tomes + ${alias}.conso_tomes)), 0) AS tomes`;
}

/** Anciennes ventes/conso saisies sur jours (compat migration) — déduites si pas encore migrées. */
function legacyDaySalesMovementSql(alias = 'jours'): string {
  return `COALESCE(SUM(-(${alias}.vente_brousses + ${alias}.conso_brousses)), 0) AS brousses,
       COALESCE(SUM(-(${alias}.vente_fromages + ${alias}.conso_fromages)), 0) AS fromages,
       COALESCE(SUM(-(${alias}.vente_faisselles + ${alias}.conso_faisselles)), 0) AS faisselles,
       COALESCE(SUM(-(${alias}.vente_tomes + ${alias}.conso_tomes)), 0) AS tomes`;
}

async function getLatestInventoryBefore(db: Client, date: string): Promise<InventoryEntry | null> {
  const res = await db.execute({
    sql: 'SELECT * FROM inventaires WHERE date <= ? ORDER BY date DESC LIMIT 1',
    args: [date],
  });
  const row = res.rows[0] as Row | undefined;
  return row ? rowToInventory(row) : null;
}

function rowToStock(row: Row): Stock {
  return {
    brousses: num(row.brousses),
    fromages: num(row.fromages),
    faisselles: num(row.faisselles),
    tomes: num(row.tomes),
  };
}

/** Stock au début de `date` : dernier inventaire physique (≤ date) ou stock d'ouverture, + mouvements jusqu'à la veille. */
export async function getStockBefore(date: string): Promise<Stock> {
  const db = await getDb();
  const s = await readSettings(db);
  if (date <= s.openingDate) return { ...s.openingStock };

  const inv = await getLatestInventoryBefore(db, date);
  const baseDate = inv && inv.date >= s.openingDate ? inv.date : s.openingDate;
  const baseStock = inv && inv.date >= s.openingDate ? inv.stock : s.openingStock;
  if (date <= baseDate) return { ...baseStock };

  const [dayRes, saleRes, legacyRes, saleBaseRes, legacyBaseRes] = await Promise.all([
    db.execute({
      sql: `SELECT ${stockMovementSql()} FROM jours WHERE date >= ? AND date < ?`,
      args: [baseDate, date],
    }),
    db.execute({
      sql: `SELECT ${salesMovementSql()} FROM ventes WHERE date >= ? AND date < ?`,
      args: [baseDate, date],
    }),
    db.execute({
      sql: `SELECT ${legacyDaySalesMovementSql()} FROM jours WHERE date >= ? AND date < ?`,
      args: [baseDate, date],
    }),
    db.execute({
      sql: `SELECT ${salesMovementSql()} FROM ventes WHERE date = ?`,
      args: [baseDate],
    }),
    db.execute({
      sql: `SELECT ${legacyDaySalesMovementSql()} FROM jours WHERE date = ?`,
      args: [baseDate],
    }),
  ]);

  let stock = addStock(baseStock, rowToStock((dayRes.rows[0] ?? {}) as Row));
  stock = addStock(stock, rowToStock((saleRes.rows[0] ?? {}) as Row));
  // Compat migration: si ventes ont été enregistrées dans table ventes à la date de base,
  // on n'ajoute pas les anciennes ventes/conso du jour de base.
  const baseHasSales = Object.values(rowToStock((saleBaseRes.rows[0] ?? {}) as Row)).some((v) => v !== 0);
  const legacy = rowToStock((legacyRes.rows[0] ?? {}) as Row);
  if (baseHasSales) {
    const baseLegacy = rowToStock((legacyBaseRes.rows[0] ?? {}) as Row);
    stock = addStock(stock, {
      brousses: legacy.brousses - baseLegacy.brousses,
      fromages: legacy.fromages - baseLegacy.fromages,
      faisselles: legacy.faisselles - baseLegacy.faisselles,
      tomes: legacy.tomes - baseLegacy.tomes,
    });
  } else {
    stock = addStock(stock, legacy);
  }
  return stock;
}

function salesStockDelta(sales: SaleEntry[]): Stock {
  const delta = emptyStock();
  for (const s of sales) {
    delta.brousses -= s.venteBrousses + s.consoBrousses;
    delta.fromages -= s.venteFromages + s.consoFromages;
    delta.faisselles -= s.venteFaisselles + s.consoFaisselles;
    delta.tomes -= s.venteTomes + s.consoTomes;
  }
  return delta;
}

function legacyDaySalesDelta(entry: DayEntry | null): Stock {
  if (!entry) return emptyStock();
  return {
    brousses: -(entry.venteBrousses + entry.consoBrousses),
    fromages: -(entry.venteFromages + entry.consoFromages),
    faisselles: -(entry.venteFaisselles + entry.consoFaisselles),
    tomes: -(entry.venteTomes + entry.consoTomes),
  };
}

export async function getDayComputed(date: string): Promise<DayComputed> {
  const [entry, stockBefore, daySales] = await Promise.all([getDay(date), getStockBefore(date), getSalesForDate(date)]);
  let stockAfter = { ...stockBefore };
  if (entry) stockAfter = addStock(stockAfter, mouvements(entry));
  if (daySales.length > 0) {
    stockAfter = addStock(stockAfter, salesStockDelta(daySales));
  } else {
    // Compat migration: anciennes ventes/conso stockées sur jours
    stockAfter = addStock(stockAfter, legacyDaySalesDelta(entry));
  }
  return buildComputed(date, entry, stockBefore, stockAfter, daySales);
}

export function buildComputed(
  date: string,
  entry: DayEntry | null,
  stockBefore: Stock,
  stockAfter: Stock,
  sales: SaleEntry[] = [],
): DayComputed {
  const e = entry ?? zeroDay(date);
  const hasSaleRows = sales.length > 0;
  const ventePieces = hasSaleRows
    ? sales.reduce((a, s) => a + salePieces(s), 0)
    : e.venteBrousses + e.venteFromages + e.venteFaisselles + e.venteTomes;
  const consoPieces = hasSaleRows
    ? sales.reduce((a, s) => a + saleConsoPieces(s), 0)
    : e.consoBrousses + e.consoFromages + e.consoFaisselles + e.consoTomes;
  return {
    date,
    entry,
    stockBefore,
    stockAfter,
    laitTotal: e.laitBrousses + e.laitFromages + e.laitTomes,
    productionPieces: e.nbBrousses + e.nbFromages + e.nbFaisselles + e.nbTomes,
    ventePieces,
    consoPieces,
    pertePieces: e.perteBrousses + e.perteFromages + e.perteTomes,
    rendementBrousses: e.laitBrousses > 0 ? e.nbBrousses / e.laitBrousses : null,
    rendementFromages: e.laitFromages > 0 ? e.nbFromages / e.laitFromages : null,
    negative:
      stockAfter.brousses < -0.001 ||
      stockAfter.fromages < -0.001 ||
      stockAfter.faisselles < -0.001 ||
      stockAfter.tomes < -0.001,
  };
}

function clampQty(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(n, 1_000_000) * 100) / 100;
}

export function sanitizeEntry(date: string, input: Partial<DayEntry>): DayEntry {
  const base = zeroDay(date);
  const out: DayEntry = { ...base };
  for (const key of Object.keys(base) as Array<keyof DayEntry>) {
    if (
      key === 'date' ||
      key === 'updatedAt' ||
      key === 'deduirePertes' ||
      key === 'note' ||
      key === 'numeroLot'
    )
      continue;
    out[key] = clampQty(input[key] ?? 0) as never;
  }
  out.deduirePertes = input.deduirePertes !== false;
  out.note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '';
  out.numeroLot =
    typeof input.numeroLot === 'string' && input.numeroLot.trim()
      ? input.numeroLot.trim().slice(0, 40)
      : defaultLotNumber(date);
  return out;
}

export type SaveDayResult =
  | { ok: true; entry: DayEntry }
  | { ok: false; conflict: true; entry: DayEntry | null };

/**
 * Enregistre une journée.
 *
 * `expectedUpdatedAt` est la version chargée par l'utilisateur :
 * - `null` : journée considérée comme neuve, l'écriture échoue si elle existe déjà ;
 * - une date : l'écriture échoue si la journée a changé entre-temps.
 * En cas de conflit, la version actuellement en base est renvoyée (ou `null` si supprimée).
 */
export async function saveDay(
  date: string,
  input: Partial<DayEntry>,
  expectedUpdatedAt: string | null = null,
): Promise<SaveDayResult> {
  const db = await getDb();
  const entry = sanitizeEntry(date, input);
  const now = new Date().toISOString();

  const result = expectedUpdatedAt
    ? await db.execute(updateIfUnchangedStatement(entry, expectedUpdatedAt, now))
    : await db.execute(insertIfAbsentStatement(entry, now));

  if (result.rowsAffected > 0) {
    return { ok: true, entry: { ...entry, updatedAt: now } };
  }

  return { ok: false, conflict: true, entry: await getDay(date) };
}

export type DeleteDayResult =
  | { ok: true }
  | { ok: false; conflict: true; entry: DayEntry | null };

export async function deleteDay(
  date: string,
  expectedUpdatedAt: string | null = null,
): Promise<DeleteDayResult> {
  const db = await getDb();

  if (!expectedUpdatedAt) {
    // Appel sans version (ex. ancien client) : comportement historique.
    await db.execute({ sql: 'DELETE FROM jours WHERE date = ?', args: [date] });
    return { ok: true };
  }

  const result = await db.execute({
    sql: 'DELETE FROM jours WHERE date = ? AND updated_at = ?',
    args: [date, expectedUpdatedAt],
  });
  if (result.rowsAffected > 0) return { ok: true };

  const current = await getDay(date);
  // Déjà supprimée par quelqu'un d'autre : le résultat attendu est atteint.
  if (!current) return { ok: true };
  return { ok: false, conflict: true, entry: current };
}

export async function isSaved(date: string): Promise<boolean> {
  const e = await getDay(date);
  return !!e && !isDayEmpty(e);
}

/* ------------------------------------------------------------------ */
/*  Ventes & recettes                                                  */
/* ------------------------------------------------------------------ */

async function attachSaleLines(db: Awaited<ReturnType<typeof getDb>>, sales: SaleEntry[]): Promise<SaleEntry[]> {
  if (sales.length === 0) return sales;
  const ids = sales.map((s) => s.id).filter((id) => id > 0);
  if (ids.length === 0) return sales;
  const placeholders = ids.map(() => '?').join(',');
  const res = await db.execute({
    sql: `SELECT * FROM vente_lignes WHERE vente_id IN (${placeholders}) ORDER BY vente_id, id`,
    args: ids,
  });
  const byVente = new Map<number, SaleLine[]>();
  for (const row of res.rows as Row[]) {
    const line = rowToSaleLine(row);
    const list = byVente.get(line.venteId);
    if (list) list.push(line);
    else byVente.set(line.venteId, [line]);
  }
  return sales.map((s) => ({ ...s, lignes: byVente.get(s.id) ?? [] }));
}

export async function getSalesInRange(from: string, to: string): Promise<SaleEntry[]> {
  const db = await getDb();
  const res = await db.execute({
    sql: 'SELECT * FROM ventes WHERE date >= ? AND date <= ? ORDER BY date, id',
    args: [from, to],
  });
  return attachSaleLines(db, (res.rows as Row[]).map(rowToSale));
}

export async function getSalesForDate(date: string): Promise<SaleEntry[]> {
  return getSalesInRange(date, date);
}

export async function getSaleById(id: number): Promise<SaleEntry | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const db = await getDb();
  const res = await db.execute({ sql: 'SELECT * FROM ventes WHERE id = ?', args: [id] });
  const row = res.rows[0] as Row | undefined;
  if (!row) return null;
  const [sale] = await attachSaleLines(db, [rowToSale(row)]);
  return sale ?? null;
}

export async function markFactureEnvoyee(id: number, sentAt = new Date().toISOString()): Promise<SaleEntry | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const db = await getDb();
  const res = await db.execute({
    sql: 'UPDATE ventes SET facture_envoyee_at = ?, updated_at = ? WHERE id = ?',
    args: [sentAt, sentAt, id],
  });
  if (num(res.rowsAffected) === 0) return null;
  return getSaleById(id);
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

const PAYMENT_METHOD_SET = new Set<PaymentMethod>(['especes', 'carte', 'virement', 'cheque', 'en_attente']);

export type SaleLineInput = {
  typeMouvement?: unknown;
  produit?: unknown;
  quantite?: unknown;
  prixUnitaire?: unknown;
  numeroLot?: unknown;
};

export type SaleInput = {
  date?: unknown;
  montant?: unknown;
  moyen?: unknown;
  note?: unknown;
  clientType?: unknown;
  clientProId?: unknown;
  clientNom?: unknown;
  venteBrousses?: unknown;
  venteFromages?: unknown;
  venteFaisselles?: unknown;
  venteTomes?: unknown;
  consoBrousses?: unknown;
  consoFromages?: unknown;
  consoFaisselles?: unknown;
  consoTomes?: unknown;
  reglee?: unknown;
  numeroFacture?: unknown;
  lignes?: unknown;
};

const PRODUCT_SET = new Set<Product>(['brousses', 'fromages', 'faisselles', 'tomes']);
const SALE_MOVEMENT_SET = new Set<SaleMovementType>(['vente', 'don']);

export function sanitizeSaleLine(input: SaleLineInput): Omit<SaleLine, 'id' | 'venteId'> | null {
  const typeMouvement = SALE_MOVEMENT_SET.has(String(input.typeMouvement) as SaleMovementType)
    ? (String(input.typeMouvement) as SaleMovementType)
    : null;
  const produit = PRODUCT_SET.has(String(input.produit) as Product) ? (String(input.produit) as Product) : null;
  const quantite = clampQty(input.quantite ?? 0);
  if (!typeMouvement || !produit || quantite <= 0) return null;
  const prixUnitaireRaw = typeof input.prixUnitaire === 'number' ? input.prixUnitaire : Number(input.prixUnitaire ?? 0);
  const prixUnitaire = round2(Number.isFinite(prixUnitaireRaw) ? Math.min(Math.max(prixUnitaireRaw, 0), 100_000) : 0);
  const numeroLot = typeof input.numeroLot === 'string' ? input.numeroLot.trim().slice(0, 40) : '';
  return { typeMouvement, produit, quantite, prixUnitaire, numeroLot };
}

export function aggregateSaleLines(lines: Array<Omit<SaleLine, 'id' | 'venteId'>>): Pick<SaleEntry,
  'venteBrousses' | 'venteFromages' | 'venteFaisselles' | 'venteTomes' |
  'consoBrousses' | 'consoFromages' | 'consoFaisselles' | 'consoTomes' | 'montant'
> {
  const agg = {
    venteBrousses: 0, venteFromages: 0, venteFaisselles: 0, venteTomes: 0,
    consoBrousses: 0, consoFromages: 0, consoFaisselles: 0, consoTomes: 0,
    montant: 0,
  };
  for (const l of lines) {
    const q = clampQty(l.quantite);
    const key = `${l.typeMouvement === 'vente' ? 'vente' : 'conso'}${l.produit[0].toUpperCase()}${l.produit.slice(1)}` as keyof typeof agg;
    (agg[key] as number) += q;
    if (l.typeMouvement === 'vente') agg.montant += q * clampPrice(l.prixUnitaire);
  }
  agg.montant = round2(Math.min(agg.montant, 100_000));
  for (const k of Object.keys(agg) as Array<keyof typeof agg>) {
    if (k !== 'montant') agg[k] = round2(agg[k] as number) as never;
  }
  return agg;
}

export function sanitizeSale(input: SaleInput): Omit<SaleEntry, 'id' | 'updatedAt'> | null {
  const date = String(input.date ?? '');
  if (!DATE_RE.test(date)) return null;
  const moyenRaw = String(input.moyen ?? 'especes') as PaymentMethod;
  const moyen: PaymentMethod = PAYMENT_METHOD_SET.has(moyenRaw) ? moyenRaw : 'especes';
  const clientType: ClientType = input.clientType === 'pro' ? 'pro' : 'particulier';
  const clientProIdNum = Number(input.clientProId ?? 0);
  const clientProId =
    clientType === 'pro' && Number.isInteger(clientProIdNum) && clientProIdNum > 0
      ? clientProIdNum
      : null;
  const clientNom = typeof input.clientNom === 'string' ? input.clientNom.trim().slice(0, 120) : '';
  const saleMoyen: PaymentMethod =
    clientType === 'pro' ? moyen : moyen === 'especes' || moyen === 'carte' ? moyen : 'especes';
  const reglee =
    clientType === 'pro'
      ? saleMoyen === 'en_attente'
        ? false
        : input.reglee === undefined
          ? true
          : input.reglee === true || input.reglee === 'true' || input.reglee === 1
      : true;
  const numeroFacture =
    typeof (input as any).numeroFacture === 'string' && String((input as any).numeroFacture).trim()
      ? String((input as any).numeroFacture).trim().slice(0, 40)
      : null;
  const factureEnvoyeeAt =
    typeof (input as any).factureEnvoyeeAt === 'string' && String((input as any).factureEnvoyeeAt).trim()
      ? String((input as any).factureEnvoyeeAt).trim()
      : (input as any).factureEnvoyeeAt === null ? null : undefined;

  const rawLines = Array.isArray(input.lignes) ? input.lignes : null;
  const lignes = rawLines
    ? rawLines.map((l) => sanitizeSaleLine((l ?? {}) as SaleLineInput)).filter((l): l is Omit<SaleLine, 'id' | 'venteId'> => l !== null)
    : null;

  let agg = {
    venteBrousses: clampQty(input.venteBrousses ?? 0),
    venteFromages: clampQty(input.venteFromages ?? 0),
    venteFaisselles: clampQty(input.venteFaisselles ?? 0),
    venteTomes: clampQty(input.venteTomes ?? 0),
    consoBrousses: clampQty(input.consoBrousses ?? 0),
    consoFromages: clampQty(input.consoFromages ?? 0),
    consoFaisselles: clampQty(input.consoFaisselles ?? 0),
    consoTomes: clampQty(input.consoTomes ?? 0),
    montant: round2(Number.isFinite(Number(input.montant)) ? Math.min(Math.max(Number(input.montant), 0), 100_000) : 0),
  };
  if (lignes) {
    const lineAgg = aggregateSaleLines(lignes);
    agg = {
      ...lineAgg,
      // montant manuel autorisé si fourni explicitement, sinon somme des lignes
      montant: input.montant !== undefined && input.montant !== null && input.montant !== ''
        ? round2(Number.isFinite(Number(input.montant)) ? Math.min(Math.max(Number(input.montant), 0), 100_000) : lineAgg.montant)
        : lineAgg.montant,
    };
  }

  const clean: Omit<SaleEntry, 'id' | 'updatedAt'> = {
    date,
    moyen: saleMoyen,
    note: typeof input.note === 'string' ? input.note.trim().slice(0, 300) : '',
    clientType,
    clientProId,
    clientNom: clientType === 'pro' ? clientNom : '',
    ...agg,
    reglee,
    numeroFacture,
    factureEnvoyeeAt: factureEnvoyeeAt === undefined ? null : factureEnvoyeeAt,
    lignes: lignes ? lignes.map((l) => ({ id: 0, venteId: 0, ...l })) : undefined,
  };
  return clean;
}

async function nextInvoiceNumber(db: Awaited<ReturnType<typeof getDb>>, date: string): Promise<string> {
  const year = date.slice(0, 4);
  const res = await db.execute({
    sql: `SELECT MAX(CAST(substr(numero_facture, 10) AS INTEGER)) AS max_seq
          FROM ventes
          WHERE numero_facture LIKE ?`,
    args: [`FAC-${year}-%`],
  });
  const maxSeq = num((res.rows[0] as Row | undefined)?.max_seq);
  return `FAC-${year}-${String(maxSeq + 1).padStart(4, '0')}`;
}

async function ensureInvoiceNumber(
  db: Awaited<ReturnType<typeof getDb>>,
  clean: Omit<SaleEntry, 'id' | 'updatedAt'>,
  existingNumeroFacture: string | null,
): Promise<string | null> {
  if (clean.clientType !== 'pro') return null;
  if (existingNumeroFacture) return existingNumeroFacture;
  if (clean.numeroFacture) return clean.numeroFacture;
  return nextInvoiceNumber(db, clean.date);
}

async function replaceSaleLines(db: Awaited<ReturnType<typeof getDb>>, venteId: number, lignes: SaleLine[] | undefined, now: string) {
  await db.execute({ sql: 'DELETE FROM vente_lignes WHERE vente_id = ?', args: [venteId] });
  if (!lignes || lignes.length === 0) return;
  for (const l of lignes) {
    await db.execute(saleLineInsertStatement({
      venteId,
      typeMouvement: l.typeMouvement,
      produit: l.produit,
      quantite: l.quantite,
      prixUnitaire: l.prixUnitaire,
      numeroLot: l.numeroLot,
    }, now));
  }
}

export async function createSale(input: SaleInput): Promise<SaleEntry> {
  const db = await getDb();
  const clean = sanitizeSale(input);
  if (!clean) throw new Error('Vente invalide : date ou montant incorrect.');
  const now = new Date().toISOString();
  const numeroFacture = await ensureInvoiceNumber(db, clean, null);
  const toSave = { ...clean, numeroFacture };
  const res = await db.execute(saleInsertStatement(toSave, now));
  const id = Number(res.lastInsertRowid ?? 0);
  await replaceSaleLines(db, id, toSave.lignes, now);
  const lines = toSave.lignes?.map((l, i) => ({ ...l, id: i + 1, venteId: id })) ?? [];
  return { id, ...toSave, lignes: lines, updatedAt: now };
}

export async function updateSale(id: number, input: SaleInput): Promise<SaleEntry | null> {
  const db = await getDb();
  const clean = sanitizeSale(input);
  if (!clean || !Number.isInteger(id) || id <= 0) return null;
  const existingRes = await db.execute({ sql: 'SELECT * FROM ventes WHERE id = ?', args: [id] });
  const existing = (existingRes.rows[0] as Row | undefined) ? rowToSale(existingRes.rows[0] as Row) : null;
  if (!existing) return null;

  // Une vente déjà facturée conserve son numéro et son identité de facture.
  if (existing.numeroFacture) {
    clean.clientType = 'pro';
    clean.numeroFacture = existing.numeroFacture;
    clean.date = existing.date; // évite trou/réindexation de séquence
  } else {
    clean.numeroFacture = await ensureInvoiceNumber(db, clean, null);
  }
  if ((input as any).factureEnvoyeeAt === undefined) {
    clean.factureEnvoyeeAt = existing.factureEnvoyeeAt;
  }

  const now = new Date().toISOString();
  const res = await db.execute(saleUpdateStatement(id, clean, now));
  if (num(res.rowsAffected) === 0) return null;
  await replaceSaleLines(db, id, clean.lignes, now);
  const lines = clean.lignes?.map((l, i) => ({ ...l, id: i + 1, venteId: id })) ?? [];
  return { id, ...clean, lignes: lines, updatedAt: now };
}

export async function deleteSale(id: number): Promise<boolean> {
  const db = await getDb();
  const existingRes = await db.execute({ sql: 'SELECT numero_facture FROM ventes WHERE id = ?', args: [id] });
  const row = existingRes.rows[0] as Row | undefined;
  const numeroFacture = typeof row?.numero_facture === 'string' ? row.numero_facture.trim() : '';
  if (numeroFacture) {
    throw new Error('Une vente facturée ne peut pas être supprimée. Créez un avoir ou annulez-la via une écriture dédiée.');
  }
  const res = await db.execute({ sql: 'DELETE FROM ventes WHERE id = ?', args: [id] });
  return num(res.rowsAffected) > 0;
}

/* ------------------------------------------------------------------ */
/*  Inventaires physiques                                              */
/* ------------------------------------------------------------------ */

export function sanitizeInventory(input: {
  date?: unknown;
  stock?: Partial<Stock> | null;
  note?: unknown;
}): InventoryEntry | null {
  const date = String(input.date ?? '');
  if (!DATE_RE.test(date)) return null;
  const stockInput = input.stock ?? {};
  return {
    date,
    stock: {
      brousses: clampQty((stockInput as Partial<Stock>).brousses ?? 0),
      fromages: clampQty((stockInput as Partial<Stock>).fromages ?? 0),
      faisselles: clampQty((stockInput as Partial<Stock>).faisselles ?? 0),
      tomes: clampQty((stockInput as Partial<Stock>).tomes ?? 0),
    },
    note: typeof input.note === 'string' ? input.note.trim().slice(0, 300) : '',
  };
}

export async function listInventories(limit = 24): Promise<InventoryEntry[]> {
  const db = await getDb();
  const res = await db.execute({
    sql: 'SELECT * FROM inventaires ORDER BY date DESC LIMIT ?',
    args: [Math.max(1, Math.min(limit, 200))],
  });
  return (res.rows as Row[]).map(rowToInventory);
}

export async function getInventory(date: string): Promise<InventoryEntry | null> {
  if (!DATE_RE.test(date)) return null;
  const db = await getDb();
  const res = await db.execute({ sql: 'SELECT * FROM inventaires WHERE date = ?', args: [date] });
  const row = res.rows[0] as Row | undefined;
  return row ? rowToInventory(row) : null;
}

export async function saveInventory(input: {
  date?: unknown;
  stock?: Partial<Stock> | null;
  note?: unknown;
}): Promise<InventoryEntry> {
  const clean = sanitizeInventory(input);
  if (!clean) throw new Error('Inventaire invalide : date ou stock incorrect.');
  const db = await getDb();
  const now = new Date().toISOString();
  await db.execute(inventoryStatement(clean, now));
  return { ...clean, updatedAt: now };
}

export async function deleteInventory(date: string): Promise<boolean> {
  if (!DATE_RE.test(date)) return false;
  const db = await getDb();
  const res = await db.execute({ sql: 'DELETE FROM inventaires WHERE date = ?', args: [date] });
  return num(res.rowsAffected) > 0;
}

/** Total Espèces / Carte / CA d'une liste de ventes. */
export function aggregateSales(sales: SaleEntry[]): SalesTotals {
  const t: SalesTotals = { especes: 0, carte: 0, total: 0, count: 0 };
  for (const s of sales) {
    if (s.moyen === 'especes') t.especes += s.montant;
    if (s.moyen === 'carte') t.carte += s.montant;
    t.total += s.montant;
    t.count += 1;
  }
  return {
    especes: round2(t.especes),
    carte: round2(t.carte),
    total: round2(t.total),
    count: t.count,
  };
}

export function salePieces(s: SaleEntry): number {
  return s.venteBrousses + s.venteFromages + s.venteFaisselles + s.venteTomes;
}

export function saleConsoPieces(s: SaleEntry): number {
  return s.consoBrousses + s.consoFromages + s.consoFaisselles + s.consoTomes;
}

export function computeSaleTotal(
  input: Pick<SaleEntry, 'venteBrousses' | 'venteFromages' | 'venteFaisselles' | 'venteTomes'>,
  prices: PriceGrid,
): number {
  return round2(
    input.venteBrousses * prices.brousses +
      input.venteFromages * prices.fromages +
      input.venteFaisselles * prices.faisselles +
      input.venteTomes * prices.tomes,
  );
}

/* ------------------------------------------------------------------ */
/*  Clients professionnels                                             */
/* ------------------------------------------------------------------ */

export async function listClientsPros(): Promise<ClientPro[]> {
  const db = await getDb();
  const res = await db.execute('SELECT * FROM clients_pros ORDER BY nom_societe, id');
  return (res.rows as Row[]).map(rowToClientPro);
}

export async function getClientProById(id: number): Promise<ClientPro | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const db = await getDb();
  const res = await db.execute({ sql: 'SELECT * FROM clients_pros WHERE id = ?', args: [id] });
  const row = res.rows[0] as Row | undefined;
  return row ? rowToClientPro(row) : null;
}

export type ClientProInput = {
  id?: unknown;
  nomSociete?: unknown;
  email?: unknown;
  prixBrousse?: unknown;
  prixFromage?: unknown;
  prixFaisselle?: unknown;
  prixTome?: unknown;
};

function sanitizeClientPro(input: ClientProInput): Omit<ClientPro, 'id' | 'updatedAt'> | null {
  const nomSociete = typeof input.nomSociete === 'string' ? input.nomSociete.trim().slice(0, 120) : '';
  if (!nomSociete) return null;
  const email = typeof input.email === 'string' ? input.email.trim().slice(0, 200) : '';
  return {
    nomSociete,
    email,
    prixBrousse: clampPrice(input.prixBrousse ?? 0),
    prixFromage: clampPrice(input.prixFromage ?? 0),
    prixFaisselle: clampPrice(input.prixFaisselle ?? 0),
    prixTome: clampPrice(input.prixTome ?? 0),
  };
}

export async function saveClientPro(input: ClientProInput): Promise<ClientPro> {
  const db = await getDb();
  const clean = sanitizeClientPro(input);
  if (!clean) throw new Error('Client pro invalide : nom de société requis.');
  const now = new Date().toISOString();
  const id = Number(input.id ?? 0);
  if (Number.isInteger(id) && id > 0) {
    await db.execute({
      sql: `UPDATE clients_pros
            SET nom_societe = ?, email = ?, prix_brousse = ?, prix_fromage = ?, prix_faisselle = ?, prix_tome = ?, updated_at = ?
            WHERE id = ?`,
      args: [clean.nomSociete, clean.email, clean.prixBrousse, clean.prixFromage, clean.prixFaisselle, clean.prixTome, now, id],
    });
    return { id, ...clean, updatedAt: now };
  }
  const res = await db.execute({
    sql: `INSERT INTO clients_pros (nom_societe, email, prix_brousse, prix_fromage, prix_faisselle, prix_tome, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [clean.nomSociete, clean.email, clean.prixBrousse, clean.prixFromage, clean.prixFaisselle, clean.prixTome, now, now],
  });
  return { id: Number(res.lastInsertRowid ?? 0), ...clean, updatedAt: now };
}

export async function deleteClientPro(id: number): Promise<boolean> {
  if (!Number.isInteger(id) || id <= 0) return false;
  const db = await getDb();
  const res = await db.execute({ sql: 'DELETE FROM clients_pros WHERE id = ?', args: [id] });
  return num(res.rowsAffected) > 0;
}

/* ------------------------------------------------------------------ */
/*  Agrégats mensuels / annuels                                        */
/* ------------------------------------------------------------------ */

function monthFrom(
  year: number,
  month: number,
  byDate: Map<string, DayEntry>,
  salesByDate: Map<string, SaleEntry[]>,
  stockDebut: Stock,
): MonthData {
  const dim = daysInMonth(year, month);
  const days: DayComputed[] = [];
  const negativeDays: string[] = [];
  let stock: Stock = { ...stockDebut };

  for (let d = 1; d <= dim; d += 1) {
    const iso = isoFromParts(year, month, d);
    const entry = byDate.get(iso) ?? null;
    const daySales = salesByDate.get(iso) ?? [];
    const before: Stock = { ...stock };
    if (entry) stock = addStock(stock, mouvements(entry));
    if (daySales.length > 0) {
      stock = addStock(stock, salesStockDelta(daySales));
    } else {
      stock = addStock(stock, legacyDaySalesDelta(entry));
    }
    const computed = buildComputed(iso, entry, before, { ...stock }, daySales);
    if (computed.negative) negativeDays.push(iso);
    days.push(computed);
  }

  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
  const monthSalesByDate = new Map<string, SaleEntry[]>();
  for (const [date, list] of salesByDate) {
    if (date.startsWith(monthPrefix)) monthSalesByDate.set(date, list);
  }

  return {
    year,
    month,
    days,
    totals: aggregate(days.map((d) => d.entry), monthSalesByDate),
    stockDebut,
    stockFin: stock,
    negativeDays,
  };
}

function groupSalesByDate(sales: SaleEntry[]): Map<string, SaleEntry[]> {
  const map = new Map<string, SaleEntry[]>();
  for (const s of sales) {
    const list = map.get(s.date);
    if (list) list.push(s);
    else map.set(s.date, [s]);
  }
  return map;
}

export async function getMonthData(year: number, month: number): Promise<MonthData> {
  const start = monthStartISO(year, month);
  const end = monthEndISO(year, month);
  const [entries, sales, stockDebut] = await Promise.all([
    getDaysInRange(start, end),
    getSalesInRange(start, end),
    getStockBefore(start),
  ]);
  const byDate = new Map(entries.map((e) => [e.date, e]));
  return monthFrom(year, month, byDate, groupSalesByDate(sales), stockDebut);
}

export async function getYearData(year: number): Promise<YearData> {
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const [entries, sales, stockDebut] = await Promise.all([
    getDaysInRange(start, end),
    getSalesInRange(start, end),
    getStockBefore(start),
  ]);
  const byDate = new Map(entries.map((e) => [e.date, e]));
  const salesByDate = groupSalesByDate(sales);
  let stock = { ...stockDebut };
  const months: MonthData[] = [];
  for (let m = 1; m <= 12; m += 1) {
    const md = monthFrom(year, m, byDate, salesByDate, stock);
    stock = md.stockFin;
    months.push(md);
  }
  return { year, months, totals: aggregate(entries, salesByDate), stockDebut, stockFin: stock };
}

export async function getAvailableYears(): Promise<number[]> {
  const db = await getDb();
  const res = await db.execute(
    'SELECT DISTINCT substr(date, 1, 4) AS y FROM jours ORDER BY y',
  );
  const years = new Set<number>(
    (res.rows as Row[]).map((r) => Number(r.y)).filter((y) => Number.isFinite(y)),
  );
  const s = await readSettings(db);
  years.add(Number(s.openingDate.slice(0, 4)));
  years.add(Number(todayISO().slice(0, 4)));
  return [...years].sort((a, b) => a - b);
}

export async function getYearEntries(year: number): Promise<DayEntry[]> {
  return getDaysInRange(`${year}-01-01`, `${year}-12-31`);
}

/* ------------------------------------------------------------------ */
/*  Sauvegarde / restauration                                          */
/*                                                                     */
/*  Format JSON portable : fonctionne aussi bien avec Turso qu'avec    */
/*  une base locale, et reste lisible par un humain.                   */
/* ------------------------------------------------------------------ */

export type BackupPayload = {
  application: 'fromagerie-caprine';
  version: number;
  exportedAt: string;
  database: 'turso' | 'local';
  settings: Settings;
  days: DayEntry[];
  sales: SaleEntry[];
  inventories?: InventoryEntry[];
  clientsPros?: ClientPro[];
};

export function backupFilename(): string {
  return `fromagerie-sauvegarde-${todayISO()}.json`;
}

export async function backupPayload(): Promise<BackupPayload> {
  const db = await getDb();
  const [settings, res, salesRes, invRes, clientsRes] = await Promise.all([
    readSettings(db),
    db.execute('SELECT * FROM jours ORDER BY date'),
    db.execute('SELECT * FROM ventes ORDER BY date, id'),
    db.execute('SELECT * FROM inventaires ORDER BY date'),
    db.execute('SELECT * FROM clients_pros ORDER BY nom_societe, id'),
  ]);
  const sales = await attachSaleLines(db, (salesRes.rows as Row[]).map(rowToSale));
  return {
    application: 'fromagerie-caprine',
    version: 6,
    exportedAt: new Date().toISOString(),
    database: isRemoteDatabase ? 'turso' : 'local',
    settings,
    days: (res.rows as Row[]).map(rowToEntry),
    sales,
    inventories: (invRes.rows as Row[]).map(rowToInventory),
    clientsPros: (clientsRes.rows as Row[]).map(rowToClientPro),
  };
}

export async function backupJson(): Promise<string> {
  return JSON.stringify(await backupPayload(), null, 2);
}

/** Ancien export JSON : même contenu que la sauvegarde. */
export async function exportJson(): Promise<string> {
  return backupJson();
}

export type RestoreResult = { days: number; sales: number; inventories: number; settings: Settings };

/**
 * Remplace l'intégralité des données par le contenu d'une sauvegarde JSON.
 * Accepte les formats de sauvegarde version 1-6.
 * Les ventes/inventaires ne sont remplacés que si la sauvegarde en contient :
 * restaurer une ancienne sauvegarde ne détruit donc pas ces données actuelles.
 */
export async function restorePayload(input: unknown): Promise<RestoreResult> {
  if (!input || typeof input !== 'object') {
    throw new Error('Sauvegarde illisible : objet JSON attendu.');
  }
  const data = input as {
    application?: string;
    days?: unknown;
    sales?: unknown;
    inventories?: unknown;
    settings?: Partial<Settings>;
  };
  if (data.application && data.application !== 'fromagerie-caprine') {
    throw new Error('Ce fichier ne provient pas de cette application.');
  }
  if (!Array.isArray(data.days)) {
    throw new Error('Sauvegarde invalide : la liste « days » est absente.');
  }

  const entries = new Map<string, DayEntry>();
  for (const raw of data.days) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<DayEntry>;
    const date = String(item.date ?? '');
    if (!DATE_RE.test(date)) continue;
    entries.set(date, sanitizeEntry(date, item));
  }
  if (entries.size === 0) {
    throw new Error('Sauvegarde vide : aucune journée valide.');
  }

  const hasSales = Array.isArray(data.sales);
  const sales: SaleEntry[] = [];
  if (hasSales) {
    for (const raw of data.sales as unknown[]) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Partial<SaleEntry>;
      const clean = sanitizeSale(item);
      if (!clean) continue;
      sales.push({ id: 0, ...clean });
    }
  }

  const hasInventories = Array.isArray(data.inventories);
  const inventories: InventoryEntry[] = [];
  if (hasInventories) {
    for (const raw of data.inventories as unknown[]) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as { date?: unknown; stock?: Partial<Stock>; note?: unknown };
      const clean = sanitizeInventory(item);
      if (!clean) continue;
      inventories.push(clean);
    }
  }

  const db = await getDb();
  const current = await readSettings(db);
  const inputSettings = data.settings ?? {};
  const openingDate = DATE_RE.test(String(inputSettings.openingDate ?? ''))
    ? String(inputSettings.openingDate)
    : current.openingDate;
  const stock: Stock = {
    brousses: clampQty(inputSettings.openingStock?.brousses ?? current.openingStock.brousses),
    fromages: clampQty(inputSettings.openingStock?.fromages ?? current.openingStock.fromages),
    faisselles: clampQty(inputSettings.openingStock?.faisselles ?? current.openingStock.faisselles),
    tomes: clampQty(inputSettings.openingStock?.tomes ?? current.openingStock.tomes),
  };
  const prixStandard: PriceGrid = {
    brousses: clampPrice(inputSettings.prixStandard?.brousses ?? current.prixStandard.brousses),
    fromages: clampPrice(inputSettings.prixStandard?.fromages ?? current.prixStandard.fromages),
    faisselles: clampPrice(inputSettings.prixStandard?.faisselles ?? current.prixStandard.faisselles),
    tomes: clampPrice(inputSettings.prixStandard?.tomes ?? current.prixStandard.tomes),
  };
  const numeroLot =
    typeof inputSettings.numeroLot === 'string' && inputSettings.numeroLot.trim()
      ? inputSettings.numeroLot.trim().slice(0, 40)
      : current.numeroLot || defaultLotNumber(openingDate);
  const farmName =
    typeof inputSettings.farmName === 'string' && inputSettings.farmName.trim()
      ? inputSettings.farmName.trim().slice(0, 80)
      : current.farmName;
  const tagline =
    typeof inputSettings.tagline === 'string'
      ? inputSettings.tagline.trim().slice(0, 120)
      : current.tagline;
  const siret =
    typeof (inputSettings as any).siret === 'string'
      ? String((inputSettings as any).siret).trim().slice(0, 40)
      : current.siret;
  const adresse =
    typeof (inputSettings as any).adresse === 'string'
      ? String((inputSettings as any).adresse).trim().slice(0, 200)
      : current.adresse;
  const tvaMention =
    typeof (inputSettings as any).tvaMention === 'string'
      ? String((inputSettings as any).tvaMention).trim().slice(0, 200)
      : current.tvaMention;

  const hasClientsPros = Array.isArray((data as { clientsPros?: unknown }).clientsPros);
  const statements: InStatement[] = [
    { sql: 'DELETE FROM vente_lignes' },
    { sql: 'DELETE FROM jours' },
    { sql: 'DELETE FROM reglages' },
    setting('farm_name', farmName),
    setting('tagline', tagline),
    setting('siret', siret),
    setting('adresse', adresse),
    setting('tva_mention', tvaMention),
    setting('prix_brousse', String(prixStandard.brousses)),
    setting('prix_fromage', String(prixStandard.fromages)),
    setting('prix_faisselle', String(prixStandard.faisselles)),
    setting('prix_tome', String(prixStandard.tomes)),
    setting('numero_lot', numeroLot),
    ...openingStatements(openingDate, stock),
  ];
  if (hasSales) statements.push({ sql: 'DELETE FROM ventes' });
  if (hasInventories) statements.push({ sql: 'DELETE FROM inventaires' });
  if (hasClientsPros) statements.push({ sql: 'DELETE FROM clients_pros' });
  const clientsPros: ClientPro[] = [];
  if (hasClientsPros) {
    for (const raw of (data as { clientsPros?: unknown[] }).clientsPros ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      const clean = sanitizeClientPro(raw as ClientProInput);
      if (!clean) continue;
      clientsPros.push({ id: 0, ...clean });
    }
  }

  for (const entry of entries.values()) statements.push(entryStatement(entry));
  for (const inv of inventories) statements.push(inventoryStatement(inv));
  if (hasClientsPros) {
    for (const c of clientsPros) {
      const now = new Date().toISOString();
      statements.push({
        sql: `INSERT INTO clients_pros (nom_societe, email, prix_brousse, prix_fromage, prix_faisselle, prix_tome, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [c.nomSociete, c.email, c.prixBrousse, c.prixFromage, c.prixFaisselle, c.prixTome, now, now],
      });
    }
  }

  // Transaction unique : soit tout est restauré, soit rien ne change.
  const tx = await db.transaction('write');
  try {
    await tx.batch(statements);
    if (hasSales) {
      for (const sale of sales) {
        const now = new Date().toISOString();
        const res = await tx.execute(saleInsertStatement(sale, now));
        const venteId = Number(res.lastInsertRowid ?? 0);
        for (const l of sale.lignes ?? []) {
          const cleanLine = sanitizeSaleLine(l);
          if (!cleanLine) continue;
          await tx.execute(saleLineInsertStatement({ venteId, ...cleanLine }, now));
        }
      }
    }
    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }

  return {
    days: entries.size,
    sales: sales.length,
    inventories: inventories.length,
    settings: { farmName, tagline, openingDate, openingStock: stock, prixStandard, numeroLot, siret, adresse, tvaMention },
  };
}

export async function resetDemoData(): Promise<void> {
  const db = await getDb();
  const today = todayISO();
  const openingDate = demoStartISO(today);
  const statements: InStatement[] = [
    { sql: 'DELETE FROM vente_lignes' },
    { sql: 'DELETE FROM jours' },
    { sql: 'DELETE FROM reglages' },
    { sql: 'DELETE FROM ventes' },
    { sql: 'DELETE FROM inventaires' },
    { sql: 'DELETE FROM clients_pros' },
    setting('farm_name', 'Fromagerie Caprine'),
    setting('tagline', 'Élevage & transformation fromagère'),
    setting('siret', ''),
    setting('adresse', ''),
    setting('tva_mention', 'TVA non applicable, art. 293 B du CGI'),
    setting('prix_brousse', '0'),
    setting('prix_fromage', '0'),
    setting('prix_faisselle', '0'),
    setting('prix_tome', '0'),
    setting('numero_lot', defaultLotNumber(today)),
    ...openingStatements(openingDate, DEMO_OPENING_STOCK),
  ];
  for (const day of generateDemoDays(today)) statements.push(entryStatement(day));
  await db.batch(statements, 'write');
}

export async function clearAllData(): Promise<void> {
  const db = await getDb();
  const statements: InStatement[] = [
    { sql: 'DELETE FROM vente_lignes' },
    { sql: 'DELETE FROM jours' },
    { sql: 'DELETE FROM ventes' },
    { sql: 'DELETE FROM inventaires' },
    { sql: 'DELETE FROM clients_pros' },
    setting('numero_lot', defaultLotNumber(todayISO())),
    ...openingStatements(todayISO(), emptyStock()),
  ];
  await db.batch(statements, 'write');
}

/* ------------------------------------------------------------------ */
/*  Traçabilité lots / stock restant par lot                           */
/* ------------------------------------------------------------------ */

export type LotStock = {
  numeroLot: string;
  date: string | null; // YYYY-MM-DD si déductible
  restants: Stock;
};

const n = (v: unknown): number => { const x = typeof v === 'number' ? v : Number(v); return Number.isFinite(x) ? x : 0; };

function lotDateFromNumber(numeroLot: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(numeroLot.trim());
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

export async function listLotStockRemaining(): Promise<LotStock[]> {
  const db = await getDb();
  const [prodRes, lineRes, saleRes] = await Promise.all([
    db.execute(`
      SELECT numero_lot,
             SUM(nb_brousses - CASE WHEN deduire_pertes <> 0 THEN perte_brousses ELSE 0 END) AS brousses,
             SUM(nb_fromages - CASE WHEN deduire_pertes <> 0 THEN perte_fromages ELSE 0 END) AS fromages,
             SUM(nb_faisselles) AS faisselles,
             SUM(nb_tomes - CASE WHEN deduire_pertes <> 0 THEN perte_tomes ELSE 0 END) AS tomes
      FROM jours
      WHERE numero_lot IS NOT NULL AND numero_lot <> ''
      GROUP BY numero_lot
    `),
    db.execute(`
      SELECT numero_lot, produit, SUM(quantite) AS quantite
      FROM vente_lignes
      WHERE numero_lot IS NOT NULL AND numero_lot <> ''
      GROUP BY numero_lot, produit
    `),
    db.execute(`
      SELECT s.id, s.date,
             s.vente_brousses, s.vente_fromages, s.vente_faisselles, s.vente_tomes,
             s.conso_brousses, s.conso_fromages, s.conso_faisselles, s.conso_tomes
      FROM ventes s
      WHERE NOT EXISTS (SELECT 1 FROM vente_lignes l WHERE l.vente_id = s.id)
      ORDER BY s.date, s.id
    `),
  ]);

  const byLot = new Map<string, LotStock>();
  const ensure = (lot: string) => {
    const key = lot.trim();
    if (!key) return null;
    const existing = byLot.get(key);
    if (existing) return existing;
    const created: LotStock = { numeroLot: key, date: lotDateFromNumber(key), restants: emptyStock() };
    byLot.set(key, created);
    return created;
  };

  for (const row of prodRes.rows as Array<Record<string, unknown>>) {
    const lot = typeof row.numero_lot === 'string' ? row.numero_lot : '';
    const entry = ensure(lot);
    if (!entry) continue;
    entry.restants.brousses += n(row.brousses);
    entry.restants.fromages += n(row.fromages);
    entry.restants.faisselles += n(row.faisselles);
    entry.restants.tomes += n(row.tomes);
  }

  for (const row of lineRes.rows as Array<Record<string, unknown>>) {
    const lot = typeof row.numero_lot === 'string' ? row.numero_lot : '';
    const produit = String(row.produit ?? '') as Product;
    const entry = ensure(lot);
    if (!entry || !PRODUCTS.includes(produit)) continue;
    entry.restants[produit] -= n(row.quantite);
  }

  // Fallback legacy: ventes sans lignes attribuées FIFO sur lots les plus anciens.
  const fifoLots = [...byLot.values()].sort((a, b) => {
    const da = a.date ?? '9999-99-99';
    const dbd = b.date ?? '9999-99-99';
    return da.localeCompare(dbd) || a.numeroLot.localeCompare(b.numeroLot);
  });
  const allocLegacy = (product: Product, qty: number) => {
    let remaining = qty;
    for (const lot of fifoLots) {
      if (remaining <= 0.0001) break;
      const avail = Math.max(0, lot.restants[product]);
      if (avail <= 0) continue;
      const take = Math.min(avail, remaining);
      lot.restants[product] -= take;
      remaining -= take;
    }
  };
  for (const row of saleRes.rows as Array<Record<string, unknown>>) {
    allocLegacy('brousses', n(row.vente_brousses) + n(row.conso_brousses));
    allocLegacy('fromages', n(row.vente_fromages) + n(row.conso_fromages));
    allocLegacy('faisselles', n(row.vente_faisselles) + n(row.conso_faisselles));
    allocLegacy('tomes', n(row.vente_tomes) + n(row.conso_tomes));
  }

  for (const lot of byLot.values()) {
    for (const p of PRODUCTS) lot.restants[p] = round2(lot.restants[p]);
  }

  return [...byLot.values()]
    .filter((l) => PRODUCTS.some((p) => l.restants[p] > 0.0001))
    .sort((a, b) => {
      const da = a.date ?? '9999-99-99';
      const dbd = b.date ?? '9999-99-99';
      return da.localeCompare(dbd) || a.numeroLot.localeCompare(b.numeroLot);
    });
}

/* ------------------------------------------------------------------ */
/*  Divers                                                             */
/* ------------------------------------------------------------------ */

export type Stats = {
  days: number;
  firstDate: string | null;
  lastDate: string | null;
  sizeBytes: number;
  storage: 'turso' | 'local';
  databaseLabel: string;
};

export async function getStats(): Promise<Stats> {
  const db = await getDb();
  const res = await db.execute(
    'SELECT COUNT(*) AS n, MIN(date) AS first, MAX(date) AS last FROM jours',
  );
  const row = (res.rows[0] ?? {}) as Row;
  let sizeBytes = 0;
  if (dbPath) {
    try {
      sizeBytes = fs.statSync(dbPath).size;
    } catch {
      /* fichier absent */
    }
  }
  return {
    days: num(row.n),
    firstDate: typeof row.first === 'string' ? row.first : null,
    lastDate: typeof row.last === 'string' ? row.last : null,
    sizeBytes,
    storage: isRemoteDatabase ? 'turso' : 'local',
    databaseLabel: databaseLabel(),
  };
}

export async function getMonthDailyTotals(year: number, month: number) {
  return (await getMonthData(year, month)).days.filter((d) => d.entry && !isDayEmpty(d.entry));
}

export async function getDaysWithLosses(year: number): Promise<DayEntry[]> {
  const db = await getDb();
  const res = await db.execute({
    sql: `SELECT * FROM jours
       WHERE date >= ? AND date <= ?
         AND (perte_brousses > 0 OR perte_fromages > 0 OR perte_tomes > 0 OR perte_lait > 0)
       ORDER BY date`,
    args: [`${year}-01-01`, `${year}-12-31`],
  });
  return (res.rows as Row[]).map(rowToEntry);
}

export async function getPiecesSoldInRange(from: string, to: string): Promise<number> {
  const db = await getDb();
  const [salesRes, legacyRes] = await Promise.all([
    db.execute({
      sql: `SELECT COALESCE(SUM(vente_brousses + vente_fromages + vente_faisselles + vente_tomes), 0) AS pieces
            FROM ventes
            WHERE date >= ? AND date <= ?`,
      args: [from, to],
    }),
    db.execute({
      sql: `SELECT COALESCE(SUM(j.vente_brousses + j.vente_fromages + j.vente_faisselles + j.vente_tomes), 0) AS pieces
            FROM jours j
            WHERE j.date >= ? AND j.date <= ?
              AND NOT EXISTS (
                SELECT 1 FROM ventes v
                WHERE v.date = j.date
                  AND (v.vente_brousses + v.vente_fromages + v.vente_faisselles + v.vente_tomes
                     + v.conso_brousses + v.conso_fromages + v.conso_faisselles + v.conso_tomes) > 0
              )`,
      args: [from, to],
    }),
  ]);
  return num((salesRes.rows[0] as Row | undefined)?.pieces) + num((legacyRes.rows[0] as Row | undefined)?.pieces);
}

export type { Client };
