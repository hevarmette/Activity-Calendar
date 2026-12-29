import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createCfAccessMiddleware, normalizeTeamDomain } from "./cf-access.js";

function toBase64Url(input: Uint8Array | string): string {
	const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function generateRsaKeyPair(kid: string) {
	const keyPair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	);
	const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
	return {
		kid,
		privateKey: keyPair.privateKey,
		publicJwk: { ...publicJwk, kid, use: "sig", alg: "RS256" },
	};
}

async function signJwt(
	header: Record<string, unknown>,
	payload: Record<string, unknown>,
	privateKey: CryptoKey,
): Promise<string> {
	const headerB64 = toBase64Url(JSON.stringify(header));
	const payloadB64 = toBase64Url(JSON.stringify(payload));
	const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
	const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput));
	return `${headerB64}.${payloadB64}.${toBase64Url(signature)}`;
}

describe("normalizeTeamDomain", () => {
	test("strips scheme and trailing slashes", () => {
		expect(normalizeTeamDomain("https://myteam.cloudflareaccess.com/")).toBe("myteam.cloudflareaccess.com");
		expect(normalizeTeamDomain("  http://myteam.cloudflareaccess.com/// ")).toBe("myteam.cloudflareaccess.com");
		expect(normalizeTeamDomain(undefined)).toBe("");
	});
});

