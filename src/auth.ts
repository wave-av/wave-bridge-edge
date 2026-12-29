// Caller check for every route that can start a container: /bridge, and /srt, /ndi, /omt, /playout and
// /egress once they are switched on (#148).
//
// This worker is attached straight to bridge.wave.online, so requests arrive without passing the WAVE API
// gateway first. The gateway stays the only authority on keys: this module hands it the caller's own bearer
// at POST /v1/verify and acts on the answer. It holds no key store and trusts no client-sent `x-wave-*`
// header. Every outcome other than a clear yes refuses the request (fail closed).
//
// /v1/verify does not count requests, so a limit per organization here keeps one key from starting
// unlimited jobs. The number is in wrangler.toml ([[ratelimits]]). Cloudflare counts it per location.

const DEFAULT_GATEWAY = 'https://api.wave.online';
const VERIFY_TIMEOUT_MS = 5000;
const AUTH_RETRY_AFTER_SECONDS = 5;
/** Matches `period` in wrangler.toml [[ratelimits]]. */
const LIMIT_RETRY_AFTER_SECONDS = 60;

export interface CallerCheckEnv {
  /** Gateway origin that checks caller keys. Must be https. Defaults to https://api.wave.online. */
  WAVE_MOQ_GATEWAY?: string;
  /** Requests per organization. Absent → every keyed request is refused with 503. */
  BRIDGE_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

type Refusal = { status: 401 | 403 | 429 | 503; error: string; message: string };
type Caller = { organizationId: string; scopes: unknown[] };

const KEY_REQUIRED: Refusal = {
  status: 401,
  error: 'KEY_REQUIRED',
  message: 'send a WAVE API key as Authorization: Bearer <key>',
};
const RATE_LIMITED: Refusal = {
  status: 429,
  error: 'RATE_LIMITED',
  message: 'too many requests for this organization; retry in a minute',
};
const AUTH_UNAVAILABLE: Refusal = {
  status: 503,
  error: 'AUTH_UNAVAILABLE',
  message: 'the caller could not be checked; retry shortly',
};

function refuse(refusal: Refusal, protocol: string, requiredScope: string): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (refusal.status === 401) headers['www-authenticate'] = 'Bearer realm="wave"';
  if (refusal.status === 429) headers['retry-after'] = String(LIMIT_RETRY_AFTER_SECONDS);
  if (refusal.status === 503) headers['retry-after'] = String(AUTH_RETRY_AFTER_SECONDS);
  return Response.json(
    {
      error: `${protocol.toUpperCase()}_BRIDGE_${refusal.error}`,
      protocol,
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

/** Who a confirmed key belongs to, or the refusal to send. Never logs or returns the key. */
async function verifyKey(key: string, gateway: string): Promise<Caller | Refusal> {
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
      return { status: res.status, error: 'KEY_REJECTED', message: 'the WAVE API gateway did not accept this key' };
    }
    if (res.status !== 200) return AUTH_UNAVAILABLE;
    const body = (await res.json()) as { ok?: unknown; principal?: { organizationId?: unknown; scopes?: unknown } } | null;
    const { organizationId, scopes } = body?.principal ?? {};
    if (body?.ok !== true || typeof organizationId !== 'string' || !organizationId || !Array.isArray(scopes)) {
      return AUTH_UNAVAILABLE;
    }
    return { organizationId, scopes };
  } catch {
    return AUTH_UNAVAILABLE;
  }
}

async function withinLimit(env: CallerCheckEnv, organizationId: string): Promise<true | Refusal> {
  try {
    if (!env.BRIDGE_RATE_LIMITER) return AUTH_UNAVAILABLE;
    const { success } = await env.BRIDGE_RATE_LIMITER.limit({ key: `bridge:${organizationId}` });
    return success ? true : RATE_LIMITED;
  } catch {
    return AUTH_UNAVAILABLE;
  }
}

/**
 * Null when the gateway confirms the caller's key, it holds the scope for this method (GET and HEAD read,
 * the rest write) and its organization is within the limit. Otherwise the refusal to return. Call it
 * BEFORE touching a container, so that a refused request starts no job.
 */
export async function refuseWithoutKey(
  request: Request,
  env: CallerCheckEnv,
  protocol: string,
  scopes: { read: string; write: string },
): Promise<Response | null> {
  const requiredScope = request.method === 'GET' || request.method === 'HEAD' ? scopes.read : scopes.write;
  const no = (refusal: Refusal) => refuse(refusal, protocol, requiredScope);
  const key = /^Bearer +(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!key) return no(KEY_REQUIRED);
  const caller = await verifyKey(key, env.WAVE_MOQ_GATEWAY || DEFAULT_GATEWAY);
  if ('error' in caller) return no(caller);
  if (!hasScope(caller.scopes, requiredScope)) {
    return no({ status: 403, error: 'SCOPE_REQUIRED', message: `this key does not hold ${requiredScope}` });
  }
  const limit = await withinLimit(env, caller.organizationId);
  return limit === true ? null : no(limit);
}
