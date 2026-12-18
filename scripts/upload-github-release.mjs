import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from './load-env.mjs'
import { syncInstallerMetadata } from './installer-metadata.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
loadEnv(root)
const repo = 'ecuellara/PolliStream-Downloads'
const tag = 'downloads'
const generatedPath = join(root, 'src', 'data', 'installers.generated.json')
const installersDir = resolve(root, process.env.INSTALLERS_DIR ?? 'installers')
const platforms = ['lg', 'samsung', 'samsung-modern', 'android', 'android-tv', 'windows', 'roku', 'macos', 'ios', 'installer']
const dryRun = process.argv.includes('--dry-run')
const prune = process.argv.includes('--prune')
const gh = process.platform === 'win32' ? 'gh.exe' : 'gh'
const generated = JSON.parse(readFileSync(generatedPath, 'utf8'))

// `gh release upload file#name` sets the asset *label*, not its name, which
// leaves duplicate assets behind. Stage every file under its final asset name
// so the upload replaces the previous asset cleanly.
const stagingDir = join(installersDir, '.upload-staging')
rmSync(stagingDir, { recursive: true, force: true })
mkdirSync(stagingDir, { recursive: true })

const expectedNames = new Set()
const assets = platforms.flatMap((slug) => {
  const entry = generated[slug]
  if (!entry?.available || !entry.fileName) return []
  if (!entry.sourcePath) throw new Error(`Missing source path for ${slug} installer.`)
  const file = join(installersDir, entry.sourcePath)
  if (!existsSync(file)) throw new Error(`Missing synchronized installer: ${file}`)
  const sourceVersion = /(\d+\.\d+\.\d+)/.exec(entry.source ?? '')?.[1]
  if (sourceVersion && sourceVersion !== entry.version) {
    throw new Error(
      `Generated ${slug} version ${entry.version} does not match source file ${entry.source}.`,
    )
  }
  const actualSha256 = sha256File(file)
  if (actualSha256 !== entry.sha256) {
    throw new Error(`Generated checksum for ${slug} does not match ${entry.source}.`)
  }
  expectedNames.add(entry.fileName)
  return [{ name: entry.fileName, file, sha256: entry.sha256 }]
})

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// electron-updater necesita el blockmap junto al .exe y, opcionalmente, el
// latest.yml en la propia release (feed genérico de respaldo). El landing
// publica su propio latest.yml con URLs absolutas a estos assets estables.
const windowsEntry = generated.windows
if (windowsEntry?.available && windowsEntry.sourcePath) {
  const winExe = join(installersDir, windowsEntry.sourcePath)
  const blockmap = `${winExe}.blockmap`
  if (existsSync(blockmap)) {
    const name = 'pollistream-windows.exe.blockmap'
    expectedNames.add(name)
    assets.push({ name, file: blockmap, sha256: sha256File(blockmap) })
  } else {
    console.warn(`[github] Falta el blockmap de Windows: ${blockmap}`)
  }
  const feed = join(root, 'public', 'updates', 'windows', 'latest.yml')
  if (existsSync(feed)) {
    expectedNames.add('latest.yml')
    assets.push({ name: 'latest.yml', file: feed, sha256: sha256File(feed) })
  } else {
    console.warn('[github] Falta public/updates/windows/latest.yml: ejecuta npm run sync-installers.')
  }
}

if (assets.length === 0) {
  rmSync(stagingDir, { recursive: true, force: true })
  throw new Error('No available installer files to upload.')
}

const listAssets = () =>
  JSON.parse(
    execFileSync(gh, ['release', 'view', tag, '--repo', repo, '--json', 'assets'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  ).assets

try {
  if (dryRun) {
    console.log(
      `[dry-run] Upload ${assets.map((asset) => asset.name).join(', ')} to ${repo} release ${tag}`,
    )
    if (prune) console.log(`[dry-run] Prune assets not named: ${[...expectedNames].join(', ')}`)
  } else {
    let releaseExists = false
    try {
      execFileSync(gh, ['release', 'view', tag, '--repo', repo], { cwd: root, stdio: 'ignore' })
      releaseExists = true
    } catch {
      releaseExists = false
    }

    // Re-uploading an identical asset resets its download count, so only send
    // the files whose checksum changed since the last release.
    const remote = releaseExists ? listAssets() : []
    const remoteDigests = new Map(
      remote.map((asset) => [asset.name, (asset.digest ?? '').replace(/^sha256:/, '')]),
    )
    const pending = assets.filter((asset) => remoteDigests.get(asset.name) !== asset.sha256)

    if (pending.length === 0) {
      console.log('[github] All installer assets are already up to date.')
    } else {
      const staged = pending.map((asset) => {
        const target = join(stagingDir, asset.name)
        copyFileSync(asset.file, target)
        return target
      })

      if (releaseExists) {
        execFileSync(gh, ['release', 'upload', tag, '--repo', repo, '--clobber', ...staged], {
          cwd: root,
          stdio: 'inherit',
        })
      } else {
        execFileSync(
          gh,
          [
            'release',
            'create',
            tag,
            '--repo',
            repo,
            '--title',
            'PolliStream installers',
            '--notes',
            'Public installer downloads for PolliStream.',
            ...staged,
          ],
          { cwd: root, stdio: 'inherit' },
        )
      }

      console.log(`[github] Uploaded: ${pending.map((asset) => asset.name).join(', ')}`)
    }

    if (prune) {
      const stale = listAssets().filter((asset) => !expectedNames.has(asset.name))
      for (const asset of stale) {
        console.log(`[github] Removing stale asset ${asset.name}`)
        execFileSync(
          gh,
          ['release', 'delete-asset', tag, asset.name, '--repo', repo, '--yes'],
          { cwd: root, stdio: 'inherit' },
        )
      }
    }

    const finalAssets = listAssets()
    const finalByName = new Map(finalAssets.map((asset) => [asset.name, asset]))
    for (const asset of assets) {
      const remote = finalByName.get(asset.name)
      if (!remote) throw new Error(`[github] Uploaded asset is missing from release: ${asset.name}`)
      const remoteDigest = (remote.digest ?? '').replace(/^sha256:/, '')
      if (!remoteDigest || remoteDigest !== asset.sha256) {
        throw new Error(`[github] Uploaded asset checksum does not match: ${asset.name}`)
      }
    }

    syncInstallerMetadata(root, generated)
    const finalNames = finalAssets.map((asset) => asset.name).sort()
    console.log(`[github] Release ${tag} assets: ${finalNames.join(', ')}`)
  }
} finally {
  rmSync(stagingDir, { recursive: true, force: true })
}
