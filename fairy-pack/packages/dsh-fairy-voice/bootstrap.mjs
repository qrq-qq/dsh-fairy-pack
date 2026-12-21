/**
 * 首次启动时自举语音运行时。
 *
 * 设计：运行时由分发者打成 zip 放在任意可下载地址，包内根目录必须有
 * fairy-runtime.json 描述相对路径；模型另打一个 zip，同样由清单描述。
 * 这样插件本身不必知道 GPT-SoVITS 的目录结构，换版本只换 zip。
 *
 * 全流程按流处理：运行时拼起来是 2.25 GB，任何 readFile / Buffer.concat
 * 都会撞上 Node 的单次读取上限（2 GiB）而失败，所以下载、拼接、校验、
 * 解包都不把整包读进内存。
 *
 * runtime: {
 *   enabled: boolean, url, sha256, root,
 *   modelUrl, modelSha256, modelRoot
 * }
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createInflateRaw } from 'node:zlib'
import { Readable, PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const CHUNK = 1 << 20
const HERE = dirname(fileURLToPath(import.meta.url))
const ASSETS_DIR = join(HERE, 'assets')
const BUNDLED_MODEL = join(ASSETS_DIR, 'fairy-model.zip')

/**
 * 分卷下载，带断点续传。
 *
 * 每一卷先写到 `<dest>.pN`，中断后下次从已有字节数继续（HTTP Range）。
 * 全部到齐后按顺序流式拼成 `dest`、边拼边算 sha256、删除分卷。
 * 单连接是刻意的：并行分片在这类 CDN 上收益不稳定，而续传能救回最常见的失败——
 * 下到 90% 断线。
 */
async function download(url, dest, log, expectSha) {
  const parts = Array.isArray(url) ? url : [url]
  await mkdir(dirname(dest), { recursive: true })

  let totalHave = 0
  for (let i = 0; i < parts.length; i += 1) {
    const tmp = dest + '.p' + i
    const label = parts.length > 1 ? '第 ' + (i + 1) + '/' + parts.length + ' 段 ' : ''
    let have = 0
    try { have = (await stat(tmp)).size } catch { have = 0 }
    let resumed = have > 0
    let guard = 0
    while (guard < 3) {
      guard += 1
      const headers = have > 0 ? { Range: 'bytes=' + have + '-' } : {}
      const res = await fetch(parts[i], { redirect: 'follow', headers })
      if (res.status === 416) break
      if (!res.ok || res.body === null) throw new Error('下载失败 HTTP ' + res.status + '：' + parts[i])
      if (have > 0 && res.status !== 206) {
        // 服务端不认 Range，只能整卷重来
        await rm(tmp, { force: true })
        have = 0
        resumed = false
        continue
      }
      if (resumed) await log(label + '续传自 ' + (have / 1048576).toFixed(1) + ' MB')
      const out = createWriteStream(tmp, { flags: have > 0 ? 'a' : 'w' })
      let got = have
      let lastLog = got
      const source = Readable.fromWeb(res.body)
      source.on('data', (chunk) => {
        got += chunk.length
        if (got - lastLog > 64 * CHUNK) {
          lastLog = got
          void log(label + '下载中 ' + (got / 1048576).toFixed(1) + ' MB')
        }
      })
      await new Promise((resolve, reject) => {
        source.on('end', resolve)
        source.on('error', reject)
        source.pipe(out)
      })
      have = (await stat(tmp)).size
      break
    }
    totalHave += have
  }

  // 拼接并校验：逐卷流式写入，边写边喂 hash，内存里只留一个块。
  const hash = createHash('sha256')
  const out = createWriteStream(dest)
  for (let i = 0; i < parts.length; i += 1) {
    const tmp = dest + '.p' + i
    await new Promise((resolve, reject) => {
      const src = createReadStream(tmp)
      src.on('data', (chunk) => hash.update(chunk))
      src.on('error', reject)
      src.on('end', resolve)
      src.pipe(out, { end: false })
    })
  }
  await new Promise((resolve, reject) => { out.end(); out.on('finish', resolve); out.on('error', reject) })
  const sha = hash.digest('hex')
  if (expectSha && sha.toLowerCase() !== String(expectSha).toLowerCase()) {
    throw new Error('校验失败：期望 ' + expectSha + '，实际 ' + sha)
  }
  for (let i = 0; i < parts.length; i += 1) await rm(dest + '.p' + i, { force: true })
  return { bytes: totalHave, sha256: sha }
}

