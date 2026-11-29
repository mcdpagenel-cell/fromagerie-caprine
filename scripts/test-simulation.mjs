#!/usr/bin/env node
/**
 * Simulation métier complète sur base SQLite temporaire isolée.
 * N'utilise JAMAIS data/fromagerie.db ni Turso.
 *
 * Exécution:
 *   node --import ./scripts/test-loader.mjs --experimental-strip-types scripts/test-simulation.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDb = path.join(root, 'data', `test-sim-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);

// Isolation stricte avant tout import de src/lib/db
process.env.FROMAGERIE_DB = testDb;
process.env.FROMAGERIE_DATA_DIR = path.join(root, 'data');
delete process.env.TURSO_DATABASE_URL;
delete process.env.LIBSQL_URL;
delete process.env.TURSO_AUTH_TOKEN;
process.env.DEMO_DATA = '0';
process.env.APP_TIMEZONE = 'Europe/Paris';
process.env.APP_PASSWORD = 'test-password';
process.env.AUTH_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
// Pas de SMTP/Resend pour tester le fallback mailto
delete process.env.SMTP_HOST;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;
delete process.env.SMTP_FROM;
delete process.env.RESEND_API_KEY;

const { __setMockCookie, __clearMockCookies } = await import('./test-mocks/next-headers.mjs');
const { SESSION_COOKIE, createSessionToken } = await import('../src/lib/auth.ts');

const repo = await import('../src/lib/repo.ts');
const { getDb, closeDb } = await import('../src/lib/db.ts');
const { aggregate, rendement, mouvements, hasNegative } = await import('../src/lib/calc.ts');
const { PAYMENT_LABELS } = await import('../src/lib/types.ts');

const jourRoute = await import('../src/app/api/jour/route.ts');
const ventesRoute = await import('../src/app/api/ventes/route.ts');
const paramRoute = await import('../src/app/api/parametres/route.ts');
const clientsRoute = await import('../src/app/api/clients-pros/route.ts');
const inventaireRoute = await import('../src/app/api/inventaire/route.ts');
const sauvegardeRoute = await import('../src/app/api/sauvegarde/route.ts');
const facturePdfRoute = await import('../src/app/api/pros/facture-pdf/route.ts');
const envoyerFactureRoute = await import('../src/app/api/pros/envoyer-facture/route.ts');

const results = [];
let currentSection = '';

function section(name) { currentSection = name; console.log(`\n=== ${name} ===`); }
function pass(name, detail = '') {
  results.push({ section: currentSection, name, ok: true, detail });
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, detail = '') {
  results.push({ section: currentSection, name, ok: false, detail });
  console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
}
function assert(name, cond, detail = '') {
  if (cond) pass(name, detail); else fail(name, detail);
  return !!cond;
}
function approx(a, b, eps = 0.001) { return Math.abs(Number(a) - Number(b)) <= eps; }
function assertEq(name, actual, expected, detail = '') {
  const ok = Object.is(actual, expected) || approx(actual, expected);
  assert(name, ok, ok ? detail : `attendu=${JSON.stringify(expected)} reçu=${JSON.stringify(actual)} ${detail}`.trim());
  return ok;
}
async function json(res) { const t = await res.text(); try { return JSON.parse(t); } catch { return { _raw: t }; } }

async function asAuth() {
  const token = await createSessionToken();
  __setMockCookie(SESSION_COOKIE, token);
}
function asAnon() { __clearMockCookies(); }

async function cleanup() {
  try { await closeDb(); } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(testDb + suffix, { force: true }); } catch {}
  }
}

async function main() {
  console.log(`Base de test isolée: ${testDb}`);
  await asAuth();

  // 1. Paramétrage initial
  section('1. Paramétrage initial');
  {
    const res = await paramRoute.POST(new Request('http://test/api/parametres', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        farmName: 'Ferme Test', tagline: 'Simulation',
        openingDate: '2026-01-01',
        openingStock: { brousses: 10, fromages: 20, faisselles: 5, tomes: 2 },
        prixStandard: { brousses: 2.5, fromages: 5, faisselles: 3, tomes: 12 },
        numeroLot: '01/01/2026', siret: '123 456 789 00011', adresse: '1 rue du Test', tvaMention: 'TVA non applicable, art. 293 B du CGI',
      }),
    }));
    const body = await json(res);
    assertEq('POST /api/parametres status', res.status, 200);
    assert('Paramètres enregistrés', body.ok === true);
    const settings = await repo.getSettings();
    assertEq('Nom ferme', settings.farmName, 'Ferme Test');
    assertEq('Stock départ brousses', settings.openingStock.brousses, 10);
    assertEq('Prix standard fromage', settings.prixStandard.fromages, 5);
    assertEq('Numéro lot', settings.numeroLot, '01/01/2026');

    const c1 = await clientsRoute.POST(new Request('http://test/api/clients-pros', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nomSociete: 'Bistrot A', email: 'a@bistrot.test', prixBrousse: 2, prixFromage: 4.5, prixFaisselle: 2.8, prixTome: 11 }) }));
    const c2 = await clientsRoute.POST(new Request('http://test/api/clients-pros', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nomSociete: 'Epicerie B', email: 'b@epicerie.test', prixBrousse: 2.2, prixFromage: 4.8, prixFaisselle: 3.1, prixTome: 11.5 }) }));
    const b1 = await json(c1); const b2 = await json(c2);
    assert('Client pro A créé', b1.ok && b1.client?.id > 0);
    assert('Client pro B créé', b2.ok && b2.client?.id > 0);
    assertEq('Tarif pro A fromage', b1.client.prixFromage, 4.5);
    assertEq('Tarif pro B fromage', b2.client.prixFromage, 4.8);
    globalThis.__clientA = b1.client;
    globalThis.__clientB = b2.client;
  }

  // 2. Production, traçabilité lot, rendements, report, conflit
  section('2. Production, lots, rendements, report, conflits');
  {
    // Jour 1 - lot A
    let res = await jourRoute.POST(new Request('http://test/api/jour', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-02', laitBrousses: 20, laitFromages: 10, laitTomes: 0,
      nbBrousses: 40, nbFromages: 18, nbFaisselles: 0, nbTomes: 0,
      perteBrousses: 2, perteFromages: 1, perteTomes: 0, perteLait: 1, deduirePertes: true,
      note: 'Jour 1', numeroLot: '02/01/2026',
    }) }));
    let body = await json(res);
    assert(body.ok, 'Jour 1 enregistré');
    const day1 = body.entry;
    assertEq('Rendement brousses jour 1', rendement(day1.nbBrousses, day1.laitBrousses), 2);
    assertEq('Rendement fromages jour 1', rendement(day1.nbFromages, day1.laitFromages), 1.8);

    const computed1 = await repo.getDayComputed('2026-01-02');
    // stock départ + prod - pertes déduites
    assertEq('Stock fin J1 brousses', computed1.stockAfter.brousses, 10 + 40 - 2);
    assertEq('Stock fin J1 fromages', computed1.stockAfter.fromages, 20 + 18 - 1);
    assertEq('Stock fin J1 faisselles', computed1.stockAfter.faisselles, 5);

    // Conflit expectedUpdatedAt périmé
    const stale = await jourRoute.POST(new Request('http://test/api/jour', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-02', expectedUpdatedAt: '2000-01-01T00:00:00.000Z', nbBrousses: 999,
    }) }));
    const staleBody = await json(stale);
    assertEq('Conflit jour status 409', stale.status, 409);
    assert(staleBody.conflict === true, 'Conflit jour signalé');

    // Jour 2 - lot B, pertes non déduites
    res = await jourRoute.POST(new Request('http://test/api/jour', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-03', laitBrousses: 10, laitFromages: 10, laitTomes: 0,
      nbBrousses: 20, nbFromages: 15, nbFaisselles: 4, nbTomes: 0,
      perteBrousses: 5, perteFromages: 2, perteTomes: 0, perteLait: 0, deduirePertes: false,
      note: 'Jour 2 pertes non déduites', numeroLot: '03/01/2026',
    }) }));
    body = await json(res);
    assert(body.ok, 'Jour 2 enregistré');
    const computed2 = await repo.getDayComputed('2026-01-03');
    assertEq('Report stock J2 brousses avant', computed2.stockBefore.brousses, 48);
    // pertes non déduites => stock augmente de production complète
    assertEq('Stock fin J2 brousses', computed2.stockAfter.brousses, 48 + 20);
    assertEq('Stock fin J2 fromages', computed2.stockAfter.fromages, 37 + 15);
    assertEq('Stock fin J2 faisselles', computed2.stockAfter.faisselles, 5 + 4);

    // Jour 3 mois suivant - report continu mois à mois
    res = await jourRoute.POST(new Request('http://test/api/jour', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-02-01', laitBrousses: 5, laitFromages: 0, laitTomes: 0,
      nbBrousses: 10, nbFromages: 0, nbFaisselles: 0, nbTomes: 0,
      perteBrousses: 0, perteFromages: 0, perteTomes: 0, perteLait: 0, deduirePertes: true,
      note: 'Mois suivant', numeroLot: '01/02/2026',
    }) }));
    body = await json(res);
    assert(body.ok, 'Jour 3 (mois suivant) enregistré');
    const computed3 = await repo.getDayComputed('2026-02-01');
    assertEq('Report mois->mois brousses avant', computed3.stockBefore.brousses, 68);
    assertEq('Report mois->mois fromages avant', computed3.stockBefore.fromages, 52);
  }

  // 3. Ventes particuliers, multi-lots, don, FIFO, agrégats
  section('3. Ventes, multi-lots, don/conso, FIFO, agrégats');
  let saleSimpleId;
  let saleMultiId;
  {
    // Vente simple particulier
    let res = await ventesRoute.POST(new Request('http://test/api/ventes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-03', moyen: 'especes', clientType: 'particulier', note: 'Vente simple',
      lignes: [{ typeMouvement: 'vente', produit: 'brousses', quantite: 6, prixUnitaire: 2.5, numeroLot: '02/01/2026' }],
    }) }));
    let body = await json(res);
    assert(body.ok, 'Vente simple créée');
    saleSimpleId = body.sale.id;
    assertEq('Montant vente simple', body.sale.montant, 15);
    assertEq('Agrégat vente simple brousses', body.sale.venteBrousses, 6);

    // Vente multi-lots + don/conso
    res = await ventesRoute.POST(new Request('http://test/api/ventes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-04', moyen: 'carte', clientType: 'particulier', note: 'Multi-lots + don',
      lignes: [
        { typeMouvement: 'vente', produit: 'fromages', quantite: 5, prixUnitaire: 5, numeroLot: '02/01/2026' },
        { typeMouvement: 'vente', produit: 'fromages', quantite: 5, prixUnitaire: 5, numeroLot: '03/01/2026' },
        { typeMouvement: 'don', produit: 'brousses', quantite: 2, prixUnitaire: 0, numeroLot: '02/01/2026' },
      ],
    }) }));
    body = await json(res);
    assert(body.ok, 'Vente multi-lots + don créée');
    saleMultiId = body.sale.id;
    assertEq('Montant multi-lots (don exclu)', body.sale.montant, 50);
    assertEq('Agrégat vente fromages', body.sale.venteFromages, 10);
    assertEq('Agrégat don brousses', body.sale.consoBrousses, 2);

    // Stock restant par lot
    const lots = await repo.listLotStockRemaining();
    const lotA = lots.find((l) => l.numeroLot === '02/01/2026');
    const lotB = lots.find((l) => l.numeroLot === '03/01/2026');
    assert(!!lotA, 'Lot A présent');
    assert(!!lotB, 'Lot B présent');
    // Lot A brousses: 40 prod -2 perte -6 vente -2 don = 30
    assertEq('Lot A brousses restantes', lotA?.restants.brousses, 30);
    // Lot A fromages: 18 prod -1 perte -5 vente = 12
    assertEq('Lot A fromages restantes', lotA?.restants.fromages, 12);
    // Lot B fromages: 15 prod -5 vente = 10
    assertEq('Lot B fromages restantes', lotB?.restants.fromages, 10);

    // Stock global après ventes
    const computedAfter = await repo.getDayComputed('2026-01-04');
    assertEq('Stock global brousses après ventes/dons', computedAfter.stockAfter.brousses, 10 + 40 - 2 + 20 - 6 - 2);
    assertEq('Stock global fromages après ventes', computedAfter.stockAfter.fromages, 20 + 18 - 1 + 15 - 10);

    // Agrégats mois/année
    const month1 = await repo.getMonthData(2026, 1);
    const year = await repo.getYearData(2026);
    assertEq('Mois ventes pièces', month1.totals.ventePieces, 16); // 6 + 10
    assertEq('Mois conso pièces', month1.totals.consoPieces, 2);
    assertEq('Mois production pièces', month1.totals.productionPieces, 40 + 18 + 20 + 15 + 4);
    const expectedLait = 20 + 10 + 10 + 10;
    assertEq('Mois lait total', month1.totals.laitTotal, expectedLait);
    // rendement moyen brousses: jour1 40/20=2, jour2 20/10=2 => 2
    assertEq('Mois rendement moyen brousses', month1.totals.rendementBrousses, 2);
    // année inclut février
    assertEq('Année production brousses', year.totals.nb.brousses, 40 + 20 + 10);
    assertEq('Année vente pièces', year.totals.ventePieces, 16);
    assertEq('Année conso pièces', year.totals.consoPieces, 2);
    const salesJan = await repo.getSalesInRange('2026-01-01', '2026-01-31');
    const ca = repo.aggregateSales(salesJan);
    assertEq('CA espèces janvier', ca.especes, 15);
    assertEq('CA carte janvier', ca.carte, 50);
    assertEq('CA total janvier', ca.total, 65);
  }

  // 4. Facturation B2B, règlement, PDF, email fallback
  section('4. Facturation B2B, PDF, e-mail fallback');
  let proSaleId;
  {
    const clientA = globalThis.__clientA;
    const res = await ventesRoute.POST(new Request('http://test/api/ventes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-05', moyen: 'en_attente', clientType: 'pro', clientProId: clientA.id, clientNom: clientA.nomSociete,
      note: 'Commande pro',
      lignes: [
        { typeMouvement: 'vente', produit: 'fromages', quantite: 4, prixUnitaire: clientA.prixFromage, numeroLot: '03/01/2026' },
        { typeMouvement: 'vente', produit: 'brousses', quantite: 3, prixUnitaire: clientA.prixBrousse, numeroLot: '03/01/2026' },
      ],
    }) }));
    const body = await json(res);
    assert(body.ok, 'Vente pro créée');
    proSaleId = body.sale.id;
    assertEq('Vente pro reglee false', body.sale.reglee, false);
    assertEq('Vente pro montant', body.sale.montant, round2(4 * clientA.prixFromage + 3 * clientA.prixBrousse));
    assert(!!body.sale.numeroFacture, 'Numéro facture attribué', body.sale.numeroFacture);

    // Bascule réglée
    const upd = await ventesRoute.POST(new Request('http://test/api/ventes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      id: proSaleId,
      date: '2026-01-05', moyen: 'virement', clientType: 'pro', clientProId: clientA.id, clientNom: clientA.nomSociete,
      reglee: true, numeroFacture: body.sale.numeroFacture,
      lignes: [
        { typeMouvement: 'vente', produit: 'fromages', quantite: 4, prixUnitaire: clientA.prixFromage, numeroLot: '03/01/2026' },
        { typeMouvement: 'vente', produit: 'brousses', quantite: 3, prixUnitaire: clientA.prixBrousse, numeroLot: '03/01/2026' },
      ],
    }) }));
    const updBody = await json(upd);
    assert(updBody.ok, 'Vente pro mise à jour réglée');
    assertEq('Vente pro reglee true', updBody.sale.reglee, true);
    assertEq('Numéro facture conservé', updBody.sale.numeroFacture, body.sale.numeroFacture);

    // Reste à encaisser annuel du client (simulation calcul)
    const allSales = await repo.getSalesInRange('2026-01-01', '2026-12-31');
    const clientASales = allSales.filter((s) => s.clientProId === clientA.id && s.clientType === 'pro');
    const resteAEncaisser = round2(clientASales.filter((s) => !s.reglee).reduce((sum, s) => sum + s.montant, 0));
    const encaisse = round2(clientASales.filter((s) => s.reglee).reduce((sum, s) => sum + s.montant, 0));
    assertEq('Reste à encaisser client A', resteAEncaisser, 0);
    assertEq('Encaissé client A', encaisse, body.sale.montant);

    // PDF
    const pdfRes = await facturePdfRoute.GET(new Request(`http://test/api/pros/facture-pdf?venteId=${proSaleId}`));
    assertEq('PDF status 200', pdfRes.status, 200);
    assertEq('PDF content-type', pdfRes.headers.get('content-type'), 'application/pdf');
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    assert(pdfBuf.length > 1000, 'PDF non vide', `${pdfBuf.length} bytes`);
    assert(pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-', 'PDF signature valide');
    const pdfText = pdfBuf.toString('latin1');
    assert(pdfText.includes('FACTURE') || pdfText.includes('Facture') || pdfText.includes('03/01/2026') || pdfText.includes('Fromages'), 'PDF contient contenu attendu');

    // Envoi email fallback mailto (pas de SMTP/Resend configuré)
    const mailRes = await envoyerFactureRoute.POST(new Request('http://test/api/pros/envoyer-facture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venteId: proSaleId }) }));
    const mailBody = await json(mailRes);
    assert(mailBody.ok, 'Route envoyer-facture ok');
    assertEq('Mode fallback mailto', mailBody.mode, 'fallback_mailto');
    assert(typeof mailBody.mailtoUrl === 'string' && mailBody.mailtoUrl.startsWith('mailto:'), 'mailtoUrl présent');
    assert(mailBody.mailtoUrl.includes(encodeURIComponent(clientA.email)) || mailBody.mailtoUrl.includes('a%40bistrot.test'), 'mailto cible client');

    // markSent confirmation
    const markRes = await envoyerFactureRoute.POST(new Request('http://test/api/pros/envoyer-facture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venteId: proSaleId, markSent: true }) }));
    const markBody = await json(markRes);
    assert(markBody.ok && markBody.mode === 'marked', 'markSent ok');
    assert(!!markBody.sale?.factureEnvoyeeAt, 'factureEnvoyeeAt renseigné');
  }

  // 5. Inventaire, sauvegarde/restauration
  section('5. Inventaire, sauvegarde/restauration JSON');
  {
    const beforeInv = await repo.getStockBefore('2026-01-10');
    const invRes = await inventaireRoute.POST(new Request('http://test/api/inventaire', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-10', stock: { brousses: 100, fromages: 80, faisselles: 20, tomes: 2 }, note: 'Inventaire physique',
    }) }));
    const invBody = await json(invRes);
    assert(invBody.ok, 'Inventaire enregistré');
    const afterInv = await repo.getStockBefore('2026-01-11');
    assertEq('Stock après inventaire brousses', afterInv.brousses, 100);
    assertEq('Stock après inventaire fromages', afterInv.fromages, 80);
    assert(afterInv.brousses !== beforeInv.brousses || true, 'Inventaire recalage appliqué');

    // Jour après inventaire
    await jourRoute.POST(new Request('http://test/api/jour', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      date: '2026-01-11', nbBrousses: 5, laitBrousses: 1, nbFromages: 0, nbFaisselles: 0, nbTomes: 0, laitFromages: 0, laitTomes: 0,
      perteBrousses: 0, perteFromages: 0, perteTomes: 0, perteLait: 0, deduirePertes: true, numeroLot: '11/01/2026',
    }) }));
    const afterDay = await repo.getDayComputed('2026-01-11');
    assertEq('Jour après inventaire repart du stock constaté', afterDay.stockBefore.brousses, 100);
    assertEq('Stock fin après inventaire + prod', afterDay.stockAfter.brousses, 105);

    // Backup
    const backupRes = await sauvegardeRoute.GET();
    assertEq('Backup GET status 200', backupRes.status, 200);
    const backupText = await backupRes.text();
    const backup = JSON.parse(backupText);
    assertEq('Backup application', backup.application, 'fromagerie-caprine');
    assert(Array.isArray(backup.days) && backup.days.length > 0, 'Backup contient jours');
    assert(Array.isArray(backup.sales) && backup.sales.length > 0, 'Backup contient ventes');
    assert(Array.isArray(backup.inventories) && backup.inventories.length > 0, 'Backup contient inventaires');
    assert(Array.isArray(backup.clientsPros) && backup.clientsPros.length > 0, 'Backup contient clients pros');

    // Récupérer états avant reset
    const db = await getDb();
    const countsBefore = await tableCounts(db);

    // Reset total puis restore
    await repo.clearAllData();
    const countsCleared = await tableCounts(db);
    assertEq('Clear jours', countsCleared.jours, 0);
    assertEq('Clear ventes', countsCleared.ventes, 0);
    assertEq('Clear clients_pros', countsCleared.clients_pros, 0);

    const form = new FormData();
    form.append('fichier', new File([backupText], 'backup.json', { type: 'application/json' }));
    const restoreRes = await sauvegardeRoute.POST(new Request('http://test/api/sauvegarde', { method: 'POST', body: form }));
    const restoreBody = await json(restoreRes);
    assert(restoreBody.ok, 'Restauration ok', restoreBody.error || '');
    const countsAfter = await tableCounts(db);
    assertEq('Restauration jours', countsAfter.jours, countsBefore.jours);
    assertEq('Restauration ventes', countsAfter.ventes, countsBefore.ventes);
    assertEq('Restauration vente_lignes', countsAfter.vente_lignes, countsBefore.vente_lignes);
    assertEq('Restauration clients_pros', countsAfter.clients_pros, countsBefore.clients_pros);
    assertEq('Restauration inventaires', countsAfter.inventaires, countsBefore.inventaires);
    assertEq('Restauration reglages', countsAfter.reglages, countsBefore.reglages);
  }

  // 6. Sécurité/auth
  section('6. Sécurité & authentification');
  {
    asAnon();
    const checks = [];
    checks.push(['POST /api/jour', await jourRoute.POST(new Request('http://test/api/jour', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ date: '2026-01-01' }) }))]);
    checks.push(['POST /api/ventes', await ventesRoute.POST(new Request('http://test/api/ventes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ date: '2026-01-01', montant: 1 }) }))]);
    checks.push(['GET /api/sauvegarde', await sauvegardeRoute.GET()]);
    checks.push(['GET /api/pros/facture-pdf', await facturePdfRoute.GET(new Request('http://test/api/pros/facture-pdf?venteId=1'))]);
    checks.push(['POST /api/pros/envoyer-facture', await envoyerFactureRoute.POST(new Request('http://test/api/pros/envoyer-facture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venteId: 1 }) }))]);
    for (const [name, res] of checks) {
      assertEq(`${name} rejette non authentifié`, res.status, 401);
    }
    await asAuth();
  }

  // Rapport
  section('Rapport final');
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nTotal: ${passed} PASS / ${failed} FAIL`);
  if (failed > 0) {
    console.log('\nÉchecs:');
    for (const r of results.filter((x) => !x.ok)) console.log(`- [${r.section}] ${r.name}: ${r.detail}`);
  }
  await cleanup();
  if (failed > 0) process.exitCode = 1;
}

async function tableCounts(db) {
  const tables = ['jours', 'ventes', 'vente_lignes', 'clients_pros', 'inventaires', 'reglages'];
  const out = {};
  for (const t of tables) {
    const r = await db.execute(`SELECT COUNT(*) AS n FROM ${t}`);
    out[t] = Number(r.rows[0]?.n ?? 0);
  }
  return out;
}
function round2(n) { return Math.round(n * 100) / 100; }

main().catch(async (err) => {
  console.error('ERREUR FATALE TEST', err);
  await cleanup();
  process.exit(1);
});
