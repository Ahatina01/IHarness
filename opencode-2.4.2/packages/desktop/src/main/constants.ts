import { app } from "electron"
import type { Channel } from "./identity"
import { STUDIO_APP_ID, STUDIO_NAME } from "./studio/profile"

const raw = import.meta.env.OPENCODE_CHANNEL

export const CHANNEL: Channel = raw === "local" || raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const VERSION = app.isPackaged ? app.getVersion() : (process.env.OPENCODE_VERSION ?? app.getVersion())

export const APP_NAME = STUDIO_NAME

export const APP_ID = STUDIO_APP_ID

export const APP_USER_MODEL_ID = STUDIO_APP_ID
