import { randomUUID } from 'node:crypto'
import { link, lstat, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const publicDirectory = await realpath(fileURLToPath(new URL('../public/', import.meta.url)))
const imageExtension = /\.(jpe?g|png|webp)$/i
const maxSide = 1800
const minimumSaving = 4 * 1024
const minimumSavingRatio = 0.10
const formatSize = (bytes) => bytes < 1024 * 1024
  ? `${(bytes / 1024).toFixed(1)} KiB`
  : `${(bytes / 1024 / 1024).toFixed(2)} MiB`

function isInsidePublic(filename) {
  const relative = path.relative(publicDirectory, filename)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function* findImages(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      yield* findImages(filename)
    } else if (entry.isFile() && imageExtension.test(entry.name)) {
      yield filename
    }
  }
}

async function* selectImages(inputs) {
  if (inputs.length === 0) {
    yield* findImages(publicDirectory)
    return
  }

  const filenames = new Set()
  for (const input of inputs) {
    const filename = await realpath(input)
    if (!isInsidePublic(filename) || !imageExtension.test(filename) || !(await stat(filename)).isFile()) {
      throw new Error(`Expected a JPEG, PNG or WebP file inside public: ${input}`)
    }
    filenames.add(filename)
  }
  yield* filenames
}

function resizeForWeb(image) {
  return image.rotate().resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
}

async function optimize(original) {
  const image = sharp(original)
  const { format, pages, depth } = await image.metadata()
  if (pages > 1 || depth !== 'uchar') return original

  // Decode by content to preserve the format even when the filename has a different extension.
  switch (format) {
    case 'png':
      return image.rotate().keepIccProfile().png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer()
    case 'jpeg':
      return resizeForWeb(image).jpeg({ quality: 85, mozjpeg: true }).toBuffer()
    case 'webp':
      return resizeForWeb(image).webp({ quality: 85, effort: 6 }).toBuffer()
    default:
      return original
  }
}

async function saveImage(filename, contents, original) {
  const temporary = path.join(path.dirname(filename), `.image-${randomUUID()}.tmp`)
  const mode = original ? (await stat(filename)).mode : 0o666
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode })
    if (original) {
      if (!original.equals(await readFile(filename))) throw new Error('File changed during optimization. Run again.')
      await rename(temporary, filename)
    } else {
      // A hard link publishes the completed file and fails if the destination already exists.
      await link(temporary, filename)
    }
  } finally {
    await rm(temporary, { force: true })
  }
}

async function importImages(inputs, write) {
  const [outputDirectory, ...sources] = inputs
  if (!outputDirectory || sources.length === 0) {
    throw new Error('Expected an output directory inside public followed by one or more source images.')
  }

  const directory = await realpath(outputDirectory)
  if (!isInsidePublic(directory) || !(await stat(directory)).isDirectory()) {
    throw new Error(`Expected an existing directory inside public: ${outputDirectory}`)
  }

  for (const source of sources) {
    const destination = path.join(directory, `${path.parse(source).name}.webp`)
    try {
      const existing = await lstat(destination).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (existing) throw new Error(`Destination already exists: ${path.relative(publicDirectory, destination)}`)

      const original = await readFile(source)
      const image = sharp(original)
      const { format, pages, depth, width, height } = await image.metadata()
      if (!['jpeg', 'png', 'webp'].includes(format) || pages > 1 || depth !== 'uchar') {
        throw new Error('Expected a single-frame, 8-bit JPEG, PNG or WebP image.')
      }

      const optimized = await resizeForWeb(image).webp({ quality: 82, effort: 6 }).toBuffer()
      let contents = optimized
      if (optimized.length >= original.length) {
        if (format !== 'webp' || Math.max(width, height) > maxSide) {
          console.log(`Skipped ${source}. WebP offers no size savings.`)
          continue
        }
        contents = original
      }
      if (write) await saveImage(destination, contents)
      const relative = path.relative(process.cwd(), destination)
      console.log(`${write ? 'Imported' : 'Would import'} ${relative} (${formatSize(original.length)} -> ${formatSize(contents.length)}).`)
    } catch (error) {
      console.error(`${source}: ${error.message}`)
      process.exitCode = 1
    }
  }
}

async function optimizeImages(inputs, write) {
  let total = 0
  let before = 0
  let saved = 0
  let optimizedCount = 0

  for await (const filename of selectImages(inputs)) {
    total++
    try {
      const original = await readFile(filename)
      before += original.length
      if (original.length <= minimumSaving) continue

      const optimized = await optimize(original)
      const savings = original.length - optimized.length
      if (savings < Math.max(minimumSaving, original.length * minimumSavingRatio)) continue

      if (write) await saveImage(filename, optimized, original)
      optimizedCount++
      saved += savings
      if (inputs.length > 0) {
        console.log(`${path.relative(publicDirectory, filename)}  -${formatSize(savings)}`)
      }
    } catch (error) {
      console.error(`${path.relative(publicDirectory, filename)}: ${error.message}`)
      process.exitCode = 1
    }
  }

  const percent = before ? ((saved / before) * 100).toFixed(1) : '0.0'
  console.log(`${write ? 'Optimized' : 'Can optimize'} ${optimizedCount}/${total} images.`)
  console.log(`${formatSize(before)} -> ${formatSize(before - saved)} (saving ${percent}%).`)
  if (!write && optimizedCount > 0) console.log('Run again with --write to apply the savings.')
}

async function main(args) {
  if (args.includes('--help')) {
    console.log('npm run images:optimize -- [--write] [public/image.jpg ...]')
    console.log('npm run images:import -- [--write] public/folder source.jpg [source.png ...]')
    console.log('Both commands preview changes unless you add --write.')
    return
  }

  const write = args.includes('--write')
  const inputs = args.filter((arg) => arg !== '--write')
  if (inputs[0] === '--import') {
    await importImages(inputs.slice(1), write)
  } else {
    await optimizeImages(inputs, write)
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
