/** Keep model names and full user-agent strings out of shared reports. */
export function reportEnvironment(ua: string, maxTouchPoints = 0): string {
  // Desktop-mode iPads can send the same user agent as Macs.
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1);
  const os = ipad ? "iPadOS" : /Android/.test(ua) ? "Android" : /iPhone|iPod/.test(ua) ? "iOS"
    : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "ChromeOS"
    : /Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "unknown OS";
  const browser = /Edg(?:e|A|iOS)?\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox" : /Chrome\/|CriOS\//.test(ua) ? "Chromium"
    : /Version\/.*Safari\//.test(ua) ? "Safari" : "unknown browser";
  return `${browser} on ${os}`;
}
