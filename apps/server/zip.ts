import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import { fail } from './util.js'

const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export interface ZipInputEntry {
  name: string
  data: Buffer
  mtime?: Date
  compress?: boolean
}

export interface ZipEntry {
  name: string
  data: Buffer
  compressedSize: number
  uncompressedSize: number
}

export interface ReadZipOptions {
  maxEntries?: number
  maxEntryBytes?: number
  maxTotalBytes?: number
  filter?: (name: string) => boolean
}

const LOCAL_HEADER_SIG = 0x04034b50
const CENTRAL_DIR_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const UTF8_FLAG = 0x0800
const METHOD_STORE = 0
const METHOD_DEFLATE = 8

const DEFAULT_MAX_ENTRIES = 50_000
const DEFAULT_MAX_ENTRY_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 384 * 1024 * 1024

function toDosTimeDate(date: Date): { time: number; date: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()))
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hours = date.getHours()
  const minutes = date.getMinutes()
  const seconds = date.getSeconds()
  return {
    time: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  }
}

export function normalizeZipPath(raw: string): string {
  if (!raw || raw.includes('\0')) fail(400, '迁移包包含非法文件路径')
  const normalized = raw.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    fail(400, '迁移包包含非法绝对路径：' + raw)
  }
  const parts = normalized.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') fail(400, '迁移包包含越权路径：' + raw)
    if (/[<>:"|?*\x00-\x1f]/.test(part) || WINDOWS_RESERVED_NAMES.test(part)) {
      fail(400, '迁移包包含非法跨平台文件名：' + raw)
    }
    out.push(part)
  }
  if (!out.length) fail(400, '迁移包包含空文件路径')
  return out.join('/')
}

export interface ZipFileSourceEntry {
  name: string
  filePath?: string
  data?: Buffer
  mtime?: Date
  compress?: boolean
}

/**
 * Stream-write a ZIP archive directly to disk one file at a time so large exports
 * do not hold 3x full-archive buffers in V8 heap (prevents OOM in 512MB containers).
 */
