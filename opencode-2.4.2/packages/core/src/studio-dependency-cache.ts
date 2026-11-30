import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

// Avoid manager configuration, credentials, daemon state, and project-generated executables.
const locations = {
  node: ["npm-cache/_cacache"],
  java: ["gradle/wrapper/dists", "gradle/caches/modules-2"],
  python: ["pip-cache/http-v2", "pip-cache/wheels", "pip-wheelhouse"],
  gradle: [],
  android: [],
  git: [],
} satisfies Record<string, string[]>

export type StudioToolchain = keyof typeof locations

export function studioToolchains(command: string): StudioToolchain[] {
  const selected: StudioToolchain[] = []
  if (/\b(?:npm|npx|node)\b/i.test(command)) selected.push("node")
  if (/\bgit\b/i.test(command)) selected.push("git")
  if (/\b(?:java|javac|jar|gradle|gradlew|sdkmanager)\b/i.test(command)) selected.push("java")
  if (/\bgradle\b/i.test(command)) selected.push("gradle")
  if (/\bsdkmanager(?:\.bat)?\b|\bgradle(?:w)?\b[^\r\n]*\s:app:/i.test(command)) selected.push("android")
  if (/\b(?:python3?|pip3?)\b/i.test(command)) selected.push("python")
  return selected
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

async function copyCaches(from: string, to: string, selected: readonly string[], signal: AbortSignal) {
  let entries = 0
  let size = 0
  async function copy(source: string, destination: string): Promise<void> {
    signal.throwIfAborted()
    const file = await lstat(source).catch((error: unknown) => {
      if (!missing(error)) throw error
    })
    if (!file) return
    if (++entries > 60_000) throw new Error("Studio dependency cache exceeds 60,000 entries.")
    if (await realpath(source) !== path.resolve(source) || file.isSymbolicLink())
      throw new Error("Studio dependency cache cannot contain linked entries.")
    if (file.isDirectory()) {
      await mkdir(destination, { recursive: true })
      for (const entry of await readdir(source)) {
        if (/\.lck$|\.lock$|^\.part$|\.tmp$/i.test(entry)) continue
        await copy(path.join(source, entry), path.join(destination, entry))
      }
      return
    }
    if (!file.isFile() || file.nlink !== 1) throw new Error("Studio dependency cache requires regular unlinked files.")
    size += file.size
    if (size > 1536 * 1024 * 1024) throw new Error("Studio dependency cache exceeds 1.5 GiB.")
    await mkdir(path.dirname(destination), { recursive: true })
    await copyFile(source, destination, constants.COPYFILE_EXCL)
  }
  for (const name of selected) await copy(path.join(from, name), path.join(to, name))
}

// A command always sees its own copy. Only an explicitly approved successful network
// operation may promote a cache snapshot, and toolchain files never come back.
let pending = Promise.resolve()
function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const next = pending.then(operation)
  pending = next.then(() => undefined, () => undefined)
  return next
}

async function currentGeneration(pointer: string) {
  const value = await readFile(pointer, "utf8").catch((error: unknown) => {
    if (!missing(error)) throw error
  })
  if (value && !/^g-[0-9a-f-]{36}$/.test(value)) throw new Error("Invalid Studio dependency cache index.")
  return value
}

export function studioDependencyCache(workspace: string, home: string, tools: readonly StudioToolchain[]) {
  const base = process.env.XDG_CACHE_HOME
  const root = base && path.isAbsolute(base)
    ? path.join(base, "opencode", "studio-dependencies", createHash("sha256").update(workspace).digest("hex"))
    : undefined
  const names = tools.flatMap((tool) => locations[tool])
  // Each cache has its own commit slot so a Python install leaves the Node and Gradle caches intact.
  const groups = tools.filter((tool) => locations[tool].length)
  return {
    directories: names.map((name) => path.join(home, name)),
    enabled: !!root && names.length > 0,
    async hydrate(signal: AbortSignal) {
      if (!root) return
      await serialize(async () => {
        for (const group of groups) {
          const generation = await currentGeneration(path.join(root, group + ".current"))
          if (generation) await copyCaches(path.join(root, generation), home, locations[group], signal)
        }
      })
    },
    async retain(signal: AbortSignal) {
      if (!root || !groups.length) throw new Error("No Studio dependency cache is available for this toolchain.")
      await serialize(async () => {
        await mkdir(root, { recursive: true })
        for (const group of groups) {
          const generation = "g-" + randomUUID()
          const staged = path.join(root, generation)
          const next = staged + ".index"
          const pointer = path.join(root, group + ".current")
          const previous = await currentGeneration(pointer)
          let committed = false
          try {
            await mkdir(staged)
            await copyCaches(home, staged, locations[group], signal)
            signal.throwIfAborted()
            await writeFile(next, generation, { flag: "wx" })
            await rename(next, pointer)
            committed = true
          } finally {
            await rm(next, { force: true })
            const obsolete = committed ? previous && path.join(root, previous) : staged
            if (obsolete) await rm(obsolete, { recursive: true, force: true, maxRetries: 3 })
          }
        }
      })
    },
  }
}
