// npm run package: builds the publishable volante-kit-ui into pkg/, then `npm publish ./pkg` (or `npm pack ./pkg`; without
// the ./ npm reads `pkg` as a package name and `ui/pkg` as a GitHub repo).
//
//   pkg/dist/            the app, as `npm run build` makes it
//   pkg/server/main.mjs  the server bundled to JavaScript - Node does not strip TypeScript types under node_modules
//   pkg/bin/             the launcher, which picks server/main.mjs when there is no server/main.ts
//   pkg/package.json     this package's name and version, depending on the volante-kit of this checkout
//
// The server imports the kit as files of the checkout (../../core/..., ../../lib/...); in the bundle those imports
// become the volante-kit package's own exports (volante-kit/queue, volante-kit/config), so the dashboard reads queues
// with the kit code of the same version, and the kit keeps its files (config.schema.json, package.json) next to it.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { build } from 'vite';

const UI = resolve(import.meta.dirname, '..');
const KIT = resolve(UI, '..');
const PKG = join(UI, 'pkg');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const ui = readJson(join(UI, 'package.json'));
const kit = readJson(join(KIT, 'package.json'));

// The kit's files the server may import, by absolute path -> their export in the published kit.
const kitExports = new Map(
  Object.entries(kit.exports ?? {})
    .filter(([subpath, target]) => subpath !== './package.json' && typeof target === 'string')
    .map(([subpath, target]) => [join(KIT, target), `${kit.name}/${subpath.slice(2)}`]),
);

function kitAsDependency() {
  return {
    name: 'volante-kit-as-dependency',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source.startsWith('.') || !importer.startsWith(sep)) return null;
      const path = resolve(dirname(importer), source);
      if (kitExports.has(path)) return { id: kitExports.get(path), external: true };
      if (!path.startsWith(UI + sep)) {
        throw new Error(`${source} (imported by ${importer}) is outside ui/ and is not an export of ${kit.name} - add it to "exports" in ${join(KIT, 'package.json')}`);
      }
      return null;
    },
  };
}

rmSync(PKG, { recursive: true, force: true });
mkdirSync(PKG);

await build({
  root: UI,
  configFile: join(UI, 'vite.config.ts'),
  logLevel: 'warn',
  build: { outDir: join(PKG, 'dist'), emptyOutDir: true },
});

await build({
  root: UI,
  configFile: false,
  logLevel: 'warn',
  plugins: [kitAsDependency()],
  build: {
    ssr: join(UI, 'server', 'main.ts'),
    outDir: join(PKG, 'server'),
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    copyPublicDir: false,
    rolldownOptions: { output: { format: 'es', entryFileNames: 'main.mjs' } },
  },
});

cpSync(join(UI, 'bin'), join(PKG, 'bin'), { recursive: true });
cpSync(join(UI, 'README.md'), join(PKG, 'README.md'));
cpSync(join(KIT, 'LICENSE'), join(PKG, 'LICENSE'));

const manifest = {
  name: ui.name,
  version: ui.version,
  description: ui.description,
  type: 'module',
  license: kit.license,
  author: kit.author,
  homepage: ui.homepage,
  repository: ui.repository,
  bugs: ui.bugs,
  bin: ui.bin,
  engines: ui.engines,
  dependencies: { [kit.name]: kit.version },
  keywords: ['volante-kit', 'dashboard', 'claude-code', 'task-queue'],
};
writeFileSync(join(PKG, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`${ui.name} ${ui.version} (with ${kit.name} ${kit.version}) in ${PKG}
  try it:   npm pack ${PKG}   and   npx --package=./${ui.name}-${ui.version}.tgz ${Object.keys(ui.bin)[0]} --help
  publish:  npm publish ${PKG}   (after ${kit.name} ${kit.version} is on npm)`);
