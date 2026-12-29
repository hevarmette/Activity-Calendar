import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { isValidPgIdentifier } from "../db.js";
import { createUserSchemaMiddleware } from "./user-schema.js";

describe("isValidPgIdentifier", () => {
	test("accepts lowercase snake_case identifiers and rejects injection characters", () => {
		expect(isValidPgIdentifier("act")).toBe(true);
		expect(isValidPgIdentifier("ado_2")).toBe(true);
		expect(isValidPgIdentifier("act; DROP TABLE activity")).toBe(false);
		expect(isValidPgIdentifier("Act")).toBe(false);
		expect(isValidPgIdentifier("")).toBe(false);
	});
});

describe("createUserSchemaMiddleware", () => {
	test("passes through when userEmail is absent (dev bypass)", async () => {
		const app = new Hono();
		app.use("/api/*", createUserSchemaMiddleware({ lookupUserSchemas: async () => null }));
		app.get("/api/ping", (c) => c.json({ ok: true }));

		const res = await app.request("/api/ping");
		expect(res.status).toBe(200);
	});

	test("returns 403 when authenticated email is not in public.user_schemas", async () => {
		const app = new Hono();
		app.use("/api/*", async (c, next) => {
			c.set("userEmail", "unknown@example.com");
			await next();
		});
		app.use("/api/*", createUserSchemaMiddleware({ lookupUserSchemas: async () => null }));
		app.get("/api/ping", (c) => c.json({ ok: true }));

		const res = await app.request("/api/ping");
		expect(res.status).toBe(403);
	});

	test("returns 500 when mapped primary_schema is an invalid identifier", async () => {
		const app = new Hono();
		app.use("/api/*", async (c, next) => {
			c.set("userEmail", "bad@example.com");
			await next();
		});
		app.use(
			"/api/*",
			createUserSchemaMiddleware({
				lookupUserSchemas: async () => ({ primarySchema: "bad-schema!", compareSchemas: [] }),
			}),
		);
		app.get("/api/ping", (c) => c.json({ ok: true }));

		const res = await app.request("/api/ping");
		expect(res.status).toBe(500);
	});
});
