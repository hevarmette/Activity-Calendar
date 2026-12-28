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

const sql = databaseUrl
	? postgres(databaseUrl, sharedOptions)
	: postgres({
			host: process.env.DB_HOST || "localhost",
			port: Number(process.env.DB_PORT) || 5432,
			database: process.env.DB_NAME || "postgres",
			username: process.env.DB_USER || "postgres",
			password: process.env.DB_PASSWORD || "",
			...sharedOptions,
		});

/** Gracefully close all Postgres pool connections during server shutdown. */
export async function closeDb(): Promise<void> {
	await sql.end({ timeout: 5 });
}

export const SCHEMA = process.env.DB_SCHEMA || "public";

/**
 * Additional schemas that read-only routes are allowed to target via the
 * optional `?schema=` query parameter (Feature #6 — cross-schema comparison).
 *
 * Parsed from the comma-separated `DB_COMPARE_SCHEMAS` env var: each entry is
 * trimmed, empty entries are dropped, and the primary {@link SCHEMA} is excluded
 * (it is always readable without opting in). The result is frozen so the
 * allowlist cannot be mutated at runtime.
 */
export const COMPARE_SCHEMAS: readonly string[] = Object.freeze(
	(process.env.DB_COMPARE_SCHEMAS || "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0 && s !== SCHEMA)
		// De-duplicate while preserving order.
		.filter((s, i, arr) => arr.indexOf(s) === i),
);

/**
 * Set of every schema name a read route may resolve to: the primary
 * {@link SCHEMA} plus each entry in {@link COMPARE_SCHEMAS}.
 */
const READ_SCHEMA_ALLOWLIST: ReadonlySet<string> = new Set([SCHEMA, ...COMPARE_SCHEMAS]);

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
	if (requested === undefined || requested === "") return SCHEMA;
	if (READ_SCHEMA_ALLOWLIST.has(requested)) return requested;
	throw new UnknownSchemaError(requested);
}

/**
 * Guard a write route against a mismatched `?schema=` query parameter.
 *
 * Every INSERT/UPDATE/DELETE is pinned to the primary {@link SCHEMA}; there is
 * no cross-schema write path. A client viewing an allowlisted comparison schema
 * (Feature #6/#7) that issues a mutation while carrying that schema's name in
 * `?schema=` would otherwise silently write to the primary schema using the
 * wrong target's ids. To make that failure explicit rather than silent, write
 * handlers call this at the top of the handler:
 *
 * - `undefined` or empty input → allowed (the default primary target).
 * - A value equal to the primary {@link SCHEMA} → allowed (harmless no-op).
 * - Anything else → throws {@link UnknownSchemaError} so the route can return a
 *   `400` instead of writing to the wrong place.
 *
 * @param requested - The raw `?schema=` query value, if any.
 * @throws {UnknownSchemaError} If `requested` is non-empty and not the primary schema.
 */
export function assertPrimaryWriteSchema(requested?: string): void {
	if (requested !== undefined && requested !== "" && requested !== SCHEMA) {
		throw new UnknownSchemaError(requested);
	}
}

export default sql;
