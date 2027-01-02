/** Scrub identifiers and credentials before a diagnostic leaves the log drawer. */
export function redactLog(text: string) {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[key]")
    .replace(/(?:https?:\/\/)[^\s<>"']+\?[^\s<>"']*/gi, url => url.split("?")[0] + "?[redacted]")
    .replace(/\b(?:bearer|basic)\s+[\w+./=-]+/gi, "[authorization]")
    .replace(/["']?\b(?:password|passcode|token|access_token|refresh_token|authorization|cookie|session|2fa|otp|adsid|udid)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    .replace(/\b(?:[a-f0-9]{40}|[a-f0-9]{8}-[a-f0-9]{16}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\b/gi, "[id]")
    .replace(/\b(?:gh[pousr]_\w+|github_pat_\w+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[token]")
    .replace(/([\\/](?:Users|home)[\\/])[^\\/\r\n]+/gi, "$1[user]")
    .replace(/\b\d{6}\b/g, "[code]");
}
