import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import type { Permission } from "@opencode/schema/permission"
import { FSUtil } from "@opencode/util/fs-util"

export const studioEnabled = () => process.env.OPENCODE_STUDIO === "1"

export function studioRequiresApproval(action: string, resources: readonly string[]) {
  if (["edit", "shell", "external_directory", "webfetch", "websearch", "generate_image", "generate_video"].includes(action))
    return true
  return action === "read" && resources.some((resource) =>
    /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|\.ssh|\.aws|\.gnupg|credentials?(?:\.[^/\\]+)?|secrets?(?:\.[^/\\]+)?|id_(?:rsa|ed25519)|[^/\\]+\.(?:pem|key|pfx|p12))(?:$|[/\\])/i.test(resource),
  )
}

export function studioPermission(
  action: string,
  effect: Permission.Effect,
  unattended: boolean,
  isolated = false,
): Permission.Effect {
  if (action === "external_directory" || (action === "shell" && !isolated)) return "deny"
  if ((action === "edit" || action === "shell") && effect !== "deny") return unattended ? "deny" : "ask"
  return effect
}

export async function studioFilePath(workspace: string, target: string): Promise<string> {
  return (await studioFileTarget(workspace, target)).absolute
}

export function studioPlanAllows(action: string, resources: readonly string[]) {
  if (action === "shell" || action === "subagent") return false
  return action !== "edit" || resources.every((resource) => /^\.opencode\/plans\/[^/:]+\.md$/.test(resource))
}

export async function studioFileTarget(workspace: string, target: string) {
  if (!FSUtil.contains(workspace, target)) throw new Error("The path is outside the selected workspace.")
  const [root, resolved] = await Promise.all([realpath(workspace), canonicalPath(target)])
  if (!FSUtil.contains(root, resolved)) throw new Error("The path resolves outside the selected workspace.")
  if (process.platform === "win32" && path.relative(root, resolved).includes(":"))
    throw new Error("Alternate data streams are not available inside a Studio workspace.")
  const entry = await lstat(resolved).catch((error: unknown) => {
    if (!missing(error)) throw error
  })
  if (entry?.isFile() && entry.nlink > 1) throw new Error("Studio cannot verify the scope of a hard link.")
  return { absolute: resolved, relative: path.relative(root, resolved).split(path.sep).join("/") || "." }
}

async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target)
  } catch (error) {
    if (!missing(error)) throw error
    // A dangling junction or link is an existing node, even if its eventual target is missing.
    const entry = await lstat(target).catch((failure: unknown) => {
      if (!missing(failure)) throw failure
    })
    if (entry) throw error
    const parent = path.dirname(target)
    if (parent === target) throw error
    return path.join(await canonicalPath(parent), path.basename(target))
  }
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
