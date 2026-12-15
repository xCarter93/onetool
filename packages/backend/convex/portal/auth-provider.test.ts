// Plan 13-02 Wave 1: PORTAL-05 dual auth provider — flipped from red stub to green.
// Verifies that auth.config.ts declares BOTH the Clerk provider and the portal
// provider. Static file inspection is the lightest possible coverage given that
// auth.config.ts is consumed by Convex's auth runtime, not by user code.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("portal auth provider", () => {
	it("auth.config.ts contains both Clerk and portal providers with distinct applicationIDs", () => {
		const path = resolve(__dirname, "../auth.config.ts");
		const src = readFileSync(path, "utf-8");

		// The Clerk provider is declared literally; the portal providers are
		// generated from the shared audience list (PR #258: single source of
		// truth in portal/audiences.ts).
		expect(src).toContain('applicationID: "convex"');
		expect(src).toContain("PORTAL_JWT_AUDIENCES.map");
		expect(src).toContain("applicationID: audience");

		// The portal provider issuer must read from the server-only env var.
		expect(src).toContain("process.env.PORTAL_JWT_ISSUER");

		// [Review fix #9] Explicit JWKS URL — Convex cannot infer non-default
		// discovery paths from `issuer` alone.
		expect(src).toContain("/.well-known/portal-jwks.json");
		expect(src).toMatch(/jwks:\s*`/);

		// [Review fix CR-05] Portal provider must declare type:"customJwt"
		// (with `issuer` + `algorithm`) so Convex surfaces our custom RS256
		// claims on UserIdentity. The default OIDC-shaped entry would strip
		// custom claims and break getPortalSessionOrThrow.
		expect(src).toContain('type: "customJwt"');
		expect(src).toMatch(/issuer:\s*process\.env\.PORTAL_JWT_ISSUER/);
		expect(src).toContain('algorithm: "RS256"');
	});
});
