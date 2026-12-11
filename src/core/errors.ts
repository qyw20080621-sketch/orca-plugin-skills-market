import type { HostErrorCode } from 'orca/worker'

export class PluginError extends Error {
  readonly code: HostErrorCode
  readonly retryable: boolean

  constructor(code: HostErrorCode, message: string, retryable = false) {
    super(message)
    this.name = 'PluginError'
    this.code = code
    this.retryable = retryable
  }
}

export function isPluginError(err: unknown): err is PluginError {
  return err instanceof PluginError
}

export function pluginError(
  code: HostErrorCode,
  message: string,
  retryable = false
): PluginError {
  return new PluginError(code, message, retryable)
}
