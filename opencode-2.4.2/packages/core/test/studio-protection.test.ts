import { expect, test } from "bun:test"
import { link as hardlink, mkdir, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { studioFilePath, studioPermission } from "../src/studio"
import { tmpdir } from "./fixture/tmpdir"

test("Studio requires a new decision even when a saved or project rule allows an edit", () => {
  expect(studioPermission("edit", "allow", false)).toBe("ask")
  expect(studioPermission("edit", "allow", true)).toBe("deny")
  expect(studioPermission("edit", "deny", false)).toBe("deny")
  expect(studioPermission("read", "ask", false)).toBe("ask")
})

test("Studio denies external and uncontained shell actions even when a project opts in", () => {
  expect(studioPermission("external_directory", "allow", false)).toBe("deny")
  expect(studioPermission("shell", "allow", false)).toBe("deny")
  expect(studioPermission("shell", "allow", false, true)).toBe("ask")
  expect(studioPermission("shell", "allow", true, true)).toBe("deny")
  expect(studioPermission("shell", "deny", false, true)).toBe("deny")
})

test("a nested workspace cannot access its parent project", async () => {
  await using directory = await tmpdir("studio-nested-")
  const workspace = path.join(directory.path, "workspace")
  const outside = path.join(directory.path, "outside.txt")
  await mkdir(workspace)
  await writeFile(outside, "outside")
  await expect(studioFilePath(workspace, outside)).rejects.toThrow()
  await expect(studioFilePath(workspace, path.join(workspace, "new", "internal.txt"))).resolves.toBe(
    path.join(workspace, "new", "internal.txt"),
  )
})

test("a directory junction cannot lead outside the selected workspace", async () => {
  await using directory = await tmpdir("studio-junction-")
  const workspace = path.join(directory.path, "workspace")
  const outside = path.join(directory.path, "outside")
  await Promise.all([mkdir(workspace), mkdir(outside)])
  await writeFile(path.join(outside, "protected.txt"), "outside")
  const link = path.join(workspace, "link")
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
  await expect(studioFilePath(workspace, path.join(link, "protected.txt"))).rejects.toThrow()
  await expect(studioFilePath(workspace, path.join(link, "new.txt"))).rejects.toThrow()
})

test("an in-workspace hard link cannot expose a file outside it", async () => {
  await using directory = await tmpdir("studio-hardlink-")
  const workspace = path.join(directory.path, "workspace")
  const outside = path.join(directory.path, "protected.txt")
  const linked = path.join(workspace, "linked.txt")
  await mkdir(workspace)
  await writeFile(outside, "outside")
  await hardlink(outside, linked)
  await expect(studioFilePath(workspace, linked)).rejects.toThrow("hard link")
})