export function writeZipToFile(outPath: string, entries: ZipFileSourceEntry[]): void {
  if (entries.length > 0xfffe) {
    fail(400, '迁移包文件数量超出标准 ZIP 上限')
  }
  mkdirSync(dirname(outPath), { recursive: true })
  const fd = openSync(outPath, 'w', 0o600)
  const centralParts: Buffer[] = []
  const seen = new Set<string>()
  let offset = 0
  try {
    for (const entry of entries) {
      const cleanName = normalizeZipPath(entry.name)
      if (seen.has(cleanName)) fail(500, '迁移包存在重复路径：' + cleanName)
      seen.add(cleanName)

      const nameBuf = Buffer.from(cleanName, 'utf8')
      const raw = entry.data ?? (entry.filePath ? readFileSync(entry.filePath) : Buffer.alloc(0))
      const checksum = crc32(raw) >>> 0

      let method = METHOD_STORE
      let payload = raw
      if (entry.compress !== false && raw.byteLength >= 64) {
        const deflated = deflateRawSync(raw, { level: 6 })
        if (deflated.byteLength < raw.byteLength) {
          method = METHOD_DEFLATE
          payload = deflated
        }
      }
      if (raw.byteLength > 0xfffffffe || payload.byteLength > 0xfffffffe) {
        fail(400, '单个文件体积超出标准 ZIP 上限：' + cleanName)
      }

      const { time, date } = toDosTimeDate(entry.mtime ?? new Date())
      const localHeader = Buffer.allocUnsafe(30)
      localHeader.writeUInt32LE(LOCAL_HEADER_SIG, 0)
      localHeader.writeUInt16LE(20, 4)
      localHeader.writeUInt16LE(UTF8_FLAG, 6)
      localHeader.writeUInt16LE(method, 8)
      localHeader.writeUInt16LE(time, 10)
      localHeader.writeUInt16LE(date, 12)
      localHeader.writeUInt32LE(checksum, 14)
      localHeader.writeUInt32LE(payload.byteLength, 18)
      localHeader.writeUInt32LE(raw.byteLength, 22)
      localHeader.writeUInt16LE(nameBuf.byteLength, 26)
      localHeader.writeUInt16LE(0, 28)

      writeSync(fd, localHeader)
      writeSync(fd, nameBuf)
      if (payload.byteLength > 0) writeSync(fd, payload)

      const centralHeader = Buffer.allocUnsafe(46)
      centralHeader.writeUInt32LE(CENTRAL_DIR_SIG, 0)
      centralHeader.writeUInt16LE((3 << 8) | 20, 4)
      centralHeader.writeUInt16LE(20, 6)
      centralHeader.writeUInt16LE(UTF8_FLAG, 8)
      centralHeader.writeUInt16LE(method, 10)
      centralHeader.writeUInt16LE(time, 12)
      centralHeader.writeUInt16LE(date, 14)
      centralHeader.writeUInt32LE(checksum, 16)
      centralHeader.writeUInt32LE(payload.byteLength, 20)
      centralHeader.writeUInt32LE(raw.byteLength, 24)
      centralHeader.writeUInt16LE(nameBuf.byteLength, 28)
      centralHeader.writeUInt16LE(0, 30)
      centralHeader.writeUInt16LE(0, 32)
      centralHeader.writeUInt16LE(0, 34)
      centralHeader.writeUInt16LE(0, 36)
      centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38)
      centralHeader.writeUInt32LE(offset, 42)

      centralParts.push(centralHeader, nameBuf)

      offset += localHeader.byteLength + nameBuf.byteLength + payload.byteLength
      if (offset > 0xfffffffe) {
        fail(400, '迁移包总大小超出标准 ZIP 上限')
      }
    }

    const centralDir = Buffer.concat(centralParts)
    const eocd = Buffer.allocUnsafe(22)
    eocd.writeUInt32LE(EOCD_SIG, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(centralDir.byteLength, 12)
    eocd.writeUInt32LE(offset, 16)
    eocd.writeUInt16LE(0, 20)

    if (centralDir.byteLength > 0) writeSync(fd, centralDir)
    writeSync(fd, eocd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Extract matching entries directly from a ZIP file on disk without loading the entire archive
 * or all uncompressed entries into memory simultaneously.
 */
export function extractZipFileEntries(
  zipPath: string,
  onEntry: (name: string, data: Buffer) => void,
  opts: ReadZipOptions = {},
): void {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxEntryBytes = opts.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const fileSize = statSync(zipPath).size
  if (fileSize < 22) fail(400, '无效的 ZIP 迁移包')

  const fd = openSync(zipPath, 'r')
  try {
    const tailLen = Math.min(fileSize, 65557)
    const tailBuf = Buffer.allocUnsafe(tailLen)
    readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen)

    let eocdPos = -1
    for (let pos = tailLen - 22; pos >= 0; pos--) {
      if (tailBuf.readUInt32LE(pos) === EOCD_SIG) {
        const commentLen = tailBuf.readUInt16LE(pos + 20)
        if (pos + 22 + commentLen === tailLen) {
          eocdPos = pos
          break
        }
      }
    }
    if (eocdPos < 0) fail(400, '无法识别的 ZIP 文件格式（未找到目录尾）')

    const entryCount = tailBuf.readUInt16LE(eocdPos + 10)
    const cdSize = tailBuf.readUInt32LE(eocdPos + 12)
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16)
    const eocdAbsOffset = fileSize - tailLen + eocdPos
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      fail(400, '暂不支持 ZIP64 格式迁移包')
    }
    if (entryCount > maxEntries) fail(400, `迁移包文件数过多（超过 ${maxEntries} 个）`)
    if (cdOffset + cdSize > eocdAbsOffset) fail(400, 'ZIP 迁移包目录区已损坏')

    const cdBuf = Buffer.allocUnsafe(cdSize)
    readSync(fd, cdBuf, 0, cdSize, cdOffset)

    const seen = new Set<string>()
    let cursor = 0
    let totalUncompressed = 0
    const localHdr = Buffer.allocUnsafe(30)

    for (let i = 0; i < entryCount; i++) {
      if (cursor + 46 > cdSize) fail(400, 'ZIP 迁移包目录项不完整')
      if (cdBuf.readUInt32LE(cursor) !== CENTRAL_DIR_SIG) fail(400, 'ZIP 迁移包目录项签名无效')

      const versionMadeBy = cdBuf.readUInt16LE(cursor + 4)
      const method = cdBuf.readUInt16LE(cursor + 10)
      const expectedCrc = cdBuf.readUInt32LE(cursor + 16)
      const compressedSize = cdBuf.readUInt32LE(cursor + 20)
      const uncompressedSize = cdBuf.readUInt32LE(cursor + 24)
      const nameLen = cdBuf.readUInt16LE(cursor + 28)
      const extraLen = cdBuf.readUInt16LE(cursor + 30)
      const commentLen = cdBuf.readUInt16LE(cursor + 32)
      const externalAttr = cdBuf.readUInt32LE(cursor + 38)
      const localHeaderOffset = cdBuf.readUInt32LE(cursor + 42)
      const nextCursor = cursor + 46 + nameLen + extraLen + commentLen
      if (nextCursor > cdSize) fail(400, 'ZIP 迁移包文件名区越界')

      const rawName = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
      cursor = nextCursor
      if (rawName.endsWith('/') || rawName.endsWith('\\')) continue

      const madeByUnix = (versionMadeBy >> 8) === 3
      if (madeByUnix && (((externalAttr >>> 16) & 0o170000) === 0o120000)) {
        fail(400, '迁移包不允许包含符号链接：' + rawName)
      }
      const name = normalizeZipPath(rawName)
      if (seen.has(name)) fail(400, '迁移包包含重复文件：' + name)
      seen.add(name)

      if (opts.filter && !opts.filter(name)) continue
      if (uncompressedSize > maxEntryBytes) fail(400, `迁移包单个文件过大（${name}）`)
      const remainingTotal = maxTotalBytes - totalUncompressed
      if (uncompressedSize > remainingTotal) fail(400, '迁移包解压后总大小超过安全上限')

      if (localHeaderOffset + 30 > fileSize) fail(400, 'ZIP 本地文件头越界：' + name)
      readSync(fd, localHdr, 0, 30, localHeaderOffset)
      if (localHdr.readUInt32LE(0) !== LOCAL_HEADER_SIG) fail(400, 'ZIP 本地文件头签名无效：' + name)
      const localNameLen = localHdr.readUInt16LE(26)
      const localExtraLen = localHdr.readUInt16LE(28)
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
      if (dataStart + compressedSize > fileSize) fail(400, 'ZIP 文件数据区越界：' + name)

      const compBuf = Buffer.allocUnsafe(compressedSize)
      if (compressedSize > 0) readSync(fd, compBuf, 0, compressedSize, dataStart)

      const safeMaxOut = Math.min(uncompressedSize + 1, maxEntryBytes, remainingTotal + 1)
      let data: Buffer
      if (method === METHOD_STORE) {
        data = compBuf
      } else if (method === METHOD_DEFLATE) {
        try {
          data = inflateRawSync(compBuf, { maxOutputLength: safeMaxOut })
        } catch {
          fail(400, 'ZIP 解压失败或文件已损坏：' + name)
        }
      } else {
        fail(400, `不支持的 ZIP 压缩方式（${method}）：${name}`)
      }
      if (data.byteLength !== uncompressedSize) fail(400, 'ZIP 解压长度与声明不符：' + name)
      if ((crc32(data) >>> 0) !== expectedCrc) fail(400, 'ZIP 文件校验和（CRC-32）不匹配：' + name)
      totalUncompressed += data.byteLength
      onEntry(name, data)
    }
  } finally {
    closeSync(fd)
  }
}

