import { contextBridge } from 'electron'

/** The whole privileged surface the renderer can see. It grows one method at a time. */
const api = {
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },
}

export type StewardXApi = typeof api

contextBridge.exposeInMainWorld('stewardx', api)

declare global {
  interface Window {
    stewardx: StewardXApi
  }
}
