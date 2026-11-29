#!/usr/bin/env node
/**
 * Réinitialise la base de données.
 *
 *   npm run db:reset                 → supprime le fichier local (démo régénérée au démarrage)
 *   npm run db:reset -- --vide       → base vide locale (penser à DEMO_DATA=1)
 *   npm run db:reset -- --distant    → vide la base Turso configurée par les variables d'environnement
 *
 * Sécurité : `--distant` demande une confirmation explicite. En production,
 * ajoutez `--force` uniquement si vous avez compris l'impact.
 *
 * La suppression du fichier local n'a aucun effet si `TURSO_DATABASE_URL` est défini :
 * dans ce cas, utilisez `--distant` (ou « Effacer tout l'historique » dans les réglages).
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.FROMAGERIE_DATA_DIR || path.join(root, 'data');
const dbFile = process.env.FROMAGERIE_DB || path.join(dataDir, 'fromagerie.db');
const empty = process.argv.includes('--vide') || process.argv.includes('--empty');
const remote = process.argv.includes('--distant') || process.argv.includes('--remote');
const force = process.argv.includes('--force');

const remoteUrl = (process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL || '').trim();

async function confirmRemoteReset() {
  if (force) return true;
  if (!input.isTTY || !output.isTTY) {
    console.error(
      'Confirmation interactive impossible pour --distant.\n' +
        'Relancez depuis un terminal interactif, ou ajoutez --force si vous avez vérifié la cible.',
    );
    return false;
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log(`Cible distante : ${remoteUrl}`);
    console.log('Cette action supprimera les journées, ventes et réglages de la base distante.');
    const answer = await rl.question('Tapez SUPPRIMER pour confirmer : ');
    return answer.trim() === 'SUPPRIMER';
  } finally {
    rl.close();
  }
}

if (remote) {
  if (!remoteUrl) {
    console.error(
      'TURSO_DATABASE_URL absent : impossible de réinitialiser la base distante.\n' +
        'Définissez TURSO_DATABASE_URL et TURSO_AUTH_TOKEN, ou lancez le script sans --distant.',
    );
    process.exit(1);
  }

  if (process.env.NODE_ENV === 'production' && !force) {
    console.error(
      'Refus par sécurité : NODE_ENV=production avec --distant.\n' +
        'Ajoutez --force uniquement après vérification explicite de la base cible.',
    );
    process.exit(1);
  }

  const confirmed = await confirmRemoteReset();
  if (!confirmed) {
    console.error('Réinitialisation distante annulée.');
    process.exit(1);
  }

  const { createClient } = await import('@libsql/client');
  const db = createClient({ url: remoteUrl, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
  try {
    await db.execute('DELETE FROM jours');
    await db.execute('DELETE FROM ventes');
    await db.execute('DELETE FROM inventaires');
    await db.execute('DELETE FROM reglages');
    console.log(`Base distante vidée (jours, ventes, réglages) : ${remoteUrl}`);
    console.log('Au prochain démarrage : réglages recréés (stock de départ à 0).');
    console.log(
      '⚠ Si DEMO_DATA n’est pas à 0 côté hébergeur, un jeu de démonstration sera recréé.\n',
    );
  } finally {
    db.close();
  }
  process.exit(0);
}

for (const suffix of ['', '-wal', '-shm']) {
  const target = `${dbFile}${suffix}`;
  try {
    fs.rmSync(target, { force: true });
    console.log(`supprimé : ${path.relative(root, target)}`);
  } catch (err) {
    console.error(`impossible de supprimer ${target} :`, err.message);
  }
}

if (empty) {
  console.log('\nBase supprimée. Au prochain démarrage : base vide (stock de départ à 0).');
  console.log('Astuce : démarrez avec DEMO_DATA=0 pour éviter le jeu de démonstration.\n');
} else {
  console.log('\nBase supprimée. Au prochain démarrage : jeu de démonstration régénéré');
  console.log('(les deux mois précédents + le mois en cours jusqu’à la veille).\n');
}

if (remoteUrl) {
  console.log(
    '⚠ TURSO_DATABASE_URL est défini : l’application utilise la base distante, pas ce fichier local.\n' +
      '   Pour vider la base distante : npm run db:reset -- --distant\n',
  );
}
