// A local, unpublished build of @dqa-ai-solutions/app-runtime — for trying a change in an app before it
// is released. NOT the release path: that is devkit/release (gather, seal, checks, registry). This one
// only gathers the same shape the published package has, so an app can `npm install <tgz> --no-save`.
//
//   npm run build && ESBUILD=<path to esbuild package> node scripts/pack-local.mjs <version>
//
// Shape, as published: dist/index.js (+ calendar/, cascade-ledger/) bundling workflow-process and
// ontology-view; their types under dist/_types/<package>/; core-runtime and third-party packages stay
// external. Output: .pack-local/dqa-ai-solutions-app-runtime-<version>.tgz
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const version = process.argv[2]
if (!version) throw new Error('pack-local: give a version, e.g. 0.3.0-local.1')
const esbuild = (await import(process.env.ESBUILD ? pathToFileURL(join(process.env.ESBUILD, 'lib/main.js')).href : 'esbuild')).default

const OUT = join(ROOT, '.pack-local', 'package')
rmSync(join(ROOT, '.pack-local'), { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

const facade = join(ROOT, 'app/app-runtime')
const parts = { 'workflow-process': join(ROOT, 'app/workflow-process'), 'ontology-view': join(ROOT, 'app/ontology-view') }
for (const d of [facade, ...Object.values(parts)]) if (!existsSync(join(d, 'dist'))) throw new Error(`pack-local: ${d}/dist missing — run npm run build`)

// ── code ──
await esbuild.build({
  entryPoints: { index: join(facade, 'dist/index.js'), 'calendar/index': join(facade, 'dist/calendar/index.js'), 'cascade-ledger/index': join(facade, 'dist/cascade-ledger/index.js') },
  outdir: join(OUT, 'dist'),
  bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'node20',
  // Same compression as the release path (devkit/release/scripts/bundle-minify.mjs) — an app's tests that
  // record a kernel error message see the compressed names either way.
  minify: true, legalComments: 'none',
  chunkNames: 'chunks/[name]-[hash]',
  external: ['@dqa-ai-solutions/core-runtime', '@dqa-ai-solutions/core-runtime/*', 'fs-extra', 'js-yaml', 'node:*'],
  logLevel: 'warning',
})

// ── types ──
const walk = (d) => readdirSync(d).flatMap((n) => statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)])
const copyTypes = (from, to) => {
  for (const f of walk(from).filter((x) => x.endsWith('.d.ts'))) {
    const dest = join(to, relative(from, f))
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(f, dest)
  }
}
copyTypes(join(facade, 'dist'), join(OUT, 'dist'))
for (const [name, dir] of Object.entries(parts)) copyTypes(join(dir, 'dist'), join(OUT, 'dist/_types', name))
for (const f of walk(join(OUT, 'dist')).filter((x) => x.endsWith('.d.ts'))) {
  let text = readFileSync(f, 'utf8')
  for (const name of Object.keys(parts)) {
    let rel = relative(dirname(f), join(OUT, 'dist/_types', name, 'index.js'))
    if (!rel.startsWith('.')) rel = `./${rel}`
    text = text.replaceAll(`'@dqa-ai-solutions/${name}'`, `'${rel}'`).replaceAll(`"@dqa-ai-solutions/${name}"`, `"${rel}"`)
  }
  writeFileSync(f, text)
}

// ── manifest ──
const pkg = JSON.parse(readFileSync(join(facade, 'package.json'), 'utf8'))
const third = {}
for (const dir of [facade, ...Object.values(parts)]) {
  const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  for (const [k, v] of Object.entries(p.dependencies ?? {})) if (!k.startsWith('@dqa-ai-solutions/')) third[k] ??= v
}
delete pkg.scripts
delete pkg.devDependencies
pkg.version = version
pkg.dependencies = third
pkg.peerDependencies = { '@dqa-ai-solutions/core-runtime': pkg.peerDependencies?.['@dqa-ai-solutions/core-runtime'] ?? '^0.2.0' }
writeFileSync(join(OUT, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
for (const f of ['README.md', 'LICENSE', 'NOTICE']) if (existsSync(join(ROOT, f))) cpSync(join(ROOT, f), join(OUT, f))

const tgz = execFileSync('npm', ['pack', '--pack-destination', join(ROOT, '.pack-local')], { cwd: OUT, encoding: 'utf8' }).trim().split('\n').at(-1)
console.log(join(ROOT, '.pack-local', tgz))
