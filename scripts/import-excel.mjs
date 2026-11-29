#!/usr/bin/env node
/**
 * Import one-shot des historiques Excel (2022-2026) dans la base fromagerie.
 *
 *   node scripts/import-excel.mjs [dossier_ou_fichiers.xlsx...]
 *   node scripts/import-excel.mjs --dry-run
 *   node scripts/import-excel.mjs --distant --dry-run
 *   node scripts/import-excel.mjs --force
 *
 * Options:
 *   --dry-run   Analyse et affiche un bilan par année, sans écrire en base.
 *   --distant   Cible la base Turso (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN).
 *   --force     Remplace les données des dates existantes (sinon ignorées).
 *
 * Par défaut: dossier C:\Users\PP\Downloads\historique-excel
 * Les dates déjà présentes dans `jours` sont ignorées sauf --force.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const distant = args.includes('--distant') || args.includes('--remote');
const force = args.includes('--force');
const positional = args.filter((a) => !a.startsWith('--'));
const defaultDir = 'C:/Users/PP/Downloads/historique-excel';

loadEnv(path.join(root, '.env'));
loadEnv(path.join(root, '.env.local'));

const remoteUrl = (process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL || '').trim();
const authToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
const dataDir = process.env.FROMAGERIE_DATA_DIR || path.join(root, 'data');
const localDb = process.env.FROMAGERIE_DB || path.join(dataDir, 'fromagerie.db');

if (distant && !remoteUrl) {
  console.error('TURSO_DATABASE_URL absent. Définissez-le dans .env/.env.local ou l’environnement.');
  process.exit(1);
}

const targetFiles = await resolveFiles(positional.length ? positional : [defaultDir]);
if (targetFiles.length === 0) {
  console.error('Aucun fichier .xlsx trouvé.');
  process.exit(1);
}

const db = createClient(
  distant
    ? { url: remoteUrl, authToken: authToken || undefined }
    : { url: `file:${localDb}` },
);

try {
  await ensureSchema(db);
  const existingDates = await loadExistingDates(db);
  const report = createReport();

  const parsedDays = new Map(); // date -> day record
  const parsedSales = []; // {date, lines:[...]}

  for (const file of targetFiles) {
    parseWorkbook(file, parsedDays, parsedSales, report);
  }

  const dates = [...parsedDays.keys()].sort();
  for (const date of dates) {
    const year = date.slice(0, 4);
    const y = report.years[year] ||= yearReport();
    y.days += 1;
    if (existingDates.has(date)) y.existingDates += 1;
    const day = parsedDays.get(date);
    y.produits.brousses += day.nbBrousses;
    y.produits.fromages += day.nbFromages;
    y.produits.faisselles += day.nbFaisselles;
    y.produits.tomes += day.nbTomes;
  }
  for (const sale of parsedSales) {
    const year = sale.date.slice(0, 4);
    const y = report.years[year] ||= yearReport();
    for (const l of sale.lines) {
      if (l.typeMouvement === 'vente') y.vendus[l.produit] += l.quantite;
      else y.consommes[l.produit] += l.quantite;
    }
  }

  printReport(report, targetFiles, dryRun, force, distant ? remoteUrl : localDb);

  if (dryRun) process.exit(0);

  let importedDays = 0;
  let skippedDays = 0;
  let replacedDays = 0;
  let importedSales = 0;
  let importedLines = 0;

  const tx = await db.transaction('write');
  try {
    for (const date of dates) {
      const exists = existingDates.has(date);
      if (exists && !force) { skippedDays += 1; continue; }
      const day = parsedDays.get(date);
      const now = new Date().toISOString();
      if (exists && force) {
        await tx.execute({ sql: 'DELETE FROM vente_lignes WHERE vente_id IN (SELECT id FROM ventes WHERE date = ?)', args: [date] });
        await tx.execute({ sql: 'DELETE FROM ventes WHERE date = ?', args: [date] });
        await tx.execute({ sql: 'DELETE FROM jours WHERE date = ?', args: [date] });
        replacedDays += 1;
      }
      await tx.execute({
        sql: `INSERT OR IGNORE INTO jours (
          date, lait_brousses, lait_fromages, lait_tomes,
          nb_brousses, nb_fromages, nb_faisselles, nb_tomes,
          vente_brousses, vente_fromages, vente_faisselles, vente_tomes,
          conso_brousses, conso_fromages, conso_faisselles, conso_tomes,
          perte_brousses, perte_fromages, perte_tomes, perte_lait,
          deduire_pertes, note, numero_lot, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          date,
          round2(day.laitBrousses), round2(day.laitFromages), round2(day.laitTomes),
          round2(day.nbBrousses), round2(day.nbFromages), round2(day.nbFaisselles), round2(day.nbTomes),
          0, 0, 0, 0, 0, 0, 0, 0,
          round2(day.perteBrousses), round2(day.perteFromages), round2(day.perteTomes), round2(day.perteLait),
          1, day.note || '', day.numeroLot || defaultLotNumber(date), now, now,
        ],
      });
      importedDays += 1;
    }

    const saleGroups = new Map();
    for (const sale of parsedSales) {
      if (existingDates.has(sale.date) && !force) continue;
      const g = saleGroups.get(sale.date) || { date: sale.date, lines: [] };
      g.lines.push(...sale.lines);
      saleGroups.set(sale.date, g);
    }

    for (const g of saleGroups.values()) {
      if (g.lines.length === 0) continue;
      const now = new Date().toISOString();
      const agg = aggregateLines(g.lines);
      const montant = g.lines.reduce((s, l) => s + (l.typeMouvement === 'vente' ? l.quantite * l.prixUnitaire : 0), 0);
      const res = await tx.execute({
        sql: `INSERT INTO ventes (
          date, montant, moyen, note, client_type, client_pro_id, client_nom,
          vente_brousses, vente_fromages, vente_faisselles, vente_tomes,
          conso_brousses, conso_fromages, conso_faisselles, conso_tomes,
          reglee, numero_facture, facture_envoyee_at, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          g.date, round2(montant), 'especes', 'Import historique Excel', 'particulier', null, '',
          agg.vente.brousses, agg.vente.fromages, agg.vente.faisselles, agg.vente.tomes,
          agg.don.brousses, agg.don.fromages, agg.don.faisselles, agg.don.tomes,
          1, null, null, now, now,
        ],
      });
      const venteId = Number(res.lastInsertRowid);
      importedSales += 1;
      for (const l of g.lines) {
        await tx.execute({
          sql: `INSERT INTO vente_lignes (vente_id, type_mouvement, produit, quantite, prix_unitaire, numero_lot, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?)`,
          args: [venteId, l.typeMouvement, l.produit, l.quantite, l.prixUnitaire, l.numeroLot || defaultLotNumber(g.date), now, now],
        });
        importedLines += 1;
      }
    }

    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }

  console.log('\nImport terminé.');
  console.log(`Jours importés: ${importedDays} (ignorés: ${skippedDays}, remplacés: ${replacedDays})`);
  console.log(`Ventes créées: ${importedSales}, lignes: ${importedLines}`);
} finally {
  db.close();
}

function createReport() {
  return { years: {}, ignoredRows: 0, detected: [] };
}
function yearReport() {
  return {
    days: 0,
    existingDates: 0,
    produits: { brousses: 0, fromages: 0, faisselles: 0, tomes: 0 },
    vendus: { brousses: 0, fromages: 0, faisselles: 0, tomes: 0 },
    consommes: { brousses: 0, fromages: 0, faisselles: 0, tomes: 0 },
  };
}

function printReport(report, files, dryRun, force, target) {
  console.log(`Cible: ${target}`);
  console.log(`Mode: ${dryRun ? 'dry-run (aucune écriture)' : force ? 'écriture avec --force (remplacement dates existantes)' : 'écriture (dates existantes ignorées)'}`);
  console.log(`Fichiers: ${files.length}`);
  for (const f of files) console.log(` - ${path.basename(f)}`);
  console.log('\nColonnes détectées:');
  for (const d of report.detected) console.log(` - ${d}`);
  console.log('\nBilan par année:');
  const years = Object.keys(report.years).sort();
  for (const year of years) {
    const y = report.years[year];
    const ignoreNote = !force && y.existingDates ? `, dates existantes: ${y.existingDates}` : '';
    console.log(`\n${year}`);
    console.log(`  jours: ${y.days}${ignoreNote}`);
    console.log(`  produits: B ${round2(y.produits.brousses)} / F ${round2(y.produits.fromages)} / Fa ${round2(y.produits.faisselles)} / T ${round2(y.produits.tomes)}`);
    console.log(`  vendus:   B ${round2(y.vendus.brousses)} / F ${round2(y.vendus.fromages)} / Fa ${round2(y.vendus.faisselles)} / T ${round2(y.vendus.tomes)}`);
    console.log(`  consommés/dons: B ${round2(y.consommes.brousses)} / F ${round2(y.consommes.fromages)} / Fa ${round2(y.consommes.faisselles)} / T ${round2(y.consommes.tomes)}`);
  }
  console.log(`\nLignes ignorées: ${report.ignoredRows}`);
}

async function resolveFiles(inputs) {
  const out = [];
  for (const input of inputs) {
    const p = path.isAbsolute(input) ? input : path.resolve(process.cwd(), input);
    if (!fs.existsSync(p)) { console.warn(`Introuvable: ${input}`); continue; }
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      for (const f of fs.readdirSync(p).filter((n) => /\.xlsx$/i.test(n)).sort()) out.push(path.join(p, f));
    } else if (/\.xlsx$/i.test(p)) out.push(p);
  }
  return [...new Set(out)].sort();
}

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const content = fs.readFileSync(file, 'utf8');
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    if (process.env[key] != null && process.env[key] !== '') continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    process.env[key] = val;
  }
}

async function ensureSchema(db) {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS jours (
      date TEXT PRIMARY KEY, lait_brousses REAL NOT NULL DEFAULT 0, lait_fromages REAL NOT NULL DEFAULT 0, lait_tomes REAL NOT NULL DEFAULT 0,
      nb_brousses REAL NOT NULL DEFAULT 0, nb_fromages REAL NOT NULL DEFAULT 0, nb_faisselles REAL NOT NULL DEFAULT 0, nb_tomes REAL NOT NULL DEFAULT 0,
      vente_brousses REAL NOT NULL DEFAULT 0, vente_fromages REAL NOT NULL DEFAULT 0, vente_faisselles REAL NOT NULL DEFAULT 0, vente_tomes REAL NOT NULL DEFAULT 0,
      conso_brousses REAL NOT NULL DEFAULT 0, conso_fromages REAL NOT NULL DEFAULT 0, conso_faisselles REAL NOT NULL DEFAULT 0, conso_tomes REAL NOT NULL DEFAULT 0,
      perte_brousses REAL NOT NULL DEFAULT 0, perte_fromages REAL NOT NULL DEFAULT 0, perte_tomes REAL NOT NULL DEFAULT 0, perte_lait REAL NOT NULL DEFAULT 0,
      deduire_pertes INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '', numero_lot TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ventes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, montant REAL NOT NULL DEFAULT 0, moyen TEXT NOT NULL DEFAULT 'especes', note TEXT NOT NULL DEFAULT '',
      client_type TEXT NOT NULL DEFAULT 'particulier', client_pro_id INTEGER, client_nom TEXT NOT NULL DEFAULT '',
      vente_brousses REAL NOT NULL DEFAULT 0, vente_fromages REAL NOT NULL DEFAULT 0, vente_faisselles REAL NOT NULL DEFAULT 0, vente_tomes REAL NOT NULL DEFAULT 0,
      conso_brousses REAL NOT NULL DEFAULT 0, conso_fromages REAL NOT NULL DEFAULT 0, conso_faisselles REAL NOT NULL DEFAULT 0, conso_tomes REAL NOT NULL DEFAULT 0,
      reglee INTEGER NOT NULL DEFAULT 1, numero_facture TEXT, facture_envoyee_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS vente_lignes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, vente_id INTEGER NOT NULL, type_mouvement TEXT NOT NULL DEFAULT 'vente', produit TEXT NOT NULL,
      quantite REAL NOT NULL DEFAULT 0, prix_unitaire REAL NOT NULL DEFAULT 0, numero_lot TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`,
  ], 'write');
  for (const [table, col, ddl] of [
    ['jours', 'numero_lot', "ALTER TABLE jours ADD COLUMN numero_lot TEXT NOT NULL DEFAULT ''"],
    ['ventes', 'numero_facture', 'ALTER TABLE ventes ADD COLUMN numero_facture TEXT'],
    ['ventes', 'facture_envoyee_at', 'ALTER TABLE ventes ADD COLUMN facture_envoyee_at TEXT'],
  ]) {
    try {
      const info = await db.execute(`PRAGMA table_info(${table})`);
      if (!info.rows.some((r) => String(r.name) === col)) await db.execute(ddl);
    } catch {}
  }
}

async function loadExistingDates(db) {
  try {
    const res = await db.execute('SELECT date FROM jours');
    return new Set(res.rows.map((r) => String(r.date)));
  } catch {
    return new Set();
  }
}

function parseWorkbook(file, days, sales, report) {
  const wb = XLSX.readFile(file, { cellDates: false });
  for (const sheetName of wb.SheetNames) {
    if (shouldSkipSheet(sheetName)) continue;
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, blankrows: false });
    if (!rows.length) continue;
    const headerIdx = findHeaderRow(rows);
    if (headerIdx < 0) continue;
    const headers = buildHeaders(rows, headerIdx);
    const mapping = detectMapping(headers);
    if (!mapping.date) continue;
    report.detected.push(`${path.basename(file)} [${sheetName}] => ${describeMapping(mapping)}`);
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      if (isIgnoredRow(row, mapping)) { report.ignoredRows += 1; continue; }
      const date = parseDateCell(row[mapping.date.index]);
      if (!date) { if (rowHasData(row, mapping)) report.ignoredRows += 1; continue; }
      const rec = days.get(date) || emptyDay(date);
      mergeDay(rec, row, mapping);
      days.set(date, rec);
      const saleLines = extractSaleLines(row, mapping, date);
      if (saleLines.length) sales.push({ date, lines: saleLines });
    }
  }
}

function shouldSkipSheet(name) {
  const n = norm(name);
  return /total|bilan|recap|synthese|param|liste|client|tarif|menu|notice|readme|perte/.test(n);
}

function norm(v) {
  return String(v ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function findHeaderRow(rows) {
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    const joined = norm(row.map((c) => String(c ?? '')).join(' '));
    const hasDate = row.some((c) => {
      const n = norm(c);
      return n === 'date' || n.startsWith('date ') || n === 'jour' || n.startsWith('jour ');
    });
    const hasProd = /litrage|brousse|fromage|faisselle|tome|transformation|production|vente|conso|don/.test(joined);
    if (hasProd && (hasDate || looksLikeDateColumn(rows, i))) return i;
  }
  return -1;
}

function looksLikeDateColumn(rows, headerIdx) {
  let hits = 0;
  let checked = 0;
  for (let i = headerIdx + 1; i < Math.min(rows.length, headerIdx + 15); i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    const v = row[0];
    if (v == null || String(v).trim() === '') continue;
    checked += 1;
    if (parseDateCell(v)) hits += 1;
    if (checked >= 3) break;
  }
  return checked > 0 && hits >= Math.min(2, checked);
}

function buildHeaders(rows, headerIdx) {
  const h1 = Array.isArray(rows[headerIdx]) ? rows[headerIdx] : [];
  const h2 = Array.isArray(rows[headerIdx + 1]) ? rows[headerIdx + 1] : [];
  const len = Math.max(h1.length, h2.length);
  const headers = [];
  let lastGroup = '';
  for (let i = 0; i < len; i++) {
    const aRaw = String(h1[i] ?? '').trim();
    const b = String(h2[i] ?? '').trim();
    if (aRaw) lastGroup = aRaw;
    const a = aRaw || ((b && !/date|jour/i.test(norm(b))) ? lastGroup : '');
    const parts = [a, b].filter(Boolean);
    // Avoid duplicating identical group/label like "Date / Date" in weird files.
    const uniq = parts.filter((p, idx) => parts.findIndex((x) => norm(x) === norm(p)) === idx);
    headers.push({ index: i, raw: uniq.join(' / '), a, b, n: norm(uniq.join(' ')) });
  }
  return headers;
}

function detectMapping(headers) {
  const find = (pred) => headers.find(pred) || null;
  const by = (...keys) => find((h) => keys.every((k) => h.n.includes(k)));
  const date = find((h) => h.n === 'date' || h.n.startsWith('date ')) || find((h) => h.n === 'jour' || h.n.startsWith('jour ')) || find((h) => h.n.includes('date')) || headers[0] || null;

  const isStock = (h) => /stock|inventaire/.test(h.n);
  const isLoss = (h) => /perte|jet|casse/.test(h.n);
  const isPrice = (h) => /prix|montant|ca\b|chiffre|total/.test(h.n);
  const isSale = (h) => /vente|vendu/.test(h.n);
  const isDon = (h) => /(conso|don|offert|perso|degust)/.test(h.n);

  const prodLike = (h, product) => h.n.includes(product) && !isStock(h) && !isLoss(h) && !isPrice(h) && !isSale(h) && !isDon(h);
  const saleLike = (h, product) => h.n.includes(product) && isSale(h) && !isPrice(h) && !isStock(h);
  const donLike = (h, product) => h.n.includes(product) && isDon(h) && !isPrice(h) && !isStock(h);

  const litB = by('litrage', 'brousse') || by('lait', 'brousse') || find((h) => prodLike(h, 'brousse') && /litrage|lait/.test(h.n));
  const litF = by('litrage', 'fromage') || by('lait', 'fromage') || find((h) => prodLike(h, 'fromage') && /litrage|lait/.test(h.n));
  const litT = by('litrage', 'tome') || by('lait', 'tome') || find((h) => prodLike(h, 'tome') && /litrage|lait/.test(h.n));

  const nbB = by('nb', 'brousse') || by('nombre', 'brousse') || find((h) => prodLike(h, 'brousse') && /nb|nombre|prod|fabric|transfo/.test(h.n)) || find((h) => prodLike(h, 'brousse'));
  const nbF = by('nb', 'fromage') || by('nombre', 'fromage') || find((h) => prodLike(h, 'fromage') && /nb|nombre|prod|fabric|transfo/.test(h.n)) || find((h) => prodLike(h, 'fromage'));
  const nbFa = by('nb', 'faisselle') || by('nombre', 'faisselle') || find((h) => prodLike(h, 'faisselle') && /nb|nombre|prod|fabric|transfo/.test(h.n)) || find((h) => prodLike(h, 'faisselle'));
  const nbT = by('nb', 'tome') || by('nombre', 'tome') || find((h) => prodLike(h, 'tome') && /nb|nombre|prod|fabric|transfo/.test(h.n)) || find((h) => prodLike(h, 'tome'));

  const perteB = find((h) => isLoss(h) && h.n.includes('brousse'));
  const perteF = find((h) => isLoss(h) && h.n.includes('fromage'));
  const perteT = find((h) => isLoss(h) && h.n.includes('tome'));
  const perteL = find((h) => isLoss(h) && h.n.includes('lait'));
  const note = find((h) => /note|comment|obs|remarque/.test(h.n));

  const venteB = find((h) => saleLike(h, 'brousse'));
  const venteF = find((h) => saleLike(h, 'fromage'));
  const venteFa = find((h) => saleLike(h, 'faisselle'));
  const venteT = find((h) => saleLike(h, 'tome'));

  const consoB = find((h) => donLike(h, 'brousse'));
  const consoF = find((h) => donLike(h, 'fromage'));
  const consoFa = find((h) => donLike(h, 'faisselle'));
  const consoT = find((h) => donLike(h, 'tome'));

  return { date, litB, litF, litT, nbB, nbF, nbFa, nbT, perteB, perteF, perteT, perteL, note, venteB, venteF, venteFa, venteT, consoB, consoF, consoFa, consoT };
}

function describeMapping(m) {
  const parts = [];
  for (const [k, v] of Object.entries(m)) if (v) parts.push(`${k}:${v.index}`);
  return parts.join(', ');
}

function isIgnoredRow(row, mapping) {
  const first = row[mapping.date.index];
  if (first == null || String(first).trim() === '') return !rowHasData(row, mapping);
  const s = norm(first);
  if (/total|bilan|solde|report|cumul|mois|annee|semaine/.test(s)) return true;
  if (typeof first === 'string' && !parseDateCell(first) && !/\d/.test(first) && !rowHasData(row, mapping)) return true;
  return false;
}

function rowHasData(row, mapping) {
  for (const k of ['litB', 'litF', 'litT', 'nbB', 'nbF', 'nbFa', 'nbT', 'venteB', 'venteF', 'venteFa', 'venteT', 'consoB', 'consoF', 'consoFa', 'consoT', 'perteB', 'perteF', 'perteT', 'perteL']) {
    const m = mapping[k]; if (!m) continue;
    if (num(row[m.index]) !== 0) return true;
  }
  return false;
}

function parseDateCell(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return toISO(v);
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = XLSX.SSF.parse_date_code(v);
    if (!d || !d.y || !d.m || !d.d) return null;
    if (d.y < 2000 || d.y > 2100) return null;
    return `${String(d.y).padStart(4, '0')}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = String(v).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(s);
  if (m) {
    const d = Number(m[1]); const mo = Number(m[2]);
    const y = Number(m[3].length === 2 ? (Number(m[3]) > 70 ? `19${m[3]}` : `20${m[3]}`) : m[3]);
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  return null;
}

function toISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function num(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const s = String(v).replace(/\s/g, '').replace(',', '.').replace(/[^0-9.\-]/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}
function round2(v) { return Math.round((v + Number.EPSILON) * 100) / 100; }

function defaultLotNumber(date) {
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y}`;
}

function emptyDay(date) {
  return {
    date, laitBrousses: 0, laitFromages: 0, laitTomes: 0,
    nbBrousses: 0, nbFromages: 0, nbFaisselles: 0, nbTomes: 0,
    perteBrousses: 0, perteFromages: 0, perteTomes: 0, perteLait: 0,
    note: '', numeroLot: defaultLotNumber(date),
  };
}

function mergeDay(rec, row, m) {
  const get = (k) => (m[k] ? num(row[m[k].index]) : 0);
  rec.laitBrousses += get('litB');
  rec.laitFromages += get('litF');
  rec.laitTomes += get('litT');
  rec.nbBrousses += get('nbB');
  rec.nbFromages += get('nbF');
  rec.nbFaisselles += get('nbFa');
  rec.nbTomes += get('nbT');
  rec.perteBrousses += get('perteB');
  rec.perteFromages += get('perteF');
  rec.perteTomes += get('perteT');
  rec.perteLait += get('perteL');
  if (!rec.note && m.note) {
    const n = row[m.note.index];
    if (n != null && String(n).trim()) rec.note = String(n).trim();
  }
}

function extractSaleLines(row, m, date) {
  const lines = [];
  const lot = defaultLotNumber(date);
  const push = (typeMouvement, produit, k) => {
    const col = m[k]; if (!col) return;
    const q = num(row[col.index]);
    if (q > 0) lines.push({ typeMouvement, produit, quantite: round2(q), prixUnitaire: 0, numeroLot: lot });
  };
  push('vente', 'brousses', 'venteB');
  push('vente', 'fromages', 'venteF');
  push('vente', 'faisselles', 'venteFa');
  push('vente', 'tomes', 'venteT');
  push('don', 'brousses', 'consoB');
  push('don', 'fromages', 'consoF');
  push('don', 'faisselles', 'consoFa');
  push('don', 'tomes', 'consoT');
  return lines;
}

function aggregateLines(lines) {
  const agg = { vente: zeroStock(), don: zeroStock() };
  for (const l of lines) agg[l.typeMouvement][l.produit] += l.quantite;
  for (const t of ['vente', 'don']) for (const p of ['brousses', 'fromages', 'faisselles', 'tomes']) agg[t][p] = round2(agg[t][p]);
  return agg;
}
function zeroStock() { return { brousses: 0, fromages: 0, faisselles: 0, tomes: 0 }; }