/**
 * 极简 zip 解包：只处理 stored 与 deflate，够用于发布包。
 *
 * 只把中央目录读进内存（几条几十 KB），每个条目的数据用带偏移的读流直接
 * 喂给 inflate，落盘时也是流——所以包体超过 2 GiB 也能解。
 */
export async function unzip(zipPath, destDir) {
  const size = (await stat(zipPath)).size
  const handle = await open(zipPath, 'r')
  /* handle.read may return short; every positional read has to be filled. */
  const readExactly = async (buffer, position) => {
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset)
      if (bytesRead <= 0) throw new Error('zip 读取中断：' + zipPath)
      offset += bytesRead
    }
    return buffer
  }
  try {
    const tailLen = Math.min(size, 66 * 1024)
    const tail = Buffer.alloc(tailLen)
    await readExactly(tail, size - tailLen)

    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    }
    if (eocd < 0) throw new Error('不是有效的 zip：' + zipPath)

    const total = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    /* A ZIP64 *directory* (the record itself moved out of 32-bit range) is still
       out of scope; per-entry ZIP64 fields are handled below. */
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 目录：' + zipPath)
    }

    const cd = Buffer.alloc(cdSize)
    if (cdSize > 0) await readExactly(cd, cdOffset)

    const entries = []
    let ptr = 0
    for (let n = 0; n < total; n += 1) {
      if (ptr + 46 > cd.length || cd.readUInt32LE(ptr) !== 0x02014b50) throw new Error('zip 目录损坏')
      const method = cd.readUInt16LE(ptr + 10)
      const nameLen = cd.readUInt16LE(ptr + 28)
      const extraLen = cd.readUInt16LE(ptr + 30)
      const commentLen = cd.readUInt16LE(ptr + 32)
      const name = cd.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8').replace(/\\/g, '/')

      let compSize = cd.readUInt32LE(ptr + 20)
      let localOff = cd.readUInt32LE(ptr + 42)
      /* Writers switch an entry to ZIP64 once its own numbers outgrow 32 bits,
         and Python does it for entries that merely follow a >2 GiB one: the real
         values then live in the 0x0001 extra field, in this fixed order. */
      if (compSize === 0xffffffff || localOff === 0xffffffff) {
        const extra = cd.subarray(ptr + 46 + nameLen, ptr + 46 + nameLen + extraLen)
        let ep = 0
        while (ep + 4 <= extra.length) {
          const tag = extra.readUInt16LE(ep)
          const len = extra.readUInt16LE(ep + 2)
          if (tag === 0x0001) {
            let q = ep + 4
            if (cd.readUInt32LE(ptr + 24) === 0xffffffff) q += 8 // uncompressed size
            if (compSize === 0xffffffff && q + 8 <= ep + 4 + len) { compSize = Number(extra.readBigUInt64LE(q)); q += 8 }
            if (localOff === 0xffffffff && q + 8 <= ep + 4 + len) { localOff = Number(extra.readBigUInt64LE(q)) }
            break
          }
          ep += 4 + len
        }
      }

      entries.push({ method, compSize, localOff, name })
      ptr += 46 + nameLen + extraLen + commentLen
    }

    await mkdir(destDir, { recursive: true })
    const rootResolved = resolve(destDir)
    for (const e of entries) {
      const target = resolve(destDir, e.name)
      if (!target.startsWith(rootResolved)) throw new Error('zip 路径越界：' + e.name)
      if (e.name.endsWith('/')) { await mkdir(target, { recursive: true }); continue }

      const lh = Buffer.alloc(30)
      await readExactly(lh, e.localOff)
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('zip 本地头损坏：' + e.name)
      const dataStart = e.localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28)

      await mkdir(dirname(target), { recursive: true })
      if (e.compSize === 0) { await writeFile(target, Buffer.alloc(0)); continue }
      if (e.method !== 0 && e.method !== 8) throw new Error('不支持的压缩方式 ' + e.method + '：' + e.name)

      const source = createReadStream(zipPath, { start: dataStart, end: dataStart + e.compSize - 1 })
      const sink = createWriteStream(target)
      if (e.method === 8) await pipeline(source, createInflateRaw(), sink)
      else await pipeline(source, new PassThrough(), sink)
    }
    return entries.length
  } finally {
    await handle.close()
  }
}