export function createZip(entries: ZipInputEntry[]): Buffer {
  if (entries.length > 0xfffe) {
    fail(400, '迁移包文件数量超出标准 ZIP 上限')
  }
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  const seen = new Set<string>()
  let offset = 0

  for (const entry of entries) {
    const cleanName = normalizeZipPath(entry.name)
    if (seen.has(cleanName)) fail(500, '迁移包存在重复路径：' + cleanName)
    seen.add(cleanName)

    const nameBuf = Buffer.from(cleanName, 'utf8')
    const raw = entry.data
    const checksum = crc32(raw) >>> 0

    let method = METHOD_STORE
    let payload = raw
    if (entry.compress !== false && raw.byteLength >= 64) {
      const deflated = deflateRawSync(raw, { level: 6 })
      if (deflated.byteLength < raw.byteLength) {
        method = METHOD_DEFLATE
        payload = deflated
      }
    }

    if (raw.byteLength > 0xfffffffe || payload.byteLength > 0xfffffffe) {
      fail(400, '单个文件体积超出标准 ZIP 上限：' + cleanName)
    }

    const { time, date } = toDosTimeDate(entry.mtime ?? new Date())

    const localHeader = Buffer.allocUnsafe(30)
    localHeader.writeUInt32LE(LOCAL_HEADER_SIG, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(UTF8_FLAG, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(time, 10)
    localHeader.writeUInt16LE(date, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(payload.byteLength, 18)
    localHeader.writeUInt32LE(raw.byteLength, 22)
    localHeader.writeUInt16LE(nameBuf.byteLength, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.allocUnsafe(46)
    centralHeader.writeUInt32LE(CENTRAL_DIR_SIG, 0)
    centralHeader.writeUInt16LE((3 << 8) | 20, 4) // Unix + PKZIP 2.0
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(UTF8_FLAG, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(time, 12)
    centralHeader.writeUInt16LE(date, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(payload.byteLength, 20)
    centralHeader.writeUInt32LE(raw.byteLength, 24)
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)

    offset += localHeader.byteLength + nameBuf.byteLength + payload.byteLength
    if (offset > 0xfffffffe) {
      fail(400, '迁移包总大小超出标准 ZIP 上限')
    }
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.allocUnsafe(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.byteLength, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDir, eocd])
}

export function listZipNames(buf: Buffer, opts: Pick<ReadZipOptions, 'maxEntries'> = {}): string[] {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  if (!Buffer.isBuffer(buf) || buf.byteLength < 22) {
    fail(400, '无效的 ZIP 迁移包')
  }
  const minEocdOffset = Math.max(0, buf.byteLength - 65557)
  let eocdOffset = -1
  for (let pos = buf.byteLength - 22; pos >= minEocdOffset; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20)
      if (pos + 22 + commentLen === buf.byteLength) {
        eocdOffset = pos
        break
      }
    }
  }
  if (eocdOffset < 0) fail(400, '无法识别的 ZIP 文件格式（未找到目录尾）')

  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail(400, '暂不支持 ZIP64 格式迁移包')
  }
  if (entryCount > maxEntries) fail(400, `迁移包文件数过多（超过 ${maxEntries} 个）`)
  if (cdOffset + cdSize > eocdOffset) fail(400, 'ZIP 迁移包目录区已损坏')

  const names: string[] = []
  const seen = new Set<string>()
  let cursor = cdOffset
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) fail(400, 'ZIP 迁移包目录项不完整')
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_SIG) fail(400, 'ZIP 迁移包目录项签名无效')
    const versionMadeBy = buf.readUInt16LE(cursor + 4)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const externalAttr = buf.readUInt32LE(cursor + 38)
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen
    if (nextCursor > cdOffset + cdSize) fail(400, 'ZIP 迁移包文件名区越界')
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor = nextCursor
    if (rawName.endsWith('/') || rawName.endsWith('\\')) continue
    const madeByUnix = (versionMadeBy >> 8) === 3
    if (madeByUnix && (((externalAttr >>> 16) & 0o170000) === 0o120000)) {
      fail(400, '迁移包不允许包含符号链接：' + rawName)
    }
    const name = normalizeZipPath(rawName)
    if (seen.has(name)) fail(400, '迁移包包含重复文件：' + name)
    seen.add(name)
    names.push(name)
  }
  return names
}

