// Turn an API error (or a per-operation sync result) into a short, readable
// string that can be stored on a queued row and shown in Sync Status.
export function describeApiError(error, fallback = 'request failed') {
  const status = error?.response?.status ?? error?.status
  const body = error?.response?.data
  const code = body?.code ?? body?.data?.code ?? error?.code
  const message =
    body?.error ??
    body?.message ??
    error?.error ??
    error?.message ??
    (typeof error === 'string' ? error : fallback)

  const details = body?.errors ?? body?.details ?? body?.data?.errors ?? error?.errors
  const rendered = Array.isArray(details)
    ? details
        .slice(0, 4)
        .map((detail) => {
          if (typeof detail === 'string') return detail
          const field = detail.field ?? detail.path
          const text = detail.message ?? detail.msg ?? 'invalid value'
          return field ? `${Array.isArray(field) ? field.join('.') : field}: ${text}` : text
        })
        .join('; ')
    : ''

  const prefix = [status, code].filter(Boolean).join(' ')
  const summary = message || fallback
  return `${prefix ? `${prefix}: ` : ''}${summary}${rendered ? ` (${rendered})` : ''}`
}
