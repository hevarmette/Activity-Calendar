import type { MiddlewareHandler } from "hono";
import { isValidPgIdentifier, resolveUserSchemas, rootSql, runWithRequestDb } from "../db.js";

export interface UserSchemaMiddlewareOptions {
	lookupUserSchemas?: typeof resolveUserSchemas;
}

/**
 * Resolve the authenticated user's primary RW schema and read-only compare schemas
 * from `public.user_schemas`, then run the request inside a transaction with
 * `SET LOCAL ROLE calendar_app_<primarySchema>` so PostgreSQL enforces isolation.
 *
 * When `userEmail` is absent (local dev with Cloudflare Access bypassed), falls
 * back to `DB_SCHEMA` / `DB_COMPARE_SCHEMAS` without switching roles.
 */
export function createUserSchemaMiddleware(options: UserSchemaMiddlewareOptions = {}): MiddlewareHandler {
	const lookup = options.lookupUserSchemas ?? resolveUserSchemas;

	return async (c, next) => {
		const email = c.get("userEmail") as string | undefined;
		if (!email) {
			await next();
			return;
		}

		const mapping = await lookup(email);
		if (!mapping) {
			return c.json({ error: "Forbidden" }, 403);
		}

		if (!isValidPgIdentifier(mapping.primarySchema)) {
			console.error(`Invalid primary_schema '${mapping.primarySchema}' for user`);
			return c.json({ error: "Internal server error" }, 500);
		}

		const roleName = `calendar_app_${mapping.primarySchema}`;
		await rootSql.begin(async (tx) => {
			await tx.unsafe(`SET LOCAL ROLE ${roleName}`);
			await runWithRequestDb(
				{
					tx,
					primarySchema: mapping.primarySchema,
					compareSchemas: mapping.compareSchemas,
				},
				next,
			);
		});
	};
}
