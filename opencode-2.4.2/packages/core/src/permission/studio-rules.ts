import { createHash } from "node:crypto"

export type StudioProfile = "strict" | "balanced" | "trusted"

// Commands whose reuse needs no project or toolchain fingerprint.
const commands = /^(?:dir(?: \/[bws])?|ver|cd)$/
const builds = /^(?:npm (?:test|run (?:build|test))|python -m unittest(?: discover)?|gradle(?:w\.bat|\.bat)? --offline --no-daemon(?: --no-watch-fs --max-workers=2 -Dorg\.gradle\.native=false -Dorg\.gradle\.jvmargs=)? (?:classes|(?::app:)?(?:assembleDebug|build|test|testDebugUnitTest)))$/
const sourceExtension = /\.(?:c|cc|cpp|cs|css|go|h|hpp|html|java|js|jsx|kt|kts|md|py|rb|rs|scss|swift|ts|tsx|txt)$/i
const specialDirectory = /^(?:node_modules|vendor|scripts?|tools?|build|dist|secrets?|credentials?|keystores?)$/i
const sensitiveName = /^(?:secrets?|credentials?|tokens?|passwords?|private[-_]?keys?|keys?|(?:settings|build)\.gradle|id_(?:rsa|ed25519))(?:[._-]|$)/i

interface Command {
  command: string
  workdir: string
  network: boolean
  writeback: boolean
  cache?: boolean
}

function validSegment(part: string) {
  return !!part && !/[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part) &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part)
}

function offline(input: Command) {
  return !input.network && !input.writeback && !input.cache && !/[\r\n]/.test(input.command) &&
    (input.workdir === "." || input.workdir.split("/").every(validSegment))
}

export function studioShellRule(input: Command) {
  if (!offline(input) || !commands.test(input.command)) return
  return JSON.stringify([input.command, input.workdir])
}

export function studioBuildCandidate(input: Command) {
  return offline(input) && builds.test(input.command)
}

export function studioBuildRule(input: Command & { timeout: number }, fingerprint: string) {
  if (!studioBuildCandidate(input) || !/^[a-f0-9]{64}$/.test(fingerprint)) return
  return JSON.stringify([input.command, input.workdir, "build", fingerprint, String(input.timeout)])
}

export function studioEditRule(tool: "edit" | "patch", file: string) {
  if (!sourceExtension.test(file) || !file.split("/").every((part) =>
    validSegment(part) && !part.startsWith(".") && !specialDirectory.test(part) && !sensitiveName.test(part)
  )) return
  return JSON.stringify([tool, file, "edit"])
}

export function studioRuleKind(rule: string): "edit" | "build" | "shell" | undefined {
  try {
    const parts: unknown = JSON.parse(rule)
    if (!Array.isArray(parts)) return
    if (parts.length === 2) return "shell"
    if (parts.length === 3 && parts[2] === "edit") return "edit"
    if (parts.length === 5 && parts[2] === "build") return "build"
  } catch {}
}

export function studioRuleScope(directory: string) {
  return "studio-shell:" + createHash("sha256").update(directory).digest("hex")
}

export function studioRuleEligible(rule: string, profile: StudioProfile) {
  return profile !== "strict" && (profile === "trusted" || !rule.startsWith('["dir /s"'))
}
