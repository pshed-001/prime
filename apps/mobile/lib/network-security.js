// Transport-security posture for the API client (blueprint 9.1 / 9.3).
//
// Pure module - no RN/expo imports so it can be unit-tested in Node.

// Explicit loopback/emulator aliases allowed for HTTP only in non-production
// builds. They are never accepted in production, even on a loopback host.
export const DEV_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '10.0.2.2', '10.0.3.2'])

export function parseBaseUrl(url) {
  const m = /^(https?):\/\/([^/:]+)/.exec(url ?? '')
  if (!m) return null
  return { scheme: m[1], host: m[2].toLowerCase() }
}

// Fails closed: HTTPS always passes. Clear-text HTTP is limited to the known
// dev aliases when production === false; production never accepts HTTP.
export function assertSecureEndpoint(url, { production }) {
  const info = parseBaseUrl(url)
  if (!info) return { ok: false, reason: 'invalid-or-non-http-url' }
  if (info.scheme === 'https') return { ok: true }
  if (production === false && DEV_HTTP_HOSTS.has(info.host)) {
    return { ok: true, insecure: true }
  }
  return {
    ok: false,
    reason: `clear-text-api (http://${info.host}) is only allowed for ${Array.from(
      DEV_HTTP_HOSTS
    ).join(', ')} with production: false`
  }
}
