import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(process.cwd());
const mocks = {
  'server-only': 'data:text/javascript,export default {}',
  'next/headers': pathToFileURL(path.join(root, 'scripts/test-mocks/next-headers.mjs')).href,
  'next/server': pathToFileURL(path.join(root, 'scripts/test-mocks/next-server.mjs')).href,
};

function tryFile(p) {
  const exts = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
  for (const ext of exts) {
    const f = p + ext;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier in mocks) {
    return { url: mocks[specifier], shortCircuit: true };
  }
  if (specifier.startsWith('@/')) {
    const f = tryFile(path.join(root, 'src', specifier.slice(2)));
    if (f) return { url: pathToFileURL(f).href, shortCircuit: true };
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
    const parent = context.parentURL;
    const baseDir = path.dirname(fileURLToPath(parent));
    const p = path.resolve(baseDir, specifier);
    const f = tryFile(p);
    if (f) return { url: pathToFileURL(f).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}