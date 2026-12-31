// Both native platforms reject cleartext outside a debug build on loopback.
export function serverOrigin(input) {
  const raw = input.trim();
  if (!raw || /[\s\\@?#]/.test(raw)) return null;
  try {
    const url = new URL(raw.includes('://') ? raw : 'https://' + raw);
    if (url.pathname !== '/' || url.username || url.password || url.port === '0') return null;
    if (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return url.origin;
  } catch {}
  return null;
}

function encoded(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function begin(origin) {
  const state = encoded(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = encoded(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = encoded(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const url = origin + '/auth/mobile/start?' + new URLSearchParams({ state, challenge });
  return { origin, state, verifier, url, expires: Date.now() + 600000 };
}

export function result(raw, pending, origin) {
  if (!pending || origin !== pending.origin || Date.now() >= pending.expires ||
      !raw.startsWith('so.literacy.mobile://signin?') || raw.includes('#')) return null;
  const params = new URLSearchParams(raw.slice(raw.indexOf('?') + 1));
  if ([...params].length !== 2 || params.get('state') !== pending.state) return null;
  const code = params.get('code');
  if (code && /^[\w-]{43}$/.test(code)) return { code, verifier: pending.verifier };
  const error = params.get('error');
  return error === 'denied' || error === 'failed' ? { error } : null;
}
