export interface ProcessLine {
  pid: number
  ppid: number
  command: string
}

export const ownElectronPrefix: string
export const ownPlaywrightPrefix: string
export function parseProcessLine(line: string): ProcessLine | null
export function selectOwnE2EOrphans(
  processes: readonly ProcessLine[],
  electronPrefix: string,
  playwrightPrefix: string,
  ownPid: number,
): ProcessLine[]
