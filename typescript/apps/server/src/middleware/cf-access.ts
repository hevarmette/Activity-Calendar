import type { MiddlewareHandler } from "hono";

export interface CfAccessOptions {
	isProduction?: boolean;
	teamDomain?: string;
	aud?: string;
	allowedEmails?: string[];
	jwksTtlMs?: number;
	fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	nowSeconds?: () => number;
}

interface CfJwtHeader {
	alg?: string;
	kid?: string;
}

interface CfJwtPayload {
	aud?: string | string[];
	iss?: string;
	exp?: number;
	nbf?: number;
	email?: string;
}

interface JwksResponse {
	keys?: Array<JsonWebKey & { kid?: string }>;
}

const CLOCK_SKEW_SECONDS = 60;
const MIN_FORCE_REFRESH_INTERVAL_MS = 30_000;

/** Strip optional scheme and trailing slashes from `CF_ACCESS_TEAM_DOMAIN`. */
export function normalizeTeamDomain(raw?: string): string {
	return (raw ?? "")
		.trim()
		.replace(/^https?:\/\//i, "")
		.replace(/\/+$/, "");
}

function base64UrlToUint8Array(segment: string): Uint8Array {
	const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
	const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function decodeBase64UrlJson<T>(segment: string): T {
	const bytes = base64UrlToUint8Array(segment);
	return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function matchesAudience(audClaim: string | string[] | undefined, expectedAud: string): boolean {
	if (typeof audClaim === "string") return audClaim === expectedAud;
	if (Array.isArray(audClaim)) return audClaim.includes(expectedAud);
	return false;
}

/**
 * Hono middleware enforcing Cloudflare Access JWT verification on `/api/*`.
 *
 * Activated whenever `NODE_ENV === "production"` or `CF_ACCESS_AUD` is set.
 * Fails closed (503) if enabled without complete configuration.
 */
export function createCfAccessMiddleware(options: CfAccessOptions = {}): MiddlewareHandler {
	const isProduction = options.isProduction ?? process.env.NODE_ENV === "production";
	const teamDomain = normalizeTeamDomain(options.teamDomain ?? process.env.CF_ACCESS_TEAM_DOMAIN);
	const expectedAud = (options.aud ?? process.env.CF_ACCESS_AUD ?? "").trim();
	const allowedEmails = (
		options.allowedEmails ??
		(process.env.CF_ACCESS_ALLOWED_EMAIL ?? "")
			.split(",")
			.map((email) => email.trim())
			.filter(Boolean)
	).map((email) => email.toLowerCase());
	const jwksTtlMs = options.jwksTtlMs ?? 10 * 60 * 1000;
	const fetchFn = options.fetchFn ?? fetch;
	const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

	const enabled = isProduction || expectedAud.length > 0;
	const certsUrl = teamDomain ? `https://${teamDomain}/cdn-cgi/access/certs` : "";
	const expectedIssuer = teamDomain ? `https://${teamDomain}` : "";

	let cachedKeys = new Map<string, CryptoKey>();
	let lastFetchedAt = 0;
	let inFlightJwks: Promise<void> | null = null;

	async function refreshJwks(): Promise<void> {
		if (inFlightJwks) return inFlightJwks;
		inFlightJwks = (async () => {
			const resp = await fetchFn(certsUrl, {
				signal: AbortSignal.timeout(10_000),
				headers: { Accept: "application/json" },
			});
			if (!resp.ok) {
				throw new Error(`Cloudflare Access JWKS fetch failed with HTTP ${resp.status}`);
			}
			const body = (await resp.json()) as JwksResponse;
			const nextKeys = new Map<string, CryptoKey>();
			for (const jwk of body.keys ?? []) {
				if (!jwk.kid) continue;
				const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
					"verify",
				]);
				nextKeys.set(jwk.kid, key);
			}
			cachedKeys = nextKeys;
			lastFetchedAt = Date.now();
		})().finally(() => {
			inFlightJwks = null;
		});
		return inFlightJwks;
	}

	async function getSigningKey(kid: string): Promise<CryptoKey | null> {
		const nowMs = Date.now();
		if (nowMs - lastFetchedAt > jwksTtlMs || cachedKeys.size === 0) {
			await refreshJwks();
		}
		const found = cachedKeys.get(kid);
		if (found) return found;

		if (nowMs - lastFetchedAt > MIN_FORCE_REFRESH_INTERVAL_MS) {
			await refreshJwks();
			return cachedKeys.get(kid) ?? null;
		}

		return null;
	}

	return async (c, next) => {
		if (!enabled) {
			await next();
			return;
		}

		if (!teamDomain || !expectedAud) {
			console.error("Cloudflare Access middleware enabled with incomplete configuration");
			return c.json({ error: "Authentication is not configured" }, 503);
		}

		const token = c.req.header("Cf-Access-Jwt-Assertion")?.trim();
		if (!token) {
			return c.json({ error: "Unauthorized" }, 401);
		}

		const parts = token.split(".");
		if (parts.length !== 3) {
			return c.json({ error: "Unauthorized" }, 401);
		}

		const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
		let header: CfJwtHeader;
		let payload: CfJwtPayload;
		let signatureBytes: Uint8Array;

		try {
			header = decodeBase64UrlJson<CfJwtHeader>(headerB64);
			payload = decodeBase64UrlJson<CfJwtPayload>(payloadB64);
			signatureBytes = base64UrlToUint8Array(signatureB64);
		} catch {
			return c.json({ error: "Unauthorized" }, 401);
		}

		if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
			return c.json({ error: "Unauthorized" }, 401);
		}

		let signingKey: CryptoKey | null;
		try {
			signingKey = await getSigningKey(header.kid);
		} catch (err) {
			console.error("Failed to fetch Cloudflare Access JWKS:", err);
			return c.json({ error: "Unauthorized" }, 401);
		}
		if (!signingKey) {
			return c.json({ error: "Unauthorized" }, 401);
		}

		const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
		const validSignature = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			signingKey,
			new Uint8Array(signatureBytes),
			signingInput,
		);
		if (!validSignature) {
			return c.json({ error: "Unauthorized" }, 401);
		}

		const now = nowSeconds();
		if (payload.iss !== expectedIssuer) {
			return c.json({ error: "Unauthorized" }, 401);
		}
		if (!matchesAudience(payload.aud, expectedAud)) {
			return c.json({ error: "Unauthorized" }, 401);
		}
		if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= now - CLOCK_SKEW_SECONDS) {
			return c.json({ error: "Unauthorized" }, 401);
		}
		if (payload.nbf !== undefined) {
			if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > now + CLOCK_SKEW_SECONDS) {
				return c.json({ error: "Unauthorized" }, 401);
			}
		}

		const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
		if (!email) {
			return c.json({ error: "Unauthorized" }, 401);
		}
		if (allowedEmails.length > 0 && !allowedEmails.includes(email)) {
			return c.json({ error: "Forbidden" }, 403);
		}

		c.set("userEmail", email);
		await next();
	};
}
