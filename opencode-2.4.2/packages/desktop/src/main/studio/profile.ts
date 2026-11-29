import { readFileSync } from "node:fs"
import path from "node:path"

export const STUDIO_NAME = "OpenCode Studio"
export const STUDIO_APP_ID = "local.opencodestudio.desktop"
export const STUDIO_SCHEME = "opencode-studio"
export const STUDIO_PORTABLE_MARKER = ".studio-portable"

export function resolveStudioProfile(localAppData: string, portableDirectory?: string, testDirectory?: string) {
  const root = testDirectory ??
    (portableDirectory ? path.join(portableDirectory, "OpenCodeStudioData") : path.join(localAppData, "OpenCodeStudio"))
  const data = path.join(root, "data")
  const config = path.join(root, "config")
  const state = path.join(root, "state")
  const cache = path.join(root, "cache")
  const home = path.join(root, "home")
  const temp = path.join(root, "temp")

  return {
    root,
    desktop: path.join(root, "desktop"),
    session: path.join(root, "session"),
    serviceFile: path.join(state, "opencode", "service.json"),
    environment: {
      XDG_DATA_HOME: data,
      XDG_CONFIG_HOME: config,
      XDG_STATE_HOME: state,
      XDG_CACHE_HOME: cache,
      XDG_RUNTIME_DIR: temp,
      TEMP: temp,
      TMP: temp,
      OPENCODE_TEST_HOME: home,
      OPENCODE_CONFIG_DIR: path.join(config, "opencode"),
      OPENCODE_DB: path.join(data, "opencode", "opencode.db"),
      OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_STUDIO: "1",
      DO_NOT_TRACK: "1",
    },
  }
}

export function studioServiceCommand(command: readonly string[]) {
  return [...command, "serve", "--service", "--hostname", "127.0.0.1", "--port", "0"]
}

export function isStudioServiceEndpoint(value: string) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (
    url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== "" &&
    url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === ""
  )
}

export function assertStudioServiceRegistration(file: string) {
  try {
    const { url } = JSON.parse(readFileSync(file, "utf8"))
    if (typeof url !== "string" || !isStudioServiceEndpoint(url)) {
      throw new Error("The Studio service registration does not point to an IPv4 loopback endpoint.")
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
}
