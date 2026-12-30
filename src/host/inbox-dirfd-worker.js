// Dedicated IPC worker for pinned AT_FDCWD directory operations inside `.bot-inbox`.
// Runs single-component operations after stepping into each directory and verifying
// `.` / `..` dev+ino identity, so concurrent symlink swaps on ancestor or bucket
// paths cannot redirect link, unlink, rename, or rmdir outside the pinned vnode.
// Zero relative imports and no `rt` references keep host-cycles and rt-contract clean.
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  futimesSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_FS = {
  closeSync,
  fchmodSync,
  fstatSync,
  futimesSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
}

const NEUTRAL_DIR = tmpdir()
const STAGED_INBOX_DIR = '.bot-inbox'
const BUCKET_NAME_RE = /^[0-9a-f]{16}$/
const TEMP_FILE_RE = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const fold = value => (process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value)

function refused(message, code = 'bot/refused') {
  return Object.assign(new Error(message), { code })
}

function assertSingleName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..'
    || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw refused(`Invalid single path component: ${String(name)}`)
  }
}

function pinRoot(rootPath, expectedDevStr, expectedInoStr, fsOps = DEFAULT_FS) {
  process.chdir(rootPath)
  const dot = fsOps.lstatSync('.', { bigint: true })
  if (dot.isSymbolicLink() || !dot.isDirectory()) {
    throw refused('Pinned root is not a real directory.')
  }
  if (expectedDevStr !== undefined && String(dot.dev) !== expectedDevStr) {
    throw refused('Pinned root device changed.')
  }
  if (expectedInoStr !== undefined && String(dot.ino) !== expectedInoStr) {
    throw refused('Pinned root inode changed.')
  }
  if (fold(fsOps.realpathSync('.')) !== fold(rootPath)) {
    throw refused('Pinned root realpath mismatch.')
  }
  return { dev: dot.dev, ino: dot.ino }
}

