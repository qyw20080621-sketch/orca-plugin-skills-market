/** Small display helpers shared by the panel's tabs. */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${trimZero(bytes / 1024)} KB`
  return `${trimZero(bytes / (1024 * 1024))} MB`
}

function trimZero(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '')
}

/** `1_900_000` reads `1.9M`, `978_600` reads `978.6K`. */
export function formatInstalls(installs: number): string {
  if (!Number.isFinite(installs) || installs <= 0) return '0'
  if (installs >= 1_000_000) return `${trimZero(installs / 1_000_000)}M`
  if (installs >= 1_000) return `${trimZero(installs / 1_000)}K`
  return String(Math.round(installs))
}

export function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : null
}

/** Sorts search hits by install count, descending, as the market shows them. */
export function sortByInstalls<T extends { installs: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (b.installs !== a.installs) return b.installs - a.installs
    return 0
  })
}
