// Caller check for /bridge (#148).
//
// This worker is attached straight to bridge.wave.online/bridge*, so requests arrive without passing the
// WAVE API gateway first. The gateway stays the only authority on keys: this module hands it the caller's
// own bearer at POST /v1/verify and acts on the answer. It holds no key store and trusts no client-sent
// `x-wave-*` header. Every outcome other than a clear yes refuses the request (fail closed).

const DEFAULT_GATEWAY = 'https://api.wave.online';
const VERIFY_TIMEOUT_MS = 5000;
const AUTH_RETRY_AFTER_SECONDS = 5;

type Refusal = { status: 401 | 403 | 503; error: string; message: string };

const KEY_REQUIRED: Refusal = {
  status: 401,
  error: 'MOQ_BRIDGE_KEY_REQUIRED',
  message: 'send a WAVE API key as Authorization: Bearer <key>',
};
const AUTH_UNAVAILABLE: Refusal = {
  status: 503,
  error: 'MOQ_BRIDGE_AUTH_UNAVAILABLE',
  message: 'the key could not be checked; retry shortly',
};

function refuse(refusal: Refusal, requiredScope: string): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (refusal.status === 401) headers['www-authenticate'] = 'Bearer realm="wave"';
  if (refusal.status === 503) headers['retry-after'] = String(AUTH_RETRY_AFTER_SECONDS);
  return Response.json(
    {
      error: refusal.error,
      protocol: 'moq',
      message: refusal.message,
      metered: false,
      required_scope: requiredScope,
      docs: 'https://bridge.wave.online/llms.txt',
    },
    { status: refusal.status, headers },
  );
}

/** Same matching rule as the gateway: the exact scope, every scope of the resource, or every scope. */
function hasScope(scopes: unknown[], required: string): boolean {
  return scopes.includes('*') || scopes.includes(required) || scopes.includes(`${required.split(':')[0]}:*`);
}

/** Scopes of a confirmed key, or the refusal to send. Never logs or returns the key. */
async function verifyKey(key: string, gateway: string): Promise<unknown[] | Refusal> {
  try {
    const url = new URL('/v1/verify', gateway);
    if (url.protocol !== 'https:') return AUTH_UNAVAILABLE;
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      redirect: 'manual', // a redirect must not carry the key to another host
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return { status: res.status, error: 'MOQ_BRIDGE_KEY_REJECTED', message: 'the WAVE API gateway did not accept this key' };
    }
    if (res.status !== 200) return AUTH_UNAVAILABLE;
    const body = (await res.json()) as { ok?: unknown; principal?: { scopes?: unknown } } | null;
    const scopes = body?.principal?.scopes;
    return body?.ok === true && Array.isArray(scopes) ? scopes : AUTH_UNAVAILABLE;
  } catch {
    return AUTH_UNAVAILABLE;
  }
}

/**
 * Null when the gateway confirms the caller's key and it holds `requiredScope`; otherwise the refusal to
 * return. Call it BEFORE touching a container, so that a refused request costs nothing to serve.
 */
export async function refuseWithoutKey(
  request: Request,
  gateway: string | undefined,
  requiredScope: string,
): Promise<Response | null> {
  const key = /^Bearer +(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!key) return refuse(KEY_REQUIRED, requiredScope);
  const result = await verifyKey(key, gateway || DEFAULT_GATEWAY);
  if (!Array.isArray(result)) return refuse(result, requiredScope);
  if (hasScope(result, requiredScope)) return null;
  return refuse(
    { status: 403, error: 'MOQ_BRIDGE_SCOPE_REQUIRED', message: `this key does not hold ${requiredScope}` },
    requiredScope,
  );
}
