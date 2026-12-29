import { AsyncLocalStorage } from "node:async_hooks";
import postgres from "postgres";

export type SslOption = false | "require";

/**
 * Determine whether the Postgres client should require TLS.
 *
 * - `DB_SSL=false` explicitly disables TLS.
 * - `DB_SSL=require` or `DB_SSL=true` explicitly requires TLS.
 * - `NODE_ENV=production` requires TLS by default.
 * - A `DATABASE_URL` pointing to a non-local host requires TLS by default.
 */
export function resolveSslOption(databaseUrl?: string): SslOption {
	const dbSsl = process.env.DB_SSL?.trim().toLowerCase();
	if (dbSsl === "false") return false;
	if (dbSsl === "require" || dbSsl === "true") return "require";
	if (process.env.NODE_ENV === "production") return "require";

	if (databaseUrl) {
		try {
			const hostname = new URL(databaseUrl).hostname.toLowerCase();
			if (hostname && hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "::1") {
				return "require";
			}
		} catch {
			return "require";
		}
	}

	return false;
}

const databaseUrl = process.env.DATABASE_URL?.trim() || undefined;
const poolMax = Number(process.env.DB_POOL_MAX) || 5;
const sslOption = resolveSslOption(databaseUrl);

const sharedOptions = {
	max: poolMax,
	idle_timeout: 20,
	connect_timeout: 15,
	ssl: sslOption,
	types: {
		// `timestamp without time zone` (activity.local_timestamp) is wall-clock time. Return it as a
		// timezone-less ISO string instead of a Date, which would be interpreted in the Node
		// process's timezone and shift the displayed time whenever server and browser differ.
		timestampNaive: {
			to: 1114,
			from: [1114],
			serialize: (x: string) => x,
			parse: (x: string) => x.replace(" ", "T"),
		},
	},
	transform: {
		column: { from: postgres.toCamel },
	},
};

export const rootSql = databaseUrl
	? postgres(databaseUrl, sharedOptions)
	: postgres({
			host: process.env.DB_HOST || "localhost",
			port: Number(process.env.DB_PORT) || 5432,
			database: process.env.DB_NAME || "postgres",
			username: process.env.DB_USER || "postgres",
			password: process.env.DB_PASSWORD || "",
			...sharedOptions,
		});

export interface RequestDbContext {
	tx: postgres.TransactionSql;
	primarySchema: string;
	compareSchemas: readonly string[];
}

const requestStorage = new AsyncLocalStorage<RequestDbContext>();

/** Run `fn` with a request-scoped transaction (`SET LOCAL ROLE`) and schema allowlist. */
export function runWithRequestDb<T>(ctx: RequestDbContext, fn: () => Promise<T>): Promise<T> {
	return requestStorage.run(ctx, fn);
}

/** Validate a Postgres schema/role identifier fragment before `SET LOCAL ROLE`. */
export function isValidPgIdentifier(name: string): boolean {
	return /^[a-z_][a-z0-9_]*$/.test(name);
}

/** Gracefully close all Postgres pool connections during server shutdown. */
export async function closeDb(): Promise<void> {
	await rootSql.end({ timeout: 5 });
}

export const DEFAULT_SCHEMA = process.env.DB_SCHEMA || "public";

/**
 * Additional schemas that read-only routes are allowed to target via the
 * optional `?schema=` query parameter (Feature #6 — cross-schema comparison).
 *
 * Used as the local-dev fallback when no per-user `AsyncLocalStorage` context
 * is active (i.e. when Cloudflare Access is bypassed).
 */