function stepIntoChild(childName, { create = false, mode = 0o755, expectedDev, parentIno, requirePrivate = false } = {}, fsOps = DEFAULT_FS) {
  assertSingleName(childName)
  let info
  try {
    info = fsOps.lstatSync(childName, { bigint: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    if (!create) throw error
    try {
      fsOps.mkdirSync(childName, { recursive: false, mode })
    } catch (mkdirError) {
      if (mkdirError?.code !== 'EEXIST') throw mkdirError
    }
    info = fsOps.lstatSync(childName, { bigint: true })
  }
  if (info.isSymbolicLink() || !info.isDirectory() || info.dev !== expectedDev) {
    throw refused(`Refusing unsafe staging directory: ${childName}`)
  }
  if (requirePrivate && typeof process.getuid === 'function' && Number(info.uid) !== process.getuid()) {
    throw refused(`Refusing staging directory owned by another user: ${childName}`)
  }
  process.chdir(childName)
  const dot = fsOps.lstatSync('.', { bigint: true })
  if (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== expectedDev || dot.ino !== info.ino) {
    throw refused(`Directory changed during chdir: ${childName}`)
  }
  const dotDot = fsOps.lstatSync('..', { bigint: true })
  if (dotDot.dev !== expectedDev || dotDot.ino !== parentIno) {
    throw refused(`Parent directory changed during chdir: ${childName}`)
  }
  return { dev: dot.dev, ino: dot.ino, mode: Number(dot.mode) }
}

function touchPinnedBucketDir(expectedDev, expectedBucketIno, expectedParentIno, nowMs) {
  const dot = lstatSync('.', { bigint: true })
  if (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== expectedDev || dot.ino !== expectedBucketIno) {
    throw refused('Pinned bucket changed before timestamp renewal.')
  }
  const parent = lstatSync('..', { bigint: true })
  if (parent.isSymbolicLink() || !parent.isDirectory() || parent.dev !== expectedDev || parent.ino !== expectedParentIno) {
    throw refused('Pinned bucket parent changed before timestamp renewal.')
  }
  const when = new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
  let dirFd
  try {
    dirFd = openSync('.', fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if (process.platform === 'win32'
      && (error?.code === 'EISDIR' || error?.code === 'EACCES' || error?.code === 'EPERM')) {
      const checkDot = lstatSync('.', { bigint: true })
      if (!checkDot.isSymbolicLink() && checkDot.isDirectory() && checkDot.dev === expectedDev && checkDot.ino === expectedBucketIno) {
        utimesSync('.', when, when)
        return
      }
    }
    throw error
  }
  try {
    const opened = fstatSync(dirFd, { bigint: true })
    if (!opened.isDirectory() || opened.dev !== expectedDev || opened.ino !== expectedBucketIno) {
      throw refused('Pinned bucket fd identity changed before timestamp renewal.')
    }
    try {
      futimesSync(dirFd, when, when)
    } catch (error) {
      if (process.platform === 'win32'
        && (error?.code === 'EISDIR' || error?.code === 'EACCES' || error?.code === 'EPERM' || error?.code === 'EBADF')) {
        const checkDot = lstatSync('.', { bigint: true })
        if (!checkDot.isSymbolicLink() && checkDot.isDirectory() && checkDot.dev === expectedDev && checkDot.ino === expectedBucketIno) {
          utimesSync('.', when, when)
          return
        }
      }
      throw error
    }
  } finally {
    try { closeSync(dirFd) } catch { /* ignore */ }
  }
}

function hashPinnedRegularFile(safeName, expectedInfoBig, expectedBytes, maxBytes) {
  assertSingleName(safeName)
  const limit = Number.isFinite(maxBytes) ? maxBytes : 100 * 1024 * 1024
  const fd = openSync(safeName, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  try {
    const beforeBig = fstatSync(fd, { bigint: true })
    const beforeNum = fstatSync(fd)
    if (!beforeBig.isFile()
      || beforeBig.dev !== expectedInfoBig.dev
      || beforeBig.ino !== expectedInfoBig.ino
      || beforeBig.nlink !== 1n
      || (Number(beforeBig.mode) & 0o222) !== 0
      || beforeNum.size > limit
      || (Number.isFinite(expectedBytes) && beforeNum.size !== expectedBytes)) {
      return undefined
    }
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(64 * 1024)
    let totalBytes = 0
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      if (totalBytes > limit) return undefined
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
    }
    const afterBig = fstatSync(fd, { bigint: true })
    const afterNum = fstatSync(fd)
    const entryBig = lstatSync(safeName, { bigint: true })
    if (entryBig.isSymbolicLink()
      || !entryBig.isFile()
      || entryBig.dev !== beforeBig.dev
      || entryBig.ino !== beforeBig.ino
      || entryBig.nlink !== 1n
      || afterBig.nlink !== 1n
      || (Number(afterBig.mode) & 0o222) !== 0
      || afterNum.size !== beforeNum.size
      || afterNum.mtimeMs !== beforeNum.mtimeMs
      || afterNum.ctimeMs !== beforeNum.ctimeMs
      || totalBytes !== afterNum.size) {
      return undefined
    }
    return { digest: hash.digest('hex'), statNum: afterNum }
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
  }
}

function verifyPinnedTargetFromRoot({ primaryRootReal, rootDev, rootIno, inboxIno, bucket, bucketIno, safeName, targetDev, targetIno }) {
  const root = pinRoot(primaryRootReal, rootDev, rootIno)
  const inbox = stepIntoChild(STAGED_INBOX_DIR, {
    create: false,
    expectedDev: root.dev,
    parentIno: root.ino,
  })
  if (String(inbox.ino) !== inboxIno) throw refused('Staging inbox inode changed.')
  const bkt = stepIntoChild(bucket, {
    create: false,
    expectedDev: root.dev,
    parentIno: inbox.ino,
  })
  if (String(bkt.ino) !== bucketIno) throw refused('Staging bucket inode changed.')
  const bucketReal = realpathSync('.')
  if (fold(bucketReal) !== fold(join(primaryRootReal, STAGED_INBOX_DIR, bucket))) {
    throw refused('Refusing redirected staging bucket directory.')
  }
  const infoBig = lstatSync(safeName, { bigint: true })
  const infoNum = lstatSync(safeName)
  if (infoBig.isSymbolicLink()
    || !infoBig.isFile()
    || String(infoBig.dev) !== targetDev
    || String(infoBig.ino) !== targetIno
    || infoBig.nlink !== 1n
    || (Number(infoBig.mode) & 0o222) !== 0) {
    throw refused('Staged file failed pinned identity verification.')
  }
  return {
    destPath: join(bucketReal, safeName),
    stat: {
      dev: infoNum.dev,
      ino: infoNum.ino,
      size: infoNum.size,
      mtimeMs: infoNum.mtimeMs,
      ctimeMs: infoNum.ctimeMs,
      mode: infoNum.mode,
    },
  }
}

function unlinkChildInPinnedDir(childName, existing, fsOps = DEFAULT_FS) {
  assertSingleName(childName)
  try {
    fsOps.unlinkSync(childName)
  } catch (unlinkError) {
    if (process.platform === 'win32'
      && (unlinkError?.code === 'EPERM' || unlinkError?.code === 'EACCES')
      && !existing.isSymbolicLink() && existing.isFile() && existing.nlink === 1n) {
      const fd = fsOps.openSync(childName, fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0))
      try {
        const opened = fsOps.fstatSync(fd, { bigint: true })
        if (!opened.isFile() || opened.dev !== existing.dev || opened.ino !== existing.ino || opened.nlink !== 1n) {
          throw refused('Quarantined target changed before unlink.')
        }
        fsOps.fchmodSync(fd, 0o600)
      } finally {
        try { fsOps.closeSync(fd) } catch { /* ignore */ }
      }
      fsOps.unlinkSync(childName)
    } else {
      throw unlinkError
    }
  }
}

export function handleDirfdCommand(msg, fsOps = DEFAULT_FS) {
  const { op } = msg
  if (op === 'ensureInbox') {
    const { primaryRootReal, create = true } = msg
    const root = pinRoot(primaryRootReal)
    if (!create) {
      try {
        lstatSync(STAGED_INBOX_DIR, { bigint: true })
      } catch (error) {
        if (error?.code === 'ENOENT') return { exists: false }
        throw error
      }
    }
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create,
      mode: 0o755,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    const inboxReal = realpathSync('.')
    if (fold(inboxReal) !== fold(join(primaryRootReal, STAGED_INBOX_DIR))) {
      throw refused('Refusing redirected staging inbox directory.')
    }
    return {
      exists: true,
      path: inboxReal,
      rootDev: String(root.dev),
      rootIno: String(root.ino),
      dev: String(inbox.dev),
      ino: String(inbox.ino),
    }
  }

  if (op === 'createFallbackTemp') {
    const { primaryRootReal, rootDev, rootIno, inboxIno, tmpName } = msg
    assertSingleName(tmpName)
    const root = pinRoot(primaryRootReal, rootDev, rootIno)
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    if (String(inbox.ino) !== inboxIno) throw refused('Staging inbox inode changed.')
    const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0)
    const fd = openSync(tmpName, flags, 0o600)
    let st
    try {
      st = fstatSync(fd, { bigint: true })
      if (!st.isFile() || st.dev !== root.dev) throw refused('Invalid fallback temp file.')
    } finally {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    return { dev: String(st.dev), ino: String(st.ino) }
  }

  if (op === 'unlinkFallbackTemp') {
    const { primaryRootReal, rootDev, rootIno, inboxIno, tmpName, tmpDev, tmpIno } = msg
    assertSingleName(tmpName)
    const root = pinRoot(primaryRootReal, rootDev, rootIno)
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    if (String(inbox.ino) !== inboxIno) return { removed: false }
    let info
    try { info = lstatSync(tmpName, { bigint: true }) } catch { return { removed: false } }
    if (!info.isSymbolicLink() && info.isFile() && String(info.dev) === tmpDev && String(info.ino) === tmpIno) {
      unlinkSync(tmpName)
      return { removed: true }
    }
    return { removed: false }
  }

  if (op === 'publish') {
    const {
      primaryRootReal, rootDev, rootIno, inboxIno,
      bucket, safeName, srcTmpPath, fallbackRelTmpName, tmpDev, tmpIno,
    } = msg
    if (!BUCKET_NAME_RE.test(bucket)) throw refused('Invalid staging bucket name.')
    assertSingleName(safeName)
    const root = pinRoot(primaryRootReal, rootDev, rootIno, fsOps)
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    }, fsOps)
    if (String(inbox.ino) !== inboxIno) throw refused('Staging inbox inode changed.')
    const bkt = stepIntoChild(bucket, {
      create: true,
      mode: 0o755,
      expectedDev: root.dev,
      parentIno: inbox.ino,
    }, fsOps)
    const bucketReal = fsOps.realpathSync('.')
    if (fold(bucketReal) !== fold(join(primaryRootReal, STAGED_INBOX_DIR, bucket))) {
      throw refused('Refusing redirected staging bucket directory.')
    }
    let src
    if (fallbackRelTmpName) {
      assertSingleName(fallbackRelTmpName)
      const parentStat = fsOps.lstatSync('..', { bigint: true })
      if (parentStat.dev !== root.dev || parentStat.ino !== inbox.ino) {
        throw refused('Staging inbox changed before fallback link.')
      }
      src = join('..', fallbackRelTmpName)
    } else {
      src = srcTmpPath
    }
    const srcInfo = fsOps.lstatSync(src, { bigint: true })
    if (srcInfo.isSymbolicLink() || !srcInfo.isFile()
      || String(srcInfo.dev) !== tmpDev || String(srcInfo.ino) !== tmpIno) {
      throw refused('Staging temp file changed before publish.')
    }
    try {
      fsOps.linkSync(src, safeName)
    } catch (error) {
      if (error?.code === 'EEXIST') {
        return {
          status: 'eexist',
          destPath: join(bucketReal, safeName),
          bucketPath: bucketReal,
          bucketIno: String(bkt.ino),
        }
      }
      throw error
    }
    try {
      const parentAfter = fsOps.lstatSync('..', { bigint: true })
      if (parentAfter.isSymbolicLink() || !parentAfter.isDirectory()
        || parentAfter.dev !== root.dev || parentAfter.ino !== inbox.ino) {
        throw refused('Staging inbox changed during publish.')
      }
      const dotAfter = fsOps.lstatSync('.', { bigint: true })
      if (dotAfter.isSymbolicLink() || !dotAfter.isDirectory()
        || dotAfter.dev !== root.dev || dotAfter.ino !== bkt.ino) {
        throw refused('Staging bucket changed during publish.')
      }
      const linked = fsOps.lstatSync(safeName, { bigint: true })
      if (linked.isSymbolicLink() || !linked.isFile()
        || String(linked.dev) !== tmpDev || String(linked.ino) !== tmpIno) {
        throw refused('Staged file identity mismatch after link.')
      }
    } catch (verifyError) {
      try {
        const dotNow = fsOps.lstatSync('.', { bigint: true })
        if (!dotNow.isSymbolicLink() && dotNow.isDirectory()
          && dotNow.dev === root.dev && dotNow.ino === bkt.ino) {
          const cur = fsOps.lstatSync(safeName, { bigint: true })
          if (!cur.isSymbolicLink() && cur.isFile()
            && String(cur.dev) === tmpDev && String(cur.ino) === tmpIno) {
            unlinkChildInPinnedDir(safeName, cur, fsOps)
          }
        }
      } catch {
        // Best-effort worker rollback; parent also runs rollbackPublishedFile on publish error.
      }
      throw verifyError
    }
    return {
      status: 'linked',
      destPath: join(bucketReal, safeName),
      bucketPath: bucketReal,
      bucketIno: String(bkt.ino),
    }
  }

  if (op === 'checkAndTouchCachedFile') {
    const {
      primaryRootReal, rootDev, rootIno, inboxIno,
      bucket, expectedBucketIno, safeName,
      expectedBytes, expectedSha256, cachedInode, maxBytes, nowMs,
    } = msg
    if (!BUCKET_NAME_RE.test(bucket)) throw refused('Invalid staging bucket name.')
    assertSingleName(safeName)
    const root = pinRoot(primaryRootReal, rootDev, rootIno)
    try {
      lstatSync(STAGED_INBOX_DIR, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT' && expectedBucketIno === undefined) {
        return { hit: false, evictCache: true }
      }
      throw error
    }
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    if (String(inbox.ino) !== inboxIno) throw refused('Staging inbox inode changed.')
    try {
      lstatSync(bucket, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (expectedBucketIno !== undefined) throw refused('Staging bucket disappeared.')
        return { hit: false, evictCache: true }
      }
      throw error
    }
    const bkt = stepIntoChild(bucket, {
      create: false,
      expectedDev: root.dev,
      parentIno: inbox.ino,
    })
    if (expectedBucketIno !== undefined && String(bkt.ino) !== expectedBucketIno) {
      throw refused('Staging bucket inode changed.')
    }
    const bucketReal = realpathSync('.')
    if (fold(bucketReal) !== fold(join(primaryRootReal, STAGED_INBOX_DIR, bucket))) {
      throw refused('Refusing redirected staging bucket directory.')
    }
    let infoBig
    let infoNum
    try {
      infoBig = lstatSync(safeName, { bigint: true })
      infoNum = lstatSync(safeName)
    } catch (error) {
      if (error?.code === 'ENOENT') return { hit: false, evictCache: true }
      throw error
    }
    if (infoBig.isSymbolicLink()
      || !infoBig.isFile()
      || infoBig.nlink !== 1n
      || infoBig.dev !== root.dev
      || (Number(infoBig.mode) & 0o222) !== 0
      || (Number.isFinite(expectedBytes) && infoNum.size !== expectedBytes)) {
      return { hit: false, evictCache: true }
    }
    const matchesWarm = cachedInode !== undefined && cachedInode !== null
      && cachedInode.dev === infoNum.dev
      && cachedInode.ino === infoNum.ino
      && cachedInode.size === infoNum.size
      && cachedInode.mtimeMs === infoNum.mtimeMs
      && cachedInode.ctimeMs === infoNum.ctimeMs
      && cachedInode.mode === infoNum.mode
    let authentic = matchesWarm
    if (!authentic && typeof expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(expectedSha256)) {
      const hashed = hashPinnedRegularFile(safeName, infoBig, expectedBytes, maxBytes)
      authentic = hashed !== undefined && hashed.digest.toLowerCase() === expectedSha256.toLowerCase()
    }
    if (!authentic) return { hit: false, evictCache: true }
    touchPinnedBucketDir(root.dev, bkt.ino, inbox.ino, nowMs)
    const verified = verifyPinnedTargetFromRoot({
      primaryRootReal,
      rootDev,
      rootIno,
      inboxIno,
      bucket,
      bucketIno: String(bkt.ino),
      safeName,
      targetDev: String(infoBig.dev),
      targetIno: String(infoBig.ino),
    })
    return { hit: true, destPath: verified.destPath, stat: verified.stat }
  }

  if (op === 'finalizePublishedFile') {
    const { primaryRootReal, rootDev, rootIno, inboxIno, bucket, bucketIno, safeName, tmpDev, tmpIno, nowMs } = msg
    if (!BUCKET_NAME_RE.test(bucket)) throw refused('Invalid staging bucket name.')
    assertSingleName(safeName)
    const root = pinRoot(primaryRootReal, rootDev, rootIno)
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    if (String(inbox.ino) !== inboxIno) throw refused('Staging inbox inode changed.')
    const bkt = stepIntoChild(bucket, {
      create: false,
      expectedDev: root.dev,
      parentIno: inbox.ino,
    })
    if (String(bkt.ino) !== bucketIno) throw refused('Staging bucket inode changed.')
    const infoBig = lstatSync(safeName, { bigint: true })
    if (infoBig.isSymbolicLink()
      || !infoBig.isFile()
      || String(infoBig.dev) !== tmpDev
      || String(infoBig.ino) !== tmpIno
      || infoBig.nlink !== 1n
      || (Number(infoBig.mode) & 0o222) !== 0) {
      throw refused('Published file failed final single-link read-only verification.')
    }
    touchPinnedBucketDir(root.dev, bkt.ino, inbox.ino, nowMs)
    return verifyPinnedTargetFromRoot({
      primaryRootReal,
      rootDev,
      rootIno,
      inboxIno,
      bucket,
      bucketIno,
      safeName,
      targetDev: tmpDev,
      targetIno: tmpIno,
    })
  }

  if (op === 'rollbackPublishedFile') {
    const { primaryRootReal, rootDev, rootIno, inboxIno, bucket, bucketIno, safeName, tmpDev, tmpIno } = msg
    if (!BUCKET_NAME_RE.test(bucket)) throw refused('Invalid staging bucket name.')
    assertSingleName(safeName)
    const root = pinRoot(primaryRootReal, rootDev, rootIno)
    try {
      lstatSync(STAGED_INBOX_DIR, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return { removed: false }
      throw error
    }
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    if (String(inbox.ino) !== inboxIno) return { removed: false }
    try {
      lstatSync(bucket, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return { removed: false }
      throw error
    }
    const bkt = stepIntoChild(bucket, {
      create: false,
      expectedDev: root.dev,
      parentIno: inbox.ino,
    })
    if (bucketIno !== undefined && String(bkt.ino) !== bucketIno) return { removed: false }
    let info
    try {
      info = lstatSync(safeName, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return { removed: true }
      throw error
    }
    if (!info.isSymbolicLink() && info.isFile() && String(info.dev) === tmpDev && String(info.ino) === tmpIno) {
      unlinkChildInPinnedDir(safeName, info)
      return { removed: true }
    }
    return { removed: false }
  }

  if (op === 'listStaleEntries') {
    const { primaryRootReal, rootDev, rootIno, inboxIno, activeBuckets = [], cutoffMs, scanLimit = 64 } = msg
    const activeSet = new Set(activeBuckets)
    const root = pinRoot(primaryRootReal, rootDev, rootIno)
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    if (String(inbox.ino) !== inboxIno) return { staleBuckets: [], removedTemps: 0 }
    const entries = readdirSync('.', { withFileTypes: true })
    const staleBuckets = []
    let removedTemps = 0
    let scanned = 0
    for (const entry of entries) {
      if (scanned >= scanLimit) break
      const isBucket = BUCKET_NAME_RE.test(entry.name)
      const isTemp = TEMP_FILE_RE.test(entry.name)
      if (!isBucket && !isTemp) continue
      scanned += 1
      if (isTemp) {
        try {
          const infoBig = lstatSync(entry.name, { bigint: true })
          const infoNum = lstatSync(entry.name)
          if (!infoBig.isSymbolicLink() && infoBig.isFile() && infoBig.nlink === 1n
            && infoBig.dev === root.dev && infoNum.mtimeMs < cutoffMs) {
            unlinkSync(entry.name)
            removedTemps += 1
          }
        } catch { /* ignore concurrent removal */ }
        continue
      }
      if (activeSet.has(entry.name)) continue
      try {
        const infoBig = lstatSync(entry.name, { bigint: true })
        const infoNum = lstatSync(entry.name)
        if (!infoBig.isSymbolicLink() && infoBig.isDirectory()
          && infoBig.dev === root.dev && infoNum.mtimeMs < cutoffMs) {
          staleBuckets.push(entry.name)
        }
      } catch { /* ignore concurrent removal */ }
    }
    return { staleBuckets, removedTemps }
  }

  if (op === 'quarantineAndDeleteBucket') {
    const {
      primaryRootReal, rootDev, rootIno, inboxIno,
      controlledDirReal, controlledDev, controlledIno,
      bucket, cutoffMs,
    } = msg
    if (!BUCKET_NAME_RE.test(bucket)) return { removed: false }
    const root = pinRoot(primaryRootReal, rootDev, rootIno)
    const inbox = stepIntoChild(STAGED_INBOX_DIR, {
      create: false,
      expectedDev: root.dev,
      parentIno: root.ino,
    })
    if (String(inbox.ino) !== inboxIno) return { removed: false }
    let preBig
    let preNum
    try {
      preBig = lstatSync(bucket, { bigint: true })
      preNum = lstatSync(bucket)
    } catch {
      return { removed: false }
    }
    if (preBig.isSymbolicLink() || !preBig.isDirectory() || preBig.dev !== root.dev || preNum.mtimeMs >= cutoffMs) {
      return { removed: false }
    }
    const bkt = stepIntoChild(bucket, {
      create: false,
      expectedDev: root.dev,
      parentIno: inbox.ino,
    })
    if (bkt.ino !== preBig.ino) return { removed: false }
    const children = readdirSync('.')
    for (const child of children) {
      try {
        if (lstatSync(child, { bigint: true }).isDirectory()) return { removed: false }
      } catch {
        continue
      }
    }
    process.chdir('..')
    const back = lstatSync('.', { bigint: true })
    if (back.dev !== root.dev || back.ino !== inbox.ino) return { removed: false }
    let checkAgain
    let checkNum
    try {
      checkAgain = lstatSync(bucket, { bigint: true })
      checkNum = lstatSync(bucket)
    } catch {
      return { removed: false }
    }
    if (checkAgain.isSymbolicLink() || !checkAgain.isDirectory()
      || checkAgain.dev !== root.dev || checkAgain.ino !== bkt.ino || checkNum.mtimeMs >= cutoffMs) {
      return { removed: false }
    }
    const qName = `gc-bucket-${Date.now()}-${process.hrtime.bigint()}-${Math.random().toString(16).slice(2)}`
    const qAbs = join(controlledDirReal, qName)
    renameSync(bucket, qAbs)

    const ctrl = pinRoot(controlledDirReal, controlledDev, controlledIno)
    let qInfo
    try { qInfo = lstatSync(qName, { bigint: true }) } catch { return { removed: false } }
    if (qInfo.isSymbolicLink()) {
      try { unlinkSync(qName) } catch { /* ignore */ }
      return { removed: false }
    }
    if (!qInfo.isDirectory() || qInfo.dev !== ctrl.dev || qInfo.ino !== bkt.ino) {
      return { removed: false }
    }
    stepIntoChild(qName, {
      create: false,
      expectedDev: ctrl.dev,
      parentIno: ctrl.ino,
    })
    const qChildren = readdirSync('.')
    for (const child of qChildren) {
      try {
        if (lstatSync(child, { bigint: true }).isDirectory()) return { removed: false }
      } catch {
        continue
      }
    }
    const deletedChildren = []
    for (const child of qChildren) {
      let cInfo
      try { cInfo = lstatSync(child, { bigint: true }) } catch { continue }
      try {
        unlinkChildInPinnedDir(child, cInfo)
        deletedChildren.push(child)
      } catch {
        return { removed: false, deletedChildren }
      }
    }
    pinRoot(controlledDirReal, controlledDev, controlledIno)
    try { rmdirSync(qName) } catch { /* ignore */ }
    return { removed: true, deletedChildren }
  }

  throw refused(`Unknown dirfd worker op: ${String(op)}`)
}

if (typeof process.send === 'function' && process.argv.includes('--dirfd-worker')) {
  process.on('disconnect', () => {
    process.exit(0)
  })

  process.on('message', (msg) => {
    const id = msg?.id
    let reply
    try {
      const result = handleDirfdCommand(msg)
      reply = { id, ok: true, result }
    } catch (error) {
      reply = {
        id,
        ok: false,
        error: {
          message: String(error?.message ?? error),
          code: typeof error?.code === 'string' ? error.code : undefined,
        },
      }
    } finally {
      try { process.chdir(NEUTRAL_DIR) } catch { /* ignore */ }
    }
    if (typeof process.send === 'function') {
      process.send(reply)
    }
  })
}
