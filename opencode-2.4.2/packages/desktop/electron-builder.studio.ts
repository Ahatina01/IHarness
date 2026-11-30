import path from "node:path"
import type { Configuration } from "electron-builder"
import { getConfig } from "./electron-builder.config"
import { STUDIO_APP_ID, STUDIO_NAME, STUDIO_SCHEME } from "./src/main/studio/profile"

const electronDist = process.env.STUDIO_ELECTRON_DIST
if (!electronDist || !path.isAbsolute(electronDist)) throw new Error("Set STUDIO_ELECTRON_DIST to the verified Electron directory.")

const base = getConfig()
const config: Configuration = {
  ...base,
  appId: STUDIO_APP_ID,
  productName: STUDIO_NAME,
  artifactName: "OpenCode-Studio-Setup-${version}-${arch}.${ext}",
  directories: { ...base.directories, output: process.env.STUDIO_PACKAGE_OUTPUT },
  electronDist,
  files: [...(Array.isArray(base.files) ? base.files : []), "!resources/studio-sandbox.exe", "!resources/studio-gradle-compat.jar"],
  extraResources: [
    ...(Array.isArray(base.extraResources) ? base.extraResources : []),
    { from: "resources/studio-sandbox.exe", to: "studio-sandbox.exe" },
    { from: "resources/studio-gradle-compat.jar", to: "studio-gradle-compat.jar" },
    { from: path.resolve(import.meta.dirname, "../../LICENSE"), to: "LICENSE-OpenCode.txt" },
  ],
  publish: null,
  extraMetadata: { name: "opencode-studio", version: "2.4.2" },
  protocols: { name: STUDIO_NAME, schemes: [STUDIO_SCHEME] },
  win: { icon: "resources/icons/icon.ico", target: ["nsis"] },
  nsis: {
    oneClick: true,
    perMachine: false,
    shortcutName: STUDIO_NAME,
    installerIcon: "resources/icons/icon.ico",
    installerHeaderIcon: "resources/icons/icon.ico",
  },
}

export default config