describe("createCfAccessMiddleware", () => {
	const TEAM_DOMAIN = "test-team.cloudflareaccess.com";
	const AUD = "aud-tag-123";
	const ALLOWED_EMAIL = "athlete@example.com";
	const NOW = 1_750_000_000;

	function buildTestApp(options: Parameters<typeof createCfAccessMiddleware>[0]) {
		const app = new Hono();
		app.use("/api/*", createCfAccessMiddleware(options));
		app.get("/api/ping", (c) => c.json({ ok: true }));
		app.get("/health", (c) => c.json({ status: "ok" }));
		return app;
	}

	test("bypasses auth in non-production when AUD is unset", async () => {
		const app = buildTestApp({ isProduction: false, aud: "", teamDomain: "", allowedEmails: [] });
		const res = await app.request("/api/ping");
		expect(res.status).toBe(200);
	});

	test("fails closed with 503 in production when config is incomplete", async () => {
		const app = buildTestApp({ isProduction: true, aud: AUD, teamDomain: "", allowedEmails: [ALLOWED_EMAIL] });
		const res = await app.request("/api/ping");
		expect(res.status).toBe(503);
	});

	test("returns 401 when Cf-Access-Jwt-Assertion header is missing", async () => {
		const key = await generateRsaKeyPair("kid-1");
		const app = buildTestApp({
			isProduction: true,
			teamDomain: TEAM_DOMAIN,
			aud: AUD,
			allowedEmails: [ALLOWED_EMAIL],
			fetchFn: async () => new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
			nowSeconds: () => NOW,
		});
		const res = await app.request("/api/ping");
		expect(res.status).toBe(401);
		expect((await app.request("/health")).status).toBe(200);
	});

	test("accepts valid JWT with string aud and case-insensitive email", async () => {
		const key = await generateRsaKeyPair("kid-1");
		const token = await signJwt(
			{ alg: "RS256", kid: "kid-1" },
			{
				aud: AUD,
				iss: `https://${TEAM_DOMAIN}`,
				exp: NOW + 300,
				nbf: NOW - 10,
				email: "Athlete@Example.com",
			},
			key.privateKey,
		);
		const app = buildTestApp({
			isProduction: true,
			teamDomain: TEAM_DOMAIN,
			aud: AUD,
			allowedEmails: [ALLOWED_EMAIL],
			fetchFn: async () => new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
			nowSeconds: () => NOW,
		});

		const res = await app.request("/api/ping", {
			headers: { "Cf-Access-Jwt-Assertion": token },
		});
		expect(res.status).toBe(200);
	});

	test("accepts any valid JWT email when allowedEmails is empty", async () => {
		const key = await generateRsaKeyPair("kid-1");
		const token = await signJwt(
			{ alg: "RS256", kid: "kid-1" },
			{
				aud: AUD,
				iss: `https://${TEAM_DOMAIN}`,
				exp: NOW + 300,
				email: "someone-else@example.com",
			},
			key.privateKey,
		);
		const app = buildTestApp({
			isProduction: true,
			teamDomain: TEAM_DOMAIN,
			aud: AUD,
			allowedEmails: [],
			fetchFn: async () => new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
			nowSeconds: () => NOW,
		});

		const res = await app.request("/api/ping", {
			headers: { "Cf-Access-Jwt-Assertion": token },
		});
		expect(res.status).toBe(200);
	});

	test("accepts valid JWT with array aud", async () => {
		const key = await generateRsaKeyPair("kid-1");
		const token = await signJwt(
			{ alg: "RS256", kid: "kid-1" },
			{
				aud: ["other-aud", AUD],
				iss: `https://${TEAM_DOMAIN}`,
				exp: NOW + 300,
				email: ALLOWED_EMAIL,
			},
			key.privateKey,
		);
		const app = buildTestApp({
			isProduction: false,
			teamDomain: TEAM_DOMAIN,
			aud: AUD,
			allowedEmails: [ALLOWED_EMAIL],
			fetchFn: async () => new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
			nowSeconds: () => NOW,
		});

		const res = await app.request("/api/ping", {
			headers: { "Cf-Access-Jwt-Assertion": token },
		});
		expect(res.status).toBe(200);
	});

	test("rejects wrong algorithm, tampered signature, expired token, wrong aud, wrong iss, and disallowed email", async () => {
		const key = await generateRsaKeyPair("kid-1");
		const otherKey = await generateRsaKeyPair("kid-1");
		const app = buildTestApp({
			isProduction: true,
			teamDomain: TEAM_DOMAIN,
			aud: AUD,
			allowedEmails: [ALLOWED_EMAIL],
			fetchFn: async () => new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
			nowSeconds: () => NOW,
		});

		const basePayload = {
			aud: AUD,
			iss: `https://${TEAM_DOMAIN}`,
			exp: NOW + 300,
			email: ALLOWED_EMAIL,
		};

		const badAlg = await signJwt({ alg: "HS256", kid: "kid-1" }, basePayload, key.privateKey);
		expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": badAlg } })).status).toBe(401);

		const badSig = await signJwt({ alg: "RS256", kid: "kid-1" }, basePayload, otherKey.privateKey);
		expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": badSig } })).status).toBe(401);

		const expired = await signJwt({ alg: "RS256", kid: "kid-1" }, { ...basePayload, exp: NOW - 120 }, key.privateKey);
		expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": expired } })).status).toBe(401);

		const wrongAud = await signJwt(
			{ alg: "RS256", kid: "kid-1" },
			{ ...basePayload, aud: "wrong-aud" },
			key.privateKey,
		);
		expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": wrongAud } })).status).toBe(401);

		const wrongIss = await signJwt(
			{ alg: "RS256", kid: "kid-1" },
			{ ...basePayload, iss: "https://attacker.cloudflareaccess.com" },
			key.privateKey,
		);
		expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": wrongIss } })).status).toBe(401);

		const wrongEmail = await signJwt(
			{ alg: "RS256", kid: "kid-1" },
			{ ...basePayload, email: "stranger@example.com" },
			key.privateKey,
		);
		expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": wrongEmail } })).status).toBe(403);
	});

	test("refreshes JWKS on key rotation when kid is missing and cache is stale", async () => {
		const key1 = await generateRsaKeyPair("kid-old");
		const key2 = await generateRsaKeyPair("kid-new");
		let fetchCount = 0;

		const app = buildTestApp({
			isProduction: true,
			teamDomain: TEAM_DOMAIN,
			aud: AUD,
			allowedEmails: [ALLOWED_EMAIL],
			jwksTtlMs: 60 * 60 * 1000,
			fetchFn: async () => {
				fetchCount += 1;
				const keys = fetchCount === 1 ? [key1.publicJwk] : [key1.publicJwk, key2.publicJwk];
				return new Response(JSON.stringify({ keys }), { status: 200 });
			},
			nowSeconds: () => NOW,
		});

		const origDateNow = Date.now;
		let fakeNowMs = 1_750_000_000_000;
		Date.now = () => fakeNowMs;
		try {
			const token1 = await signJwt(
				{ alg: "RS256", kid: "kid-old" },
				{ aud: AUD, iss: `https://${TEAM_DOMAIN}`, exp: NOW + 300, email: ALLOWED_EMAIL },
				key1.privateKey,
			);
			expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": token1 } })).status).toBe(200);
			expect(fetchCount).toBe(1);

			fakeNowMs += 35_000; // > 30s force-refresh cooldown, < 1hr TTL
			const token2 = await signJwt(
				{ alg: "RS256", kid: "kid-new" },
				{ aud: AUD, iss: `https://${TEAM_DOMAIN}`, exp: NOW + 300, email: ALLOWED_EMAIL },
				key2.privateKey,
			);
			expect((await app.request("/api/ping", { headers: { "Cf-Access-Jwt-Assertion": token2 } })).status).toBe(200);
			expect(fetchCount).toBe(2);
		} finally {
			Date.now = origDateNow;
		}
	});
});
