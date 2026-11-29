import 'server-only';
import path from 'node:path';

import { createClient, type Client, type InStatement } from '@libsql/client';

import type {
  ClientPro,
  ClientType,
  DayEntry,
  InventoryEntry,
  PaymentMethod,
  PriceGrid,
  Product,
  SaleEntry,
  SaleLine,
  SaleMovementType,
  Settings,
  Stock,
} from './types';
import { DEMO_OPENING_STOCK, demoStartISO, generateDemoDays } from './seed';
import { todayISO } from './format';

/* ------------------------------------------------------------------ */
/*  Connexion libSQL                                                   */
/*                                                                     */
/*  • En ligne (Vercel, Render…) : Turso                              */
/*      TURSO_DATABASE_URL=libsql://<base>-<org>.turso.io              */
/*      TURSO_AUTH_TOKEN=<jeton>                                       */
/*  • En local (développement) : fichier SQLite via libSQL             */
/*      data/fromagerie.db                                             */
/* ------------------------------------------------------------------ */

const DATA_DIR = process.env.FROMAGERIE_DATA_DIR || path.join(process.cwd(), 'data');
const LOCAL_DB = process.env.FROMAGERIE_DB || path.join(DATA_DIR, 'fromagerie.db');
const REMOTE_URL = (process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL || '').trim();
const AUTH_TOKEN = (process.env.TURSO_AUTH_TOKEN || '').trim();

export const isRemoteDatabase = REMOTE_URL.length > 0;
export const databaseUrl = isRemoteDatabase ? REMOTE_URL : `file:${LOCAL_DB}`;
/** Chemin du fichier local (null si la base est distante). */
export const dbPath = isRemoteDatabase ? null : LOCAL_DB;

export function databaseLabel(): string {
  if (!isRemoteDatabase) return `data/fromagerie.db (local)`;
  try {
    const host = new URL(REMOTE_URL).host;
    return host ? `Turso · ${host}` : 'Turso (base libSQL distante)';
  } catch {
    return 'Turso (base distante)';
  }
}

type DbGlobal = typeof globalThis & {
  __fromagerieClient?: Client;
  __fromagerieReady?: Promise<void>;
};

const g = globalThis as DbGlobal;

function client(): Client {
  if (!g.__fromagerieClient) {
    g.__fromagerieClient = createClient({
      url: databaseUrl,
      authToken: isRemoteDatabase && AUTH_TOKEN ? AUTH_TOKEN : undefined,
    });
  }
  return g.__fromagerieClient;
}

/* ------------------------------------------------------------------ */
/*  Schéma                                                             */
/* ------------------------------------------------------------------ */

const DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS jours (
    date             TEXT PRIMARY KEY,
    lait_brousses    REAL NOT NULL DEFAULT 0,
    lait_fromages    REAL NOT NULL DEFAULT 0,
    lait_tomes       REAL NOT NULL DEFAULT 0,
    nb_brousses      REAL NOT NULL DEFAULT 0,
    nb_fromages      REAL NOT NULL DEFAULT 0,
    nb_faisselles    REAL NOT NULL DEFAULT 0,
    nb_tomes         REAL NOT NULL DEFAULT 0,
    vente_brousses   REAL NOT NULL DEFAULT 0,
    vente_fromages   REAL NOT NULL DEFAULT 0,
    vente_faisselles REAL NOT NULL DEFAULT 0,
    vente_tomes      REAL NOT NULL DEFAULT 0,
    conso_brousses   REAL NOT NULL DEFAULT 0,
    conso_fromages   REAL NOT NULL DEFAULT 0,
    conso_faisselles REAL NOT NULL DEFAULT 0,
    conso_tomes      REAL NOT NULL DEFAULT 0,
    perte_brousses   REAL NOT NULL DEFAULT 0,
    perte_fromages   REAL NOT NULL DEFAULT 0,
    perte_tomes      REAL NOT NULL DEFAULT 0,
    perte_lait       REAL NOT NULL DEFAULT 0,
    deduire_pertes   INTEGER NOT NULL DEFAULT 1,
    note             TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS reglages (
    cle    TEXT PRIMARY KEY,
    valeur TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ventes (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    date             TEXT NOT NULL,
    montant          REAL NOT NULL DEFAULT 0,
    moyen            TEXT NOT NULL DEFAULT 'especes',
    note             TEXT NOT NULL DEFAULT '',
    client_type      TEXT NOT NULL DEFAULT 'particulier',
    client_pro_id    INTEGER,
    client_nom       TEXT NOT NULL DEFAULT '',
    vente_brousses   REAL NOT NULL DEFAULT 0,
    vente_fromages   REAL NOT NULL DEFAULT 0,
    vente_faisselles REAL NOT NULL DEFAULT 0,
    vente_tomes      REAL NOT NULL DEFAULT 0,
    conso_brousses   REAL NOT NULL DEFAULT 0,
    conso_fromages   REAL NOT NULL DEFAULT 0,
    conso_faisselles REAL NOT NULL DEFAULT 0,
    conso_tomes      REAL NOT NULL DEFAULT 0,
    reglee           INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS clients_pros (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    nom_societe    TEXT NOT NULL,
    email          TEXT NOT NULL DEFAULT '',
    prix_brousse   REAL NOT NULL DEFAULT 0,
    prix_fromage   REAL NOT NULL DEFAULT 0,
    prix_faisselle REAL NOT NULL DEFAULT 0,
    prix_tome      REAL NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS inventaires (
    date         TEXT PRIMARY KEY,
    brousses     REAL NOT NULL DEFAULT 0,
    fromages     REAL NOT NULL DEFAULT 0,
    faisselles   REAL NOT NULL DEFAULT 0,
    tomes        REAL NOT NULL DEFAULT 0,
    note         TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vente_lignes (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    vente_id       INTEGER NOT NULL,
    type_mouvement TEXT NOT NULL DEFAULT 'vente',
    produit        TEXT NOT NULL,
    quantite       REAL NOT NULL DEFAULT 0,
    prix_unitaire  REAL NOT NULL DEFAULT 0,
    numero_lot     TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    FOREIGN KEY (vente_id) REFERENCES ventes(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_jours_date ON jours(date)`,
  `CREATE INDEX IF NOT EXISTS idx_ventes_date ON ventes(date)`,
  `CREATE INDEX IF NOT EXISTS idx_inventaires_date ON inventaires(date)`,
  `CREATE INDEX IF NOT EXISTS idx_clients_pros_nom ON clients_pros(nom_societe)`,
  `CREATE INDEX IF NOT EXISTS idx_vente_lignes_vente ON vente_lignes(vente_id)`,
  `CREATE INDEX IF NOT EXISTS idx_vente_lignes_lot ON vente_lignes(numero_lot)`,
];

/* ------------------------------------------------------------------ */
/*  Conversions ligne SQLite <-> objet métier                          */
/* ------------------------------------------------------------------ */

type Row = Record<string, unknown>;

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function rowToEntry(row: Row): DayEntry {
  return {
    date: String(row.date),
    laitBrousses: num(row.lait_brousses),
    laitFromages: num(row.lait_fromages),
    laitTomes: num(row.lait_tomes),
    nbBrousses: num(row.nb_brousses),
    nbFromages: num(row.nb_fromages),
    nbFaisselles: num(row.nb_faisselles),
    nbTomes: num(row.nb_tomes),
    venteBrousses: num(row.vente_brousses),
    venteFromages: num(row.vente_fromages),
    venteFaisselles: num(row.vente_faisselles),
    venteTomes: num(row.vente_tomes),
    consoBrousses: num(row.conso_brousses),
    consoFromages: num(row.conso_fromages),
    consoFaisselles: num(row.conso_faisselles),
    consoTomes: num(row.conso_tomes),
    perteBrousses: num(row.perte_brousses),
    perteFromages: num(row.perte_fromages),
    perteTomes: num(row.perte_tomes),
    perteLait: num(row.perte_lait),
    deduirePertes: num(row.deduire_pertes) !== 0,
    note: typeof row.note === 'string' ? row.note : '',
    numeroLot: typeof row.numero_lot === 'string' ? row.numero_lot : '',
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}

/* Colonnes métier d'une journée, dans l'ordre des valeurs de `entryArgs`. */
const DAY_COLUMNS = [
  'lait_brousses',
  'lait_fromages',
  'lait_tomes',
  'nb_brousses',
  'nb_fromages',
  'nb_faisselles',
  'nb_tomes',
  'vente_brousses',
  'vente_fromages',
  'vente_faisselles',
  'vente_tomes',
  'conso_brousses',
  'conso_fromages',
  'conso_faisselles',
  'conso_tomes',
  'perte_brousses',
  'perte_fromages',
  'perte_tomes',
  'perte_lait',
  'deduire_pertes',
  'note',
  'numero_lot',
] as const;

async function ensureColumn(client: Client, table: string, column: string, ddl: string): Promise<void> {
  try {
    const info = await client.execute(`PRAGMA table_info(${table})`);
    const exists = (info.rows as Row[]).some((r) => String(r.name) === column);
    if (!exists) await client.execute(ddl);
  } catch (err) {
    console.error(`Migration ${table}.${column}`, err);
  }
}

async function ensureMigrations(client: Client): Promise<void> {
  const alters = [
    ['jours', 'numero_lot', "ALTER TABLE jours ADD COLUMN numero_lot TEXT NOT NULL DEFAULT ''"],
    ['ventes', 'client_type', "ALTER TABLE ventes ADD COLUMN client_type TEXT NOT NULL DEFAULT 'particulier'"],
    ['ventes', 'client_pro_id', 'ALTER TABLE ventes ADD COLUMN client_pro_id INTEGER'],
    ['ventes', 'client_nom', "ALTER TABLE ventes ADD COLUMN client_nom TEXT NOT NULL DEFAULT ''"],
    ['ventes', 'vente_brousses', 'ALTER TABLE ventes ADD COLUMN vente_brousses REAL NOT NULL DEFAULT 0'],
    ['ventes', 'vente_fromages', 'ALTER TABLE ventes ADD COLUMN vente_fromages REAL NOT NULL DEFAULT 0'],
    ['ventes', 'vente_faisselles', 'ALTER TABLE ventes ADD COLUMN vente_faisselles REAL NOT NULL DEFAULT 0'],
    ['ventes', 'vente_tomes', 'ALTER TABLE ventes ADD COLUMN vente_tomes REAL NOT NULL DEFAULT 0'],
    ['ventes', 'conso_brousses', 'ALTER TABLE ventes ADD COLUMN conso_brousses REAL NOT NULL DEFAULT 0'],
    ['ventes', 'conso_fromages', 'ALTER TABLE ventes ADD COLUMN conso_fromages REAL NOT NULL DEFAULT 0'],
    ['ventes', 'conso_faisselles', 'ALTER TABLE ventes ADD COLUMN conso_faisselles REAL NOT NULL DEFAULT 0'],
    ['ventes', 'conso_tomes', 'ALTER TABLE ventes ADD COLUMN conso_tomes REAL NOT NULL DEFAULT 0'],
    ['ventes', 'reglee', 'ALTER TABLE ventes ADD COLUMN reglee INTEGER NOT NULL DEFAULT 1'],
    ['ventes', 'numero_facture', 'ALTER TABLE ventes ADD COLUMN numero_facture TEXT'],
    ['ventes', 'facture_envoyee_at', 'ALTER TABLE ventes ADD COLUMN facture_envoyee_at TEXT'],
  ] as const;
  for (const [table, column, ddl] of alters) {
    await ensureColumn(client, table, column, ddl);
  }
  try {
    await client.execute('CREATE INDEX IF NOT EXISTS idx_ventes_client_pro ON ventes(client_pro_id)');
  } catch (err) {
    console.error('Migration index idx_ventes_client_pro', err);
  }
  try {
    await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_ventes_numero_facture ON ventes(numero_facture) WHERE numero_facture IS NOT NULL');
  } catch (err) {
    console.error('Migration index idx_ventes_numero_facture', err);
  }
  // Backfill numero_lot from date for existing rows
  try {
    await client.execute(
      "UPDATE jours SET numero_lot = substr(date,9,2) || '/' || substr(date,6,2) || '/' || substr(date,1,4) WHERE numero_lot IS NULL OR numero_lot = ''",
    );
  } catch (err) {
    console.error('Migration backfill numero_lot', err);
  }
}

export function rowToClientPro(row: Row): ClientPro {
  return {
    id: num(row.id),
    nomSociete: typeof row.nom_societe === 'string' ? row.nom_societe : '',
    email: typeof row.email === 'string' ? row.email : '',
    prixBrousse: num(row.prix_brousse),
    prixFromage: num(row.prix_fromage),
    prixFaisselle: num(row.prix_faisselle),
    prixTome: num(row.prix_tome),
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}

const DAY_INSERT = `INSERT INTO jours (date, ${DAY_COLUMNS.join(', ')}, created_at, updated_at)
VALUES (?, ${DAY_COLUMNS.map(() => '?').join(', ')}, ?, ?)`;

const UPSERT = `${DAY_INSERT}
ON CONFLICT(date) DO UPDATE SET
  ${DAY_COLUMNS.map((column) => `${column} = excluded.${column}`).join(',\n  ')},
  updated_at = excluded.updated_at`;

/** Création seule : n'écrase jamais une journée enregistrée entre-temps par quelqu'un d'autre. */
const INSERT_IF_ABSENT = `${DAY_INSERT}
ON CONFLICT(date) DO NOTHING`;

/** Mise à jour conditionnelle : seulement si la journée n'a pas changé depuis la lecture. */
const UPDATE_IF_UNCHANGED = `UPDATE jours SET
  ${DAY_COLUMNS.map((column) => `${column} = ?`).join(',\n  ')},
  updated_at = ?
WHERE date = ? AND updated_at = ?`;

function entryArgs(e: DayEntry): Array<string | number> {
  return [
    e.laitBrousses,
    e.laitFromages,
    e.laitTomes,
    e.nbBrousses,
    e.nbFromages,
    e.nbFaisselles,
    e.nbTomes,
    e.venteBrousses,
    e.venteFromages,
    e.venteFaisselles,
    e.venteTomes,
    e.consoBrousses,
    e.consoFromages,
    e.consoFaisselles,
    e.consoTomes,
    e.perteBrousses,
    e.perteFromages,
    e.perteTomes,
    e.perteLait,
    e.deduirePertes ? 1 : 0,
    e.note ?? '',
    e.numeroLot ?? '',
  ];
}

export function entryStatement(e: DayEntry, now = new Date().toISOString()): InStatement {
  return { sql: UPSERT, args: [e.date, ...entryArgs(e), now, now] };
}

export function insertIfAbsentStatement(
  e: DayEntry,
  now = new Date().toISOString(),
): InStatement {
  return { sql: INSERT_IF_ABSENT, args: [e.date, ...entryArgs(e), now, now] };
}

export function updateIfUnchangedStatement(
  e: DayEntry,
  expectedUpdatedAt: string,
  now = new Date().toISOString(),
): InStatement {
  return {
    sql: UPDATE_IF_UNCHANGED,
    args: [...entryArgs(e), now, e.date, expectedUpdatedAt],
  };
}

export async function insertEntry(client: Client, e: DayEntry): Promise<void> {
  await client.execute(entryStatement(e));
}

/* ------------------------------------------------------------------ */
/*  Lignes de vente (traçabilité lots)                                 */
/* ------------------------------------------------------------------ */

const PRODUCT_SET = new Set<Product>(['brousses', 'fromages', 'faisselles', 'tomes']);

export function rowToSaleLine(row: Row): SaleLine {
  const typeRaw = String(row.type_mouvement ?? 'vente');
  const produitRaw = String(row.produit ?? 'brousses');
  return {
    id: num(row.id),
    venteId: num(row.vente_id),
    typeMouvement: (typeRaw === 'don' ? 'don' : 'vente') as SaleMovementType,
    produit: (PRODUCT_SET.has(produitRaw as Product) ? produitRaw : 'brousses') as Product,
    quantite: num(row.quantite),
    prixUnitaire: num(row.prix_unitaire),
    numeroLot: typeof row.numero_lot === 'string' ? row.numero_lot : '',
  };
}

export type SaleLineRowInput = {
  venteId: number;
  typeMouvement: SaleMovementType;
  produit: Product;
  quantite: number;
  prixUnitaire: number;
  numeroLot: string;
};

export function saleLineInsertStatement(l: SaleLineRowInput, now = new Date().toISOString()): InStatement {
  return {
    sql: `INSERT INTO vente_lignes (vente_id, type_mouvement, produit, quantite, prix_unitaire, numero_lot, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [l.venteId, l.typeMouvement, l.produit, l.quantite, l.prixUnitaire, l.numeroLot, now, now],
  };
}

/* ------------------------------------------------------------------ */
/*  Ventes (caisse)                                                    */
/* ------------------------------------------------------------------ */

const PAYMENT_SET = new Set(['especes', 'carte', 'virement', 'cheque', 'en_attente']);

export function rowToSale(row: Row): SaleEntry {
  const moyenRaw = String(row.moyen ?? 'especes');
  const moyen = (PAYMENT_SET.has(moyenRaw) ? moyenRaw : 'especes') as PaymentMethod;
  const clientType: ClientType = String(row.client_type) === 'pro' ? 'pro' : 'particulier';
  const clientProId = row.client_pro_id == null ? null : num(row.client_pro_id);
  const numeroFactureRaw = typeof row.numero_facture === 'string' ? row.numero_facture.trim() : '';
  const factureEnvoyeeAtRaw = typeof row.facture_envoyee_at === 'string' ? row.facture_envoyee_at.trim() : '';
  return {
    id: num(row.id),
    date: String(row.date),
    montant: num(row.montant),
    moyen,
    note: typeof row.note === 'string' ? row.note : '',
    clientType,
    clientProId: clientType === 'pro' && (clientProId ?? 0) > 0 ? clientProId : null,
    clientNom: typeof row.client_nom === 'string' ? row.client_nom : '',
    venteBrousses: num(row.vente_brousses),
    venteFromages: num(row.vente_fromages),
    venteFaisselles: num(row.vente_faisselles),
    venteTomes: num(row.vente_tomes),
    consoBrousses: num(row.conso_brousses),
    consoFromages: num(row.conso_fromages),
    consoFaisselles: num(row.conso_faisselles),
    consoTomes: num(row.conso_tomes),
    reglee: num(row.reglee) !== 0,
    numeroFacture: numeroFactureRaw || null,
    factureEnvoyeeAt: factureEnvoyeeAtRaw || null,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}

export type SaleRowInput = {
  date: string;
  montant: number;
  moyen: PaymentMethod;
  note: string;
  clientType: ClientType;
  clientProId: number | null;
  clientNom: string;
  venteBrousses: number;
  venteFromages: number;
  venteFaisselles: number;
  venteTomes: number;
  consoBrousses: number;
  consoFromages: number;
  consoFaisselles: number;
  consoTomes: number;
  reglee: boolean;
  numeroFacture?: string | null;
  factureEnvoyeeAt?: string | null;
};

function saleArgs(s: SaleRowInput): Array<string | number | null> {
  return [
    s.date,
    s.montant,
    s.moyen,
    s.note,
    s.clientType,
    s.clientProId,
    s.clientNom,
    s.venteBrousses,
    s.venteFromages,
    s.venteFaisselles,
    s.venteTomes,
    s.consoBrousses,
    s.consoFromages,
    s.consoFaisselles,
    s.consoTomes,
    s.reglee ? 1 : 0,
    s.numeroFacture ?? null,
    s.factureEnvoyeeAt ?? null,
  ];
}

export function saleInsertStatement(s: SaleRowInput, now = new Date().toISOString()): InStatement {
  return {
    sql: `INSERT INTO ventes (
            date, montant, moyen, note, client_type, client_pro_id, client_nom,
            vente_brousses, vente_fromages, vente_faisselles, vente_tomes,
            conso_brousses, conso_fromages, conso_faisselles, conso_tomes,
            reglee, numero_facture, facture_envoyee_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [...saleArgs(s), now, now],
  };
}

export function saleUpdateStatement(
  id: number,
  s: SaleRowInput,
  now = new Date().toISOString(),
): InStatement {
  return {
    sql: `UPDATE ventes
          SET date = ?, montant = ?, moyen = ?, note = ?, client_type = ?, client_pro_id = ?, client_nom = ?,
              vente_brousses = ?, vente_fromages = ?, vente_faisselles = ?, vente_tomes = ?,
              conso_brousses = ?, conso_fromages = ?, conso_faisselles = ?, conso_tomes = ?,
              reglee = ?, numero_facture = ?, facture_envoyee_at = ?, updated_at = ?
          WHERE id = ?`,
    args: [...saleArgs(s), now, id],
  };
}

/* ------------------------------------------------------------------ */
/*  Inventaires physiques                                              */
/* ------------------------------------------------------------------ */

export function rowToInventory(row: Row): InventoryEntry {
  return {
    date: String(row.date),
    stock: {
      brousses: num(row.brousses),
      fromages: num(row.fromages),
      faisselles: num(row.faisselles),
      tomes: num(row.tomes),
    },
    note: typeof row.note === 'string' ? row.note : '',
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}

export function inventoryStatement(inv: InventoryEntry, now = new Date().toISOString()): InStatement {
  return {
    sql: `INSERT INTO inventaires (date, brousses, fromages, faisselles, tomes, note, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(date) DO UPDATE SET
            brousses = excluded.brousses,
            fromages = excluded.fromages,
            faisselles = excluded.faisselles,
            tomes = excluded.tomes,
            note = excluded.note,
            updated_at = excluded.updated_at`,
    args: [
      inv.date,
      inv.stock.brousses,
      inv.stock.fromages,
      inv.stock.faisselles,
      inv.stock.tomes,
      inv.note,
      now,
      now,
    ],
  };
}

/* ------------------------------------------------------------------ */
/*  Réglages                                                           */
/* ------------------------------------------------------------------ */

export const DEFAULT_PRICE_GRID: PriceGrid = {
  brousses: 0,
  fromages: 0,
  faisselles: 0,
  tomes: 0,
};

export function defaultLotNumber(date = todayISO()): string {
  const [y, m, d] = date.split('-');
  if (!y || !m || !d) return date;
  return `${d}/${m}/${y}`;
}

export const DEFAULT_SETTINGS: Settings = {
  farmName: 'Fromagerie Caprine',
  tagline: 'Élevage & transformation fromagère',
  openingDate: todayISO(),
  openingStock: { brousses: 0, fromages: 0, faisselles: 0, tomes: 0 },
  prixStandard: { ...DEFAULT_PRICE_GRID },
  numeroLot: defaultLotNumber(),
  siret: '',
  adresse: '',
  tvaMention: 'TVA non applicable, art. 293 B du CGI',
};

export async function readSettings(client?: Client): Promise<Settings> {
  const db = client ?? (await getDb());
  const res = await db.execute('SELECT cle, valeur FROM reglages');
  const map = new Map(
    (res.rows as Row[]).map((r) => [String(r.cle), String(r.valeur)]),
  );
  const n = (key: string, fallback = 0) => {
    const v = map.get(key);
    if (v === undefined) return fallback;
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const openingDate = map.get('opening_date') ?? DEFAULT_SETTINGS.openingDate;
  return {
    farmName: map.get('farm_name') ?? DEFAULT_SETTINGS.farmName,
    tagline: map.get('tagline') ?? DEFAULT_SETTINGS.tagline,
    openingDate,
    openingStock: {
      brousses: n('opening_brousses'),
      fromages: n('opening_fromages'),
      faisselles: n('opening_faisselles'),
      tomes: n('opening_tomes'),
    },
    prixStandard: {
      brousses: n('prix_brousse'),
      fromages: n('prix_fromage'),
      faisselles: n('prix_faisselle'),
      tomes: n('prix_tome'),
    },
    numeroLot: map.get('numero_lot') ?? defaultLotNumber(openingDate),
    siret: map.get('siret') ?? DEFAULT_SETTINGS.siret,
    adresse: map.get('adresse') ?? DEFAULT_SETTINGS.adresse,
    tvaMention: map.get('tva_mention') ?? DEFAULT_SETTINGS.tvaMention,
  };
}

export function settingStatement(key: string, value: string): InStatement {
  return {
    sql: 'INSERT INTO reglages (cle, valeur) VALUES (?, ?) ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur',
    args: [key, value],
  };
}

export async function writeSetting(client: Client, key: string, value: string): Promise<void> {
  await client.execute(settingStatement(key, value));
}

export function openingStockStatements(date: string, stock: Stock): InStatement[] {
  return [
    settingStatement('opening_date', date),
    settingStatement('opening_brousses', String(stock.brousses)),
    settingStatement('opening_fromages', String(stock.fromages)),
    settingStatement('opening_faisselles', String(stock.faisselles)),
    settingStatement('opening_tomes', String(stock.tomes)),
  ];
}

export async function writeOpeningStock(
  client: Client,
  date: string,
  stock: Stock,
): Promise<void> {
  for (const stmt of openingStockStatements(date, stock)) {
    await client.execute(stmt);
  }
}

export function defaultSettingStatements(
  openingDate: string,
  stock: Stock,
): InStatement[] {
  return [
    settingStatement('farm_name', DEFAULT_SETTINGS.farmName),
    settingStatement('tagline', DEFAULT_SETTINGS.tagline),
    settingStatement('prix_brousse', '0'),
    settingStatement('prix_fromage', '0'),
    settingStatement('prix_faisselle', '0'),
    settingStatement('prix_tome', '0'),
    settingStatement('numero_lot', defaultLotNumber(openingDate)),
    settingStatement('siret', DEFAULT_SETTINGS.siret),
    settingStatement('adresse', DEFAULT_SETTINGS.adresse),
    settingStatement('tva_mention', DEFAULT_SETTINGS.tvaMention),
    ...openingStockStatements(openingDate, stock),
  ];
}

/* ------------------------------------------------------------------ */
/*  Initialisation + jeu de démonstration                              */
/* ------------------------------------------------------------------ */

async function initialize(client: Client): Promise<void> {
  if (!isRemoteDatabase) {
    try {
      await client.execute('PRAGMA journal_mode = WAL');
    } catch {
      /* sans importance */
    }
  }

  await client.batch(DDL, 'write');
  await ensureMigrations(client);

  const daysCount = await client.execute('SELECT COUNT(*) AS n FROM jours');
  const settingsCount = await client.execute('SELECT COUNT(*) AS n FROM reglages');
  const empty =
    num((daysCount.rows[0] as Row | undefined)?.n) === 0 &&
    num((settingsCount.rows[0] as Row | undefined)?.n) === 0;
  if (!empty) return;

  const demo = process.env.DEMO_DATA !== '0';
  const today = todayISO();
  const openingDate = demo ? demoStartISO(today) : today;

  const statements: InStatement[] = defaultSettingStatements(
    openingDate,
    demo ? DEMO_OPENING_STOCK : { brousses: 0, fromages: 0, faisselles: 0, tomes: 0 },
  );
  if (demo) {
    for (const day of generateDemoDays(today)) statements.push(entryStatement(day));
  }

  // Un seul lot = une seule transaction : pas de base à moitié initialisée.
  await client.batch(statements, 'write');
}

/** Renvoie un client prêt (schéma créé, réglages et démo initialisés si besoin). */
export async function getDb(): Promise<Client> {
  const db = client();
  if (!g.__fromagerieReady) {
    g.__fromagerieReady = initialize(db).catch((err) => {
      // En cas d'échec (réseau, jeton…), on autorise une nouvelle tentative.
      g.__fromagerieReady = undefined;
      throw err;
    });
  }
  await g.__fromagerieReady;
  return db;
}

/** Utilisé par les tests / scripts : force une nouvelle initialisation. */
export async function closeDb(): Promise<void> {
  try {
    g.__fromagerieClient?.close();
  } catch {
    /* déjà fermé */
  }
  g.__fromagerieClient = undefined;
  g.__fromagerieReady = undefined;
}