async function fileSha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function exists(path) {
  try { return (await stat(path)).isFile() } catch { return false }
}

function absolute(root, rel) { return rel === undefined || rel === '' ? '' : resolve(root, rel) }

async function dirExists(path) {
  try { return (await stat(path)).isDirectory() } catch { return false }
}

/** 随插件分发的一键安装包运行时分卷，按 partNN 数字顺序排列。 */
async function bundledRuntimeParts() {
  let names
  try { names = await readdir(ASSETS_DIR) } catch { return [] }
  const parts = names
    .filter((name) => /^fairy-runtime\.zip\.part\d+$/.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  if (parts.length > 0) return parts.map((name) => join(ASSETS_DIR, name))
  return names.includes('fairy-runtime.zip') ? [join(ASSETS_DIR, 'fairy-runtime.zip')] : []
}

/**
 * 把内置分卷按顺序流式拼成 zip，边拼边算 sha256。2.25 GB 的运行时不能
 * 整包读进内存；校验失败时删除拼到一半的文件，下一次启动可以安全重试。
 */
async function assembleParts(parts, dest, expectSha) {
  await mkdir(dirname(dest), { recursive: true })
  const hash = createHash('sha256')
  const out = createWriteStream(dest)
  let bytes = 0
  for (const part of parts) {
    await new Promise((resolvePart, reject) => {
      const src = createReadStream(part)
      src.on('data', (chunk) => { hash.update(chunk); bytes += chunk.length })
      src.on('error', reject)
      src.on('end', resolvePart)
      src.pipe(out, { end: false })
    })
  }
  await new Promise((resolveEnd, reject) => { out.end(); out.on('finish', resolveEnd); out.on('error', reject) })
  const sha = hash.digest('hex')
  if (expectSha && sha.toLowerCase() !== String(expectSha).toLowerCase()) {
    await rm(dest, { force: true })
    throw new Error('内置语音运行时校验失败：期望 ' + expectSha + '，实际 ' + sha)
  }
  return { bytes, sha256: sha }
}

/**
 * NLTK 的数据目录。
 *
 * 发布包清单里写的是 `voice-runtime/Python310/nltk_data`，实际解出来在根目录
 * `nltk_data/`。路径错了不会立刻报错：NLTK 只在遇到英文时找 cmudict /
 * averaged_perceptron_tagger，找不到就抛 LookupError，整段合成以
 * 400 tts failed 结束（本机 2026-10-25 的日志里就有这条）。所以按
 * 「清单路径可用 → 根目录兜底」的顺序解析。
 */
async function resolveNltkData(root, rel) {
  const wanted = absolute(root, rel)
  if (wanted !== '' && await dirExists(wanted)) return wanted
  const fallback = join(root, 'nltk_data')
  if (await dirExists(fallback)) return fallback
  return wanted
}


/**
 * 返回补齐了运行时路径的配置；不需要或无法自举时原样返回。
 * @param config 当前配置对象，读取 config.runtime
 * @param log 日志函数
 */
export async function ensureVoiceRuntime(config, log) {
  const runtime = config.runtime ?? {}
  if (runtime.enabled !== true) return config
  const root = runtime.root || ''
  if (root === '') throw new Error('runtime.root 未设置')

  const manifestPath = join(root, 'fairy-runtime.json')
  if (!(await exists(manifestPath))) {
    const zip = join(root, 'runtime.zip')
    const pre = join(root, 'fairy-runtime.zip')
    const bundled = await bundledRuntimeParts()
    let source = 'download'
    if (await exists(pre)) {
      // 手动下载的捷径：把 fairy-runtime.zip 放进 runtime 目录即可跳过下载
      await log('检测到已就位的 fairy-runtime.zip，跳过下载')
      await rm(zip, { force: true })
      await rename(pre, zip)
      source = 'preplaced'
    }
    else if (bundled.length > 0) {
      /*
       * 一键安装包把运行时分成两卷随语音插件分发：先拼成完整 zip 并核对
       * runtime.sha256，随后离线解包。只有没有内置分卷的轻量包才访问网络。
       */
      await log('检测到插件内置的语音运行时，开始校验并解包')
      const got = await assembleParts(bundled, zip, runtime.sha256)
      await log('内置语音运行时校验通过 ' + (got.bytes / 1048576).toFixed(1) + ' MB')
      source = 'bundled'
    }
    else {
      if (!runtime.url) throw new Error('运行时缺失且未配置 runtime.url')
      await log('首次启动：开始下载语音运行时')
      await download(runtime.url, zip, log, runtime.sha256)
    }
    if (source !== 'bundled' && runtime.sha256) {
      const real = await fileSha256(zip)
      if (real.toLowerCase() !== String(runtime.sha256).toLowerCase()) {
        await rm(zip, { force: true })
        throw new Error('运行时校验失败：期望 ' + runtime.sha256 + ' 实际 ' + real)
      }
    }
    const got = { bytes: (await stat(zip)).size }
    const prefix = source === 'bundled' ? '内置语音运行时已就位 ' : source === 'preplaced' ? '本地语音运行时已就位 ' : '下载完成 '
    await log(prefix + (got.bytes / 1048576).toFixed(1) + ' MB，开始解包')
    const n = await unzip(zip, root)
    await rm(zip, { force: true })
    await log('解包完成，' + n + ' 个条目')
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const next = { ...config }
  next.python = absolute(root, manifest.python)
  next.apiScript = absolute(root, manifest.apiScript)
  next.serviceDir = absolute(root, manifest.serviceDir)
  next.bertPath = absolute(root, manifest.bertPath)
  next.hubertPath = absolute(root, manifest.hubertPath)
  next.nltkData = await resolveNltkData(root, manifest.nltkData ?? '')

  const model = manifest.model ?? {}
  const modelRoot = runtime.modelRoot || join(root, 'models')
  const modelManifest = join(modelRoot, 'fairy-model.json')
  if (!(await exists(modelManifest))) {
    /*
     * 一键安装包把模型随语音插件分发：先校验这份内置 zip，再直接流式解包，
     * 不访问网络。已有模型清单时整段跳过，不覆盖用户自己换过的音色。
     * 没有内置文件的轻量 npm 包仍走原来的 model.url 下载。
     */
    if (await exists(BUNDLED_MODEL)) {
      await log('检测到插件内置的语音模型，开始校验并解包')
      const digest = await fileSha256(BUNDLED_MODEL)
      if (model.sha256 && digest.toLowerCase() !== String(model.sha256).toLowerCase()) {
        throw new Error('内置语音模型校验失败：期望 ' + model.sha256 + '，实际 ' + digest)
      }
      await mkdir(modelRoot, { recursive: true })
      const n = await unzip(BUNDLED_MODEL, modelRoot)
      await log('内置语音模型解包完成，' + n + ' 个条目')
    }
    else if (model.url) {
      await log('开始下载语音模型')
      const zip = join(modelRoot, 'model.zip')
      const got = await download(model.url, zip, log)
      if (model.sha256 && got.sha256.toLowerCase() !== model.sha256.toLowerCase()) {
        await rm(zip, { force: true })
        throw new Error('模型校验失败')
      }
      await unzip(zip, modelRoot)
      await rm(zip, { force: true })
    }
  }
  if (await exists(modelManifest)) {
    const m = JSON.parse(await readFile(modelManifest, 'utf8'))
    next.t2sWeights = absolute(modelRoot, m.t2sWeights)
    next.vitsWeights = absolute(modelRoot, m.vitsWeights)
    next.refAudio = absolute(modelRoot, m.refAudio)
    next.refText = m.refText ?? next.refText
  }
  next.autoStart = true
  await log('运行时就绪：' + next.serviceDir)
  return next
}
