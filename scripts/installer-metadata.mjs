import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const productSlugs = [
  'lg',
  'samsung',
  'samsung-modern',
  'android',
  'android-tv',
  'windows',
  'roku',
  'macos',
  'ios',
]

function replaceField(block, field, value, slug) {
  const pattern = new RegExp(`(^    ${field}: ')[^']*(',$)`, 'm')
  const matches = block.match(pattern)
  if (!matches) throw new Error(`Missing ${field} metadata for ${slug} in src/data/products.ts.`)
  return block.replace(pattern, `$1${value}$2`)
}

export function syncInstallerMetadata(root, generated) {
  const productsPath = join(root, 'src', 'data', 'products.ts')
  const source = readFileSync(productsPath, 'utf8')
  let updated = source

  for (const slug of productSlugs) {
    const entry = generated[slug]
    if (!entry?.available) continue
    if (!entry.version || !entry.size || !entry.sha256 || !entry.fileName || !entry.source) {
      throw new Error(`Incomplete generated installer metadata for ${slug}.`)
    }

    const sourceVersion = /(\d+\.\d+\.\d+)/.exec(entry.source)?.[1]
    if (sourceVersion && sourceVersion !== entry.version) {
      throw new Error(
        `Generated ${slug} version ${entry.version} does not match source file ${entry.source}.`,
      )
    }

    const blockPattern = new RegExp(
      `(^  ['"]?${slug}['"]?: \\{\\r?\\n)([\\s\\S]*?)(^  \\},\\r?$)`,
      'm',
    )
    const block = blockPattern.exec(updated)
    if (!block) throw new Error(`Missing ${slug} download configuration in src/data/products.ts.`)

    let fields = block[2]
    const currentVersion = /^    version: '([^']*)',$/m.exec(fields)?.[1]
    fields = replaceField(fields, 'version', entry.version, slug)
    fields = replaceField(fields, 'size', entry.size, slug)
    fields = replaceField(fields, 'sha256', entry.sha256, slug)
    fields = replaceField(fields, 'fileName', entry.fileName, slug)
    if (currentVersion !== entry.version) {
      fields = replaceField(fields, 'updated', new Date().toISOString().slice(0, 7), slug)
    }

    updated =
      updated.slice(0, block.index) +
      block[1] +
      fields +
      block[3] +
      updated.slice(block.index + block[0].length)
  }

  if (updated !== source) {
    writeFileSync(productsPath, updated)
    console.log('[github] Updated landing metadata in src/data/products.ts.')
  } else {
    console.log('[github] Landing metadata is already up to date.')
  }
}
