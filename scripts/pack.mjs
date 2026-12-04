// Packs dist/ into muse-g2.ehpk.
//
// The Even app only lets a plugin reach origins listed in app.json. The
// committed list allows any Tailscale name on port 443. To reach another
// origin (a port, or your own domain), set MUSE_G2_ORIGIN and this script adds
// it to a build-only copy of app.json:
//
//   MUSE_G2_ORIGIN=https://my-box.my-tailnet.ts.net:8446 bun run pack
//
// The same value may sit in .env.local as a MUSE_G2_ORIGIN=... line.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))

function localOrigin() {
  if (process.env.MUSE_G2_ORIGIN) return process.env.MUSE_G2_ORIGIN
  const file = path.join(root, '.env.local')
  if (!fs.existsSync(file)) return ''
  const line = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.startsWith('MUSE_G2_ORIGIN='))
  return line ? line.slice('MUSE_G2_ORIGIN='.length).trim() : ''
}

const manifest = read('app.json')
const sdk = read('package.json').dependencies['@evenrealities/even_hub_sdk']
if (!/^\d+\.\d+\.\d+$/.test(sdk)) {
  console.error(`package.json must pin the SDK to an exact version, found "${sdk}"`)
  process.exit(1)
}

const extra = localOrigin()
if (extra) {
  let origin
  try {
    origin = new URL(extra)
  } catch {
    origin = null
  }
  if (!origin || origin.protocol !== 'https:' || origin.origin !== extra.replace(/\/+$/, '')) {
    console.error('MUSE_G2_ORIGIN must be an https origin with no path, like https://host.example:8446')
    process.exit(1)
  }
  const network = manifest.permissions.find((p) => p.name === 'network')
  if (!network.whitelist.includes(origin.origin)) network.whitelist.push(origin.origin)
}

const buildDir = path.join(root, 'build')
fs.mkdirSync(buildDir, { recursive: true })
const buildManifest = path.join(buildDir, 'app.json')
fs.writeFileSync(buildManifest, JSON.stringify(manifest, null, 2) + '\n')

const result = spawnSync(
  path.join(root, 'node_modules', '.bin', 'evenhub'),
  ['pack', buildManifest, 'dist', '-o', 'muse-g2.ehpk', '--sdk-ver', sdk],
  { cwd: root, stdio: 'inherit' },
)
if (result.status !== 0) process.exit(result.status ?? 1)
console.log(`\nmuse-g2.ehpk ${manifest.version} built against SDK ${sdk}${extra ? ' with one extra origin' : ''}.`)
