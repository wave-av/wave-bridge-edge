// wave-bridge-edge — /bridge caller check (#148).
//
// What these prove: with the container BOUND (the live setup), a request reaches the container only
// after the WAVE API gateway confirms the caller's own key and that key holds the route's scope. Every
// refusal happens before the container is touched, so a refused call starts no job.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import type { MoqEnv } from "../src/moq";
import type { BridgeEnv } from "../src/srt";
import { KEY, openLimiter } from "./caller";

const containerFetch = vi.fn(async (_r: Request) => Response.json({ ok: true, service: "wave-moq-bridge" }));
vi.mock("@cloudflare/containers", () => ({
	Container: class {},
	getContainer: () => ({ fetch: containerFetch }),
}));

type WorkerEnv = Parameters<typeof worker.fetch>[1];
const limiter = { limit: vi.fn(openLimiter.limit) };
const boundEnv = {
	...(env as unknown as MoqEnv),
	MOQ_BRIDGE: { idFromName: () => ({}) } as unknown as MoqEnv["MOQ_BRIDGE"],
	WAVE_MOQ_GATEWAY: "https://gateway.test",
	BRIDGE_RATE_LIMITER: limiter,
};

const gatewayFetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
const principal = (scopes: string[]) => Response.json({ ok: true, principal: { organizationId: "org_test", scopes } });

async function call(init: RequestInit = {}, overrides: Record<string, unknown> = {}, path = "/bridge?n=1"): Promise<Response> {
	const req = new Request(`https://bridge.wave.online${path}`, init);
	return worker.fetch(req, { ...boundEnv, ...overrides } as WorkerEnv);
}
const withKey = (init: RequestInit = {}): RequestInit => ({ ...init, headers: { authorization: `Bearer ${KEY}` } });

beforeEach(() => {
	containerFetch.mockClear();
	limiter.limit.mockReset().mockImplementation(openLimiter.limit);
	gatewayFetch.mockReset();
	vi.stubGlobal("fetch", gatewayFetch);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("/bridge refuses callers without a usable key", () => {
	it.each([
		["no Authorization header", {}],
		["a scheme other than Bearer", { authorization: "Basic dGVzdDp0ZXN0" }],
		["an empty Bearer value", { authorization: "Bearer " }],
		["two keys in one header", { authorization: "Bearer a, Bearer b" }],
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
		["HEAD", "/bridge"],
		["OPTIONS", "/bridge"],
		["GET", "/bridge/anything"],
	])("answers 401 to %s %s without a key", async (method, path) => {
		const res = await call({ method }, {}, path);
		expect(res.status).toBe(401);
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
		["a 200 without an organization", async () => Response.json({ ok: true, principal: { scopes: ["*"] } })],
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

	it("gives up on a gateway that never answers", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
		// Hangs unless the request carries the time limit, so this test fails if the limit is dropped.
		gatewayFetch.mockImplementation((_url, init) =>
			init?.signal?.aborted ? Promise.reject(new Error("aborted")) : new Promise<Response>(() => {}),
		);
		const res = await call(withKey());
		expect(res.status).toBe(503);
		expect(timeout).toHaveBeenCalledWith(5000);
		expect(containerFetch).not.toHaveBeenCalled();
	}, 2000);
});

describe("one organization cannot start unlimited jobs", () => {
	it("answers 429 over the limit, counted per organization, and starts no job", async () => {
		gatewayFetch.mockResolvedValue(principal(["moq:read"]));
		limiter.limit.mockResolvedValue({ success: false });
		const res = await call(withKey());
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe("60");
		expect(((await res.json()) as { error: string }).error).toBe("MOQ_BRIDGE_RATE_LIMITED");
		expect(limiter.limit).toHaveBeenCalledWith({ key: "bridge:org_test" });
		expect(containerFetch).not.toHaveBeenCalled();
	});

	it.each([
		["is not bound", undefined],
		["throws", { limit: async () => Promise.reject(new Error("limiter down")) }],
	])("answers 503 when the limiter %s", async (_name, broken) => {
		gatewayFetch.mockResolvedValue(principal(["moq:read"]));
		const res = await call(withKey(), { BRIDGE_RATE_LIMITER: broken });
		expect(res.status).toBe(503);
		expect(containerFetch).not.toHaveBeenCalled();
	});
});

describe("every other route that can start a container has the same check", () => {
	const bound = { idFromName: () => ({}) } as unknown;
	const armed = {
		BRIDGE_FORWARD_ENABLED: "true",
		SRT_BRIDGE: bound,
		NDI_BRIDGE: bound,
		OMT_BRIDGE: bound,
		FFMPEG_BRIDGE: bound,
	} as Partial<BridgeEnv>;
	const egress = JSON.stringify({
		mode: "recorded",
		org: "org_test",
		sessionId: "s1",
		objectUrl: "https://r2.example/recording.webm?sig=x",
		target: "srt",
		destUrl: "srt://listener.example:9000?mode=caller",
	});
	const routes: [string, string, string | undefined, string][] = [
		["/srt/play", "SRT", undefined, "srt:write"],
		["/ndi/play", "NDI", undefined, "ndi:write"],
		["/omt/play", "OMT", undefined, "omt:write"],
		["/playout", "PLAYOUT", undefined, "playout:write"],
		["/egress", "PLAYOUT", egress, "playout:write"],
	];

	it.each(routes)("POST %s without a key gets 401 even when it is switched on", async (path, name, body, scope) => {
		const res = await call({ method: "POST", body }, armed, path);
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ error: `${name}_BRIDGE_KEY_REQUIRED`, required_scope: scope });
		expect(containerFetch).not.toHaveBeenCalled();
	});

	it.each(routes)("POST %s forwards for a key with its scope, without the key", async (path, _name, body, scope) => {
		gatewayFetch.mockResolvedValue(principal([scope]));
		const res = await call(withKey({ method: "POST", body }), armed, path);
		expect(res.status).toBe(200);
		expect(containerFetch).toHaveBeenCalledOnce();
		expect((containerFetch.mock.calls[0][0] as Request).headers.get("authorization")).toBeNull();
	});
});

describe("/bridge serves a caller the gateway confirms", () => {
	it("runs a POST for a key with moq:write", async () => {
		gatewayFetch.mockResolvedValue(principal(["moq:write"]));
		expect((await call(withKey({ method: "POST" }))).status).toBe(200);
		expect(containerFetch).toHaveBeenCalledOnce();
	});

	it.each([
		["x", "100"],
		["NaN", "100"],
		["Infinity", "100"],
		["2.9", "2"],
		["-5", "1"],
	])("turns n=%s into %s, so every job can end", async (n, expected) => {
		gatewayFetch.mockResolvedValue(principal(["moq:read"]));
		await call(withKey(), {}, `/bridge?n=${n}`);
		const forwarded = new URL((containerFetch.mock.calls[0][0] as Request).url);
		expect(forwarded.searchParams.get("n")).toBe(expected);
	});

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
