// wave-bridge-edge — /bridge caller check (#148).
//
// What these prove: with the container BOUND (the live setup), a request reaches the container only
// after the WAVE API gateway confirms the caller's own key and that key holds the route's scope. Every
// refusal happens before the container is touched, so a refused call starts no job.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import type { MoqEnv } from "../src/moq";

const containerFetch = vi.fn(async (_r: Request) => Response.json({ ok: true, service: "wave-moq-bridge" }));
vi.mock("@cloudflare/containers", () => ({
	Container: class {},
	getContainer: () => ({ fetch: containerFetch }),
}));

type WorkerEnv = Parameters<typeof worker.fetch>[1];
const KEY = "test-key-not-real";
const boundEnv = {
	...(env as unknown as MoqEnv),
	MOQ_BRIDGE: { idFromName: () => ({}) } as unknown as MoqEnv["MOQ_BRIDGE"],
	WAVE_MOQ_GATEWAY: "https://gateway.test",
};

const gatewayFetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
const principal = (scopes: string[]) => Response.json({ ok: true, principal: { organizationId: "org_test", scopes } });

async function call(init: RequestInit = {}, overrides: Partial<MoqEnv> = {}): Promise<Response> {
	const req = new Request("https://bridge.wave.online/bridge?n=1", init);
	return worker.fetch(req, { ...boundEnv, ...overrides } as WorkerEnv);
}
const withKey = (init: RequestInit = {}): RequestInit => ({ ...init, headers: { authorization: `Bearer ${KEY}` } });

beforeEach(() => {
	containerFetch.mockClear();
	gatewayFetch.mockReset();
	vi.stubGlobal("fetch", gatewayFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("/bridge refuses callers without a usable key", () => {
	it.each([
		["no Authorization header", {}],
		["a scheme other than Bearer", { authorization: "Basic dGVzdDp0ZXN0" }],
		["an empty Bearer value", { authorization: "Bearer " }],
		["forged gateway headers and no key", { "x-wave-org": "org_test", "x-wave-tier": "enterprise", "x-wave-scopes": "*" }],
	])("answers 401 to %s and never touches the gateway or the container", async (_name, headers) => {
		const res = await call({ headers: headers as Record<string, string> });
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(((await res.json()) as { error: string }).error).toBe("MOQ_BRIDGE_KEY_REQUIRED");
		expect(gatewayFetch).not.toHaveBeenCalled();
		expect(containerFetch).not.toHaveBeenCalled();
	});

	it.each([
		[401, "MOQ_BRIDGE_KEY_REJECTED"],
		[403, "MOQ_BRIDGE_KEY_REJECTED"],
	])("passes on the gateway's %i for a rejected key", async (status, error) => {
		gatewayFetch.mockResolvedValue(Response.json({ ok: false }, { status }));
		const res = await call(withKey());
		expect(res.status).toBe(status);
		const text = await res.text();
		expect(text).toContain(error);
		expect(text).not.toContain(KEY);
		expect(containerFetch).not.toHaveBeenCalled();
	});

	it.each([
		["GET", ["srt:read", "moq:write"], "moq:read"],
		["POST", ["moq:read"], "moq:write"],
	])("answers 403 to a %s whose key lacks the scope", async (method, scopes, required) => {
		gatewayFetch.mockResolvedValue(principal(scopes));
		const res = await call(withKey({ method }));
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: "MOQ_BRIDGE_SCOPE_REQUIRED", required_scope: required });
		expect(containerFetch).not.toHaveBeenCalled();
	});
});

describe("/bridge stays closed when the key cannot be checked", () => {
	it.each<[string, () => Promise<Response>]>([
		["a gateway 500", async () => new Response("down", { status: 500 })],
		["a gateway redirect", async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } })],
		["a network error or timeout", async () => Promise.reject(new Error("timeout"))],
		["a 200 that is not JSON", async () => new Response("<html>")],
		["a 200 without ok:true", async () => Response.json({ principal: { scopes: ["*"] } })],
		["a 200 without scopes", async () => Response.json({ ok: true, principal: {} })],
	])("answers 503 on %s", async (_name, reply) => {
		gatewayFetch.mockImplementation(reply);
		const res = await call(withKey());
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBe("5");
		expect(((await res.json()) as { error: string }).error).toBe("MOQ_BRIDGE_AUTH_UNAVAILABLE");
		expect(containerFetch).not.toHaveBeenCalled();
	});

	it("never sends a key to a gateway address that is not https", async () => {
		const res = await call(withKey(), { WAVE_MOQ_GATEWAY: "http://gateway.test" });
		expect(res.status).toBe(503);
		expect(gatewayFetch).not.toHaveBeenCalled();
		expect(containerFetch).not.toHaveBeenCalled();
	});
});

describe("/bridge serves a caller the gateway confirms", () => {
	it.each([[["moq:read"]], [["moq:*"]], [["*"]]])("runs the job for a key with %j", async (scopes) => {
		gatewayFetch.mockResolvedValue(principal(scopes));
		const res = await call(withKey());
		expect(res.status).toBe(200);
		expect(containerFetch).toHaveBeenCalledOnce();
	});

	it("sends the key only to the gateway's verify endpoint, never to the container", async () => {
		gatewayFetch.mockResolvedValue(principal(["moq:read"]));
		await call(withKey());
		expect(gatewayFetch).toHaveBeenCalledOnce();
		const [url, init] = gatewayFetch.mock.calls[0];
		expect(String(url)).toBe("https://gateway.test/v1/verify");
		expect(init?.method).toBe("POST");
		expect(init?.redirect).toBe("manual");
		expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
		const forwarded = containerFetch.mock.calls[0][0] as Request;
		expect(forwarded.headers.get("authorization")).toBeNull();
		expect(forwarded.url).not.toContain(KEY);
	});
});
