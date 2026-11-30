import { constants } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { copyFile, link, lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises"
import path from "node:path"
import { fileDiff } from "./tool/plugin/file-diff.js"
import { studioFileTarget } from "./studio.js"

export const STUDIO_MAX_FILES = 50_000
export const STUDIO_MAX_BYTES = 768 * 1024 * 1024
const MAX_PREVIEW = 256 * 1024
const SAFE_PATH_SEGMENT = /^(?!\.{1,2}$)[^<>:"/\\|?*\u0000-\u001F]+(?<![. ])$/

interface FileStamp {
  readonly hash: string
  readonly size: number
  readonly text?: string
}

export interface StudioChange {
  readonly file: string
  readonly before?: FileStamp
  readonly after?: FileStamp
}

export function studioGitRecord(file: string) {
  return /^(?:\.git\/(?:HEAD|index|packed-refs|shallow)|\.git\/refs\/(?:heads|tags|remotes)\/[A-Za-z0-9._/-]+|\.git\/objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:pack|idx|rev)))$/.test(file)
}

function excluded(segment: string) {
  const name = segment.toLowerCase()
  return [".ssh", ".aws", ".codex", "opencodestudiodata", ".npmrc"].includes(name) ||
    name.startsWith(".env") || /\.(pem|key|pfx)$/.test(name)
}

function validateRelative(file: string) {
  if (!file.split("/").every((segment) => SAFE_PATH_SEGMENT.test(segment) && !excluded(segment)))
    throw new Error("Unsafe file name in the command result.")
}

async function readStamp(file: string, captureText = false, signal?: AbortSignal): Promise<FileStamp | undefined> {
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!entry) return
  if (!entry.isFile() || entry.nlink !== 1) throw new Error("A result refers to a non-regular or linked file.")
  if (entry.size > STUDIO_MAX_BYTES) throw new Error("A command result exceeds the input size limit.")
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(file, flags)
  try {
    const opened = await handle.stat()
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || !opened.isFile() || opened.nlink !== 1)
      throw new Error("A result file changed while it was being opened.")
    const hash = createHash("sha256")
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      signal?.throwIfAborted()
      hash.update(chunk)
      size += chunk.length
      if (size > STUDIO_MAX_BYTES) throw new Error("A command result exceeds the input size limit.")
      if (captureText && size <= 64 * 1024) chunks.push(chunk)
    }
    const final = await handle.stat()
    if (size !== opened.size || final.mtimeMs !== opened.mtimeMs || final.ctimeMs !== opened.ctimeMs)
      throw new Error("A result file changed while it was being read.")
    let text: string | undefined
    if (captureText && size <= 64 * 1024) {
      const bytes = Buffer.concat(chunks)
      if (!bytes.includes(0)) {
        try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) } catch {}
      }
    }
    return { hash: hash.digest("hex"), size, text }
  } finally {
    await handle.close()
  }
}

// Hash the disposable copies after staging and before the AppContainer starts, including
// execution dependencies outside the workspace. Relative paths keep identical runs stable.
export async function studioBuildFingerprint(input: {
  roots: readonly string[]
  runner: string
  signal?: AbortSignal
}) {
  const hash = createHash("sha256")
  let entries = 0
  let bytes = 0
  const stamp = async (file: string, relative: string) => {
    const value = await readStamp(file, false, input.signal)
    if (!value) throw new Error("A build input disappeared before review.")
    bytes += value.size
    if (bytes > 8 * 1024 ** 3) throw new Error("The build inputs exceed the review byte limit.")
    hash.update(JSON.stringify(["file", relative, value.hash]) + "\n")
  }
  const visit = async (absolute: string, relative: string): Promise<void> => {
    input.signal?.throwIfAborted()
    if (++entries > 250_000) throw new Error("The build inputs exceed the review entry limit.")
    const entry = await lstat(absolute)
    if (entry.isDirectory()) {
      hash.update(JSON.stringify(["directory", relative]) + "\n")
      for (const name of (await readdir(absolute)).sort())
        await visit(path.join(absolute, name), relative + "/" + name)
      return
    }
    await stamp(absolute, relative)
  }
  await stamp(input.runner, "runner")
  for (const [index, root] of input.roots.entries()) {
    const exists = await lstat(root).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return false
    })
    if (exists) await visit(root, String(index))
  }
  return hash.digest("hex")
}