export function readZip(buf: Buffer, opts: ReadZipOptions = {}): ZipEntry[] {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxEntryBytes = opts.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES

  if (!Buffer.isBuffer(buf) || buf.byteLength < 22) {
    fail(400, '无效的 ZIP 迁移包')
  }

  const minEocdOffset = Math.max(0, buf.byteLength - 65557)
  let eocdOffset = -1
  for (let pos = buf.byteLength - 22; pos >= minEocdOffset; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20)
      if (pos + 22 + commentLen === buf.byteLength) {
        eocdOffset = pos
        break
      }
    }
  }
  if (eocdOffset < 0) {
    fail(400, '无法识别的 ZIP 文件格式（未找到目录尾）')
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail(400, '暂不支持 ZIP64 格式迁移包')
  }
  if (entryCount > maxEntries) {
    fail(400, `迁移包文件数过多（超过 ${maxEntries} 个）`)
  }
  if (cdOffset + cdSize > eocdOffset) {
    fail(400, 'ZIP 迁移包目录区已损坏')
  }

  const entries: ZipEntry[] = []
  const seen = new Set<string>()
  let cursor = cdOffset
  let totalUncompressed = 0

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      fail(400, 'ZIP 迁移包目录项不完整')
    }
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_SIG) {
      fail(400, 'ZIP 迁移包目录项签名无效')
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4)
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compressedSize = buf.readUInt32LE(cursor + 20)
    const uncompressedSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const externalAttr = buf.readUInt32LE(cursor + 38)
    const localHeaderOffset = buf.readUInt32LE(cursor + 42)

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen
    if (nextCursor > cdOffset + cdSize) {
      fail(400, 'ZIP 迁移包文件名区越界')
    }
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor = nextCursor

    // Skip explicit directory entries
    if (rawName.endsWith('/') || rawName.endsWith('\\')) continue

    // Reject Unix symlinks for security
    const madeByUnix = (versionMadeBy >> 8) === 3
    if (madeByUnix && (((externalAttr >>> 16) & 0o170000) === 0o120000)) {
      fail(400, '迁移包不允许包含符号链接：' + rawName)
    }

    const name = normalizeZipPath(rawName)
    if (seen.has(name)) {
      fail(400, '迁移包包含重复文件：' + name)
    }
    seen.add(name)

    if (opts.filter && !opts.filter(name)) {
      continue
    }

    if (uncompressedSize > maxEntryBytes) {
      fail(400, `迁移包单个文件过大（${name}）`)
    }
    const remainingTotal = maxTotalBytes - totalUncompressed
    if (uncompressedSize > remainingTotal) {
      fail(400, '迁移包解压后总大小超过安全上限')
    }
    totalUncompressed += uncompressedSize

    if (localHeaderOffset + 30 > buf.byteLength) {
      fail(400, 'ZIP 本地文件头越界：' + name)
    }
    if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIG) {
      fail(400, 'ZIP 本地文件头签名无效：' + name)
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buf.byteLength) {
      fail(400, 'ZIP 文件数据区越界：' + name)
    }

    const slice = buf.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === METHOD_STORE) {
      data = Buffer.from(slice)
    } else if (method === METHOD_DEFLATE) {
      try {
        const safeMaxOut = Math.min(uncompressedSize + 1, maxEntryBytes, remainingTotal + 1)
        data = inflateRawSync(slice, { maxOutputLength: safeMaxOut })
      } catch {
        fail(400, 'ZIP 解压失败或文件已损坏：' + name)
      }
    } else {
      fail(400, `不支持的 ZIP 压缩方式（${method}）：${name}`)
    }

    if (data.byteLength !== uncompressedSize) {
      fail(400, 'ZIP 解压长度与声明不符：' + name)
    }
    const actualCrc = crc32(data) >>> 0
    if (actualCrc !== expectedCrc) {
      fail(400, 'ZIP 文件校验和（CRC-32）不匹配：' + name)
    }

    entries.push({
      name,
      data,
      compressedSize,
      uncompressedSize,
    })
  }

  return entries
}
