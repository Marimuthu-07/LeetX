const CLOUDFLARE_CHALLENGE_MARKERS: readonly string[] = [
  'just a moment',
  'cf-browser-verification',
  'attention required! | cloudflare',
  'challenge-platform',
  'enable javascript and cookies to continue',
  'checking your browser before accessing',
  '_cf_chl_opt',
];

function isJsonBody(bodyText: string): boolean {
  try {
    JSON.parse(bodyText);
    return true;
  } catch {
    return false;
  }
}

export function isCloudflareChallengeHeader(response: Response): boolean {
  return response.headers.get('cf-mitigated')?.trim().toLowerCase() === 'challenge';
}

/**
 * Detects Cloudflare anti-bot challenges conservatively:
 * - Always honors the `cf-mitigated: challenge` response header (exact, trimmed, case-insensitive).
 * - Inspects body text for challenge markers only when the response is HTML or a non-2xx
 *   non-JSON response, never scanning valid 2xx JSON payloads.
 */
export function isCloudflareChallengeResponse(response: Response, bodyText: string): boolean {
  if (isCloudflareChallengeHeader(response)) {
    return true;
  }

  const contentType = response.headers.get('content-type') ?? '';
  const normalizedType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const isJsonContentType =
    normalizedType === 'application/json' || normalizedType.endsWith('+json');
  if (isJsonContentType) {
    return false;
  }

  const isHtmlContentType =
    normalizedType === 'text/html' || normalizedType === 'application/xhtml+xml';
  const sample = bodyText.trimStart().slice(0, 8192).toLowerCase();
  const looksLikeHtmlBody =
    sample.startsWith('<!doctype') || sample.startsWith('<html') || sample.startsWith('<head');
  const is2xx = response.status >= 200 && response.status < 300;

  if (!isHtmlContentType && !looksLikeHtmlBody && (is2xx || isJsonBody(bodyText))) {
    return false;
  }

  return CLOUDFLARE_CHALLENGE_MARKERS.some((marker) => sample.includes(marker));
}
