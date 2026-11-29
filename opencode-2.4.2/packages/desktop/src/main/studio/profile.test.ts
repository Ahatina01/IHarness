import { describe, expect, test } from "bun:test"
import path from "node:path"
import { isStudioServiceEndpoint, resolveStudioProfile, studioServiceCommand } from "./profile"

describe("Studio profile isolation", () => {
  test("keeps every OpenCode storage and service path inside its own profile", () => {
    const localAppData = path.join(path.parse(process.cwd()).root, "Users", "Studio Test", "AppData", "Local")
    const profile = resolveStudioProfile(localAppData)
    const expected = path.join(localAppData, "OpenCodeStudio")

    expect(profile.root).toBe(expected)
    expect(profile.desktop).toBe(path.join(expected, "desktop"))
    expect(profile.serviceFile).toBe(path.join(expected, "state", "opencode", "service.json"))
    expect(profile.environment).toMatchObject({
      OPENCODE_TEST_HOME: path.join(expected, "home"),
      OPENCODE_CONFIG_DIR: path.join(expected, "config", "opencode"),
      OPENCODE_DB: path.join(expected, "data", "opencode", "opencode.db"),
      XDG_CACHE_HOME: path.join(expected, "cache"),
      XDG_CONFIG_HOME: path.join(expected, "config"),
      XDG_DATA_HOME: path.join(expected, "data"),
      XDG_STATE_HOME: path.join(expected, "state"),
    })
  })

  test("portable data follows the Windows application directory", () => {
    const root = path.join(path.parse(process.cwd()).root, "Portable Studio")
    const profile = resolveStudioProfile(path.join(root, "Other"), root)

    expect(profile.root).toBe(path.join(root, "OpenCodeStudioData"))
    expect(profile.serviceFile).toBe(path.join(profile.root, "state", "opencode", "service.json"))
  })

  test("binds the owned service to a separate ephemeral IPv4 loopback port", () => {
    expect(studioServiceCommand(["studio-engine.exe"])).toEqual([
      "studio-engine.exe",
      "serve",
      "--service",
      "--hostname",
      "127.0.0.1",
      "--port",
      "0",
    ])
  })

  test.each([
    ["http://127.0.0.1:43123", true],
    ["http://127.0.0.1", false],
    ["http://0.0.0.0:43123", false],
    ["http://localhost:43123", false],
    ["http://127.0.0.1:43123/api/info", false],
    ["http://user@127.0.0.1:43123", false],
    ["https://127.0.0.1:43123", false],
    ["broken", false],
  ])("validates the service registration endpoint %s", (url, allowed) => {
    expect(isStudioServiceEndpoint(url)).toBe(allowed)
  })
})
