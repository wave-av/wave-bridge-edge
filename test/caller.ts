// Shared stand-ins for a caller the gateway confirms. The caller check itself is covered in bridge-auth.spec.ts.
import { vi } from "vitest";

export const KEY = "test-key-not-real";
export const keyHeaders = { authorization: `Bearer ${KEY}` };
/** Never limits, so that a test does not depend on how many requests the others sent. */
export const openLimiter = { limit: async () => ({ success: true }) };
/** The gateway answers every key with `scopes`. Undo with vi.unstubAllGlobals(). */
export function confirmKey(scopes: string[] = ["*"]): void {
	vi.stubGlobal("fetch", async () => Response.json({ ok: true, principal: { organizationId: "org_test", scopes } }));
}