export async function studioSnapshot(root: string, git = false, signal?: AbortSignal) {
  const snapshot = new Map<string, FileStamp>()
  let entries = 0
  let size = 0
  let textRemaining = 4 * 1024 * 1024
  const visit = async (directory: string, prefix: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      signal?.throwIfAborted()
      if (++entries > STUDIO_MAX_FILES) throw new Error("The command result exceeds 50,000 entries.")
      if (excluded(entry.name) || (!git && entry.name.toLowerCase() === ".git")) continue
      const file = prefix + entry.name
      const inGit = file.startsWith(".git/") || file === ".git"
      if (inGit && !entry.isDirectory() && !studioGitRecord(file)) continue
      validateRelative(file)
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolute, file + "/")
        continue
      }
      const stamp = await readStamp(absolute, !inGit && !file.includes("node_modules/") && textRemaining > 0)
      if (!stamp) throw new Error("A command result disappeared during review.")
      size += stamp.size
      if (size > STUDIO_MAX_BYTES) throw new Error("The command result exceeds 768 MiB.")
      textRemaining -= stamp.text?.length ?? 0
      snapshot.set(file, stamp)
    }
  }
  await visit(root, "")
  return snapshot
}

export async function studioResults(root: string, before: Map<string, FileStamp>, git = false, signal?: AbortSignal) {
  const after = await studioSnapshot(root, git, signal)
  const changes: StudioChange[] = []
  const detail: string[] = []
  let previewSize = 0
  for (const file of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(file)
    const next = after.get(file)
    if (old?.hash === next?.hash) continue
    changes.push({ file, before: old, after: next })
    if (previewSize >= MAX_PREVIEW) continue
    const status = old ? next ? "modified" : "deleted" : "added"
    const text = (!old || old.text !== undefined) && (!next || next.text !== undefined)
      ? fileDiff(file, old?.text ?? "", next?.text ?? "", status).patch
      : file + " [" + status + "]" + (next ? " (" + next.size + " bytes, SHA-256 " + next.hash + ")" : "")
    if (previewSize + text.length > MAX_PREVIEW) {
      previewSize = MAX_PREVIEW
      detail.push("[Additional entries are listed in the permission request.]")
    } else {
      detail.push(text)
      previewSize += text.length + 1
    }
  }
  return { changes, preview: detail.join("\n") }
}

async function verify(root: string, file: string, expected?: FileStamp) {
  const result = await studioFileTarget(root, path.join(root, ...file.split("/")))
  if (result.relative !== file || (await readStamp(result.absolute))?.hash !== expected?.hash)
    throw new Error("Project or staged file changed while waiting for approval: " + file)
  return result.absolute
}

export async function applyStudioResults(
  workspace: string,
  stage: string,
  changes: readonly StudioChange[],
  signal?: AbortSignal,
) {
  const root = await realpath(workspace)
  const staged = await realpath(stage)
  for (const change of changes) {
    signal?.throwIfAborted()
    validateRelative(change.file)
    if (change.file.toLowerCase().split("/").includes(".git") && !studioGitRecord(change.file))
      throw new Error("The command cannot import arbitrary Git metadata.")
    await verify(root, change.file, change.before)
    if (change.after) await verify(staged, change.file, change.after)
  }
  const journal: { file: string; temp: string; backup?: string; installed?: FileStamp }[] = []
  try {
    for (const change of changes) {
      signal?.throwIfAborted()
      const destination = await verify(root, change.file, change.before)
      await mkdir(path.dirname(destination), { recursive: true })
      if (await verify(root, change.file, change.before) !== destination)
        throw new Error("Project destination was replaced during import.")
      const token = randomUUID()
      const temp = path.join(path.dirname(destination), ".studio-write-" + token)
      const record: typeof journal[number] = { file: destination, temp }
      journal.push(record)
      if (change.after) {
        const source = await verify(staged, change.file, change.after)
        await copyFile(source, temp, constants.COPYFILE_EXCL)
        if ((await readStamp(temp))?.hash !== change.after.hash) throw new Error("Result content changed during transfer.")
      }
      if (change.before) {
        const backup = path.join(path.dirname(destination), ".studio-backup-" + token)
        await rename(destination, backup)
        record.backup = backup
        if ((await readStamp(backup))?.hash !== change.before.hash) throw new Error("Project file changed during import.")
      }
      if (change.after) {
        await link(temp, destination)
        record.installed = change.after
        await unlink(temp)
      }
    }
  } catch (error) {
    const conflicts: string[] = []
    for (const record of journal.reverse()) {
      try {
        await removeTemporary(record.temp)
        if (record.installed && (await readStamp(record.file))?.hash === record.installed.hash) await unlink(record.file)
        if (record.backup) {
          await link(record.backup, record.file)
          await unlink(record.backup)
        }
      } catch {
        conflicts.push(record.backup ?? record.file)
      }
    }
    if (conflicts.length) throw new Error("Recovery files remain in the project:\n" + conflicts.join("\n"), { cause: error })
    throw error
  }
  for (const record of journal) if (record.backup) await unlink(record.backup)
}

async function removeTemporary(file: string) {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
}
