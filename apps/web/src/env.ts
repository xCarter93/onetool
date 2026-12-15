import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

export const env = createEnv({
	server: {
		CLERK_SECRET_KEY: z.string().min(1),
		CLERK_USER_WEBHOOK_SECRET: z.string().min(1),
		CLERK_BILLING_WEBHOOK_SECRET: z.string().min(1),
		BOLDSIGN_API_KEY: z.string().min(1),
		BOLDSIGN_WEBHOOK_SECRET: z.string().optional(),
		OPENAI_API_KEY: z.string().min(1),
		UNSPLASH_ACCESS_KEY: z.string().min(1),
		UNSPLASH_SECRET_KEY: z.string().min(1),
		UNSPLASH_APP_ID: z.string().min(1),
		CLERK_ISSUER_DOMAIN: z.string().min(1),
		RESEND_API_KEY: z.string().min(1),
		RESEND_WEBHOOK_SECRET: z.string().min(1),
		STRIPE_SECRET_KEY: z.string().min(1),
		// NOTE: the application fee is charged by the Convex backend, which reads
		// STRIPE_APPLICATION_FEE_CENTS from the Convex deployment env — not here.
		MAPBOX_API_KEY: z.string().min(1),
		// Server-only portal session JWT keys.
		PORTAL_JWT_PRIVATE_KEY: z
			.string()
			.refine(
				(s) =>
					s.includes("-----BEGIN") &&
					s.includes("PRIVATE KEY") &&
					s.includes("-----END"),
				{ message: "PORTAL_JWT_PRIVATE_KEY must be a PEM-encoded private key" },
			),
		PORTAL_JWT_JWKS: z.string().refine(
			(s) => {
				try {
					const parsed = JSON.parse(s);
					return (
						parsed &&
						Array.isArray(parsed.keys) &&
						parsed.keys.length > 0 &&
						parsed.keys.every(
							(k: unknown) =>
								typeof k === "object" &&
								k !== null &&
								typeof (k as { kty?: unknown }).kty === "string",
						)
					);
				} catch {
					return false;
				}
			},
			{
				message:
					"PORTAL_JWT_JWKS must be a JSON JWKS with a non-empty keys array",
			},
		),
		PORTAL_JWT_ISSUER: z.string().url(),
		// Shared secret for proxied Convex OTP rate-limit actions.
		PORTAL_OTP_REQUEST_SECRET: z.string().min(16),
		// Optional: proves to the Convex portal actions that a call came through
		// these routes. Falls back to PORTAL_OTP_REQUEST_SECRET when unset, so
		// no new variable is required to deploy.
		PORTAL_ATTESTATION_SECRET: z.string().min(16).optional(),
		// Optional: proves to the Convex community httpActions that a lead or a
		// view beacon came through these routes. Falls back to
		// PORTAL_OTP_REQUEST_SECRET when unset, so no new variable is required.
		COMMUNITY_PUBLIC_SECRET: z.string().min(16).optional(),
	},
	client: {
		NEXT_PUBLIC_CONVEX_URL: z.string().min(1),
		NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string().min(1),
		NEXT_PUBLIC_CLERK_FRONTEND_API_URL: z.string().min(1),
		NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: z.string().min(1),
		NEXT_PUBLIC_POSTHOG_KEY: z.string().min(1),
		NEXT_PUBLIC_POSTHOG_HOST: z.string().url(),
		NEXT_PUBLIC_MAPBOX_API_KEY: z.string().min(1),
	},
	experimental__runtimeEnv: {
		NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:
			process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
		NEXT_PUBLIC_CONVEX_URL: process.env.NEXT_PUBLIC_CONVEX_URL,
		NEXT_PUBLIC_CLERK_FRONTEND_API_URL:
			process.env.NEXT_PUBLIC_CLERK_FRONTEND_API_URL,
		NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY:
			process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
		NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY,
		NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
		NEXT_PUBLIC_MAPBOX_API_KEY: process.env.NEXT_PUBLIC_MAPBOX_API_KEY,
	},
});