export const DEFAULT_COMPARE_SCHEMAS: readonly string[] = Object.freeze(
	(process.env.DB_COMPARE_SCHEMAS || "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0 && s !== DEFAULT_SCHEMA)
		// De-duplicate while preserving order.
		.filter((s, i, arr) => arr.indexOf(s) === i),
);

/** Return the active user's primary read/write schema (or `DEFAULT_SCHEMA` in dev). */
export function getPrimarySchema(): string {
	return requestStorage.getStore()?.primarySchema ?? DEFAULT_SCHEMA;
}

/** Return the active user's read-only comparison schemas. */
export function getCompareSchemas(): readonly string[] {
	return requestStorage.getStore()?.compareSchemas ?? DEFAULT_COMPARE_SCHEMAS;
}

/**
 * Look up a user's primary schema and all other comparison schemas from `public.user_schemas`.
 * Returns `null` if the email is not registered.
 */
export async function resolveUserSchemas(
	email: string,
): Promise<{ primarySchema: string; compareSchemas: string[] } | null> {
	const normalized = email.trim().toLowerCase();
	if (!normalized) return null;

	const rows = await rootSql<{ primarySchema: string }[]>`
		SELECT primary_schema
		FROM public.user_schemas
		WHERE email = ${normalized}
		LIMIT 1
	`;
	const primarySchema = rows[0]?.primarySchema?.trim().toLowerCase();
	if (!primarySchema) return null;

	const compareRows = await rootSql<{ primarySchema: string }[]>`
		SELECT DISTINCT primary_schema
		FROM public.user_schemas
		WHERE primary_schema <> ${primarySchema}
		ORDER BY primary_schema
	`;
	const compareSchemas = compareRows
		.map((row) => row.primarySchema.trim().toLowerCase())
		.filter(Boolean);

	return { primarySchema, compareSchemas };
}

/**
 * Thrown when a requested schema name is not part of the read allowlist.
 *
 * Carries the offending {@link schemaName} so route handlers can surface a
 * precise `400` response to the client.
 */
export class UnknownSchemaError extends Error {
	/** The schema name that was requested but not allowlisted. */
	readonly schemaName: string;

	constructor(schemaName: string) {
		super(`Unknown schema '${schemaName}'`);
		this.name = "UnknownSchemaError";
		this.schemaName = schemaName;
	}
}

/**
 * Resolve the schema a read-only route should query.
 *
 * - `undefined` or empty input → the primary {@link SCHEMA}.
 * - A value present in the read allowlist → that value.
 * - Anything else → throws {@link UnknownSchemaError}.
 *
 * Although `sql()` already escapes identifiers (so this is not an injection
 * guard), we still validate the requested name against the explicit allowlist
 * so that a caller can only reach schemas the operator has intentionally
 * exposed via `DB_COMPARE_SCHEMAS` — never an arbitrary schema that happens to
 * exist in the database.
 *
 * @param requested - The raw `?schema=` query value, if any.
 * @returns The resolved, allowlisted schema name.
 * @throws {UnknownSchemaError} If `requested` is non-empty and not allowlisted.
 */
export function resolveReadSchema(requested?: string): string {
	const primary = getPrimarySchema();
	if (requested === undefined || requested === "") return primary;
	if (requested === primary || getCompareSchemas().includes(requested)) return requested;
	throw new UnknownSchemaError(requested);
}

/**
 * Guard a write route against a mismatched `?schema=` query parameter.
 *
 * Every INSERT/UPDATE/DELETE is pinned to the active user's primary schema;
 * there is no cross-schema write path.
 */
export function assertPrimaryWriteSchema(requested?: string): void {
	const primary = getPrimarySchema();
	if (requested !== undefined && requested !== "" && requested !== primary) {
		throw new UnknownSchemaError(requested);
	}
}

const sql = new Proxy(rootSql, {
	apply(target, thisArg, argArray) {
		const active = requestStorage.getStore()?.tx ?? target;
		return Reflect.apply(active as unknown as (...args: unknown[]) => unknown, thisArg, argArray);
	},
	get(target, prop, receiver) {
		const tx = requestStorage.getStore()?.tx;
		if (tx) {
			if (prop === "begin") {
				return (cb: (nestedTx: postgres.TransactionSql) => unknown) => tx.savepoint(cb);
			}
			const val = Reflect.get(tx, prop, tx);
			return typeof val === "function" ? val.bind(tx) : val;
		}
		const val = Reflect.get(target, prop, target);
		return typeof val === "function" ? val.bind(target) : val;
	},
}) as postgres.Sql;

export default sql;
