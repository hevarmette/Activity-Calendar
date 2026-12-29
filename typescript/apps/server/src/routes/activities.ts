/**
 * Activity routes — CRUD for activities.
 *
 * GET /api/activities/:id
 *   Response: ActivityDetails (single activity with distance, duration, description, etc.)
 *
 * PATCH /api/activities/:id
 *   Body: ActivityUpdatePayload (partial fields to update)
 *   Response: { success: true, sql: string | null }
 *   Distance/duration source-of-truth depends on session count:
 *     - Single-session (<= 1 session): the activity is authoritative. Editing
 *       adjustedDistance/adjustedDuration also syncs the lone session's
 *       total_distance/total_timer_time (in one transaction).
 *     - Multisport (> 1 session): totals are derived from the sessions, so
 *       adjustedDistance/adjustedDuration are ignored. A totals-only edit
 *       returns 409; other field edits (description, category, etc.) still apply.
 *
 * POST /api/activities
 *   Body: CreateActivityPayload
 *   Response: CreateActivityResponse ({ activityId: number }) with status 201
 *   Creates a manual activity with session and lap rows in a single transaction.
 *   No GPS record data is generated for manual activities.
 *
 * Write handlers (PATCH /:id, POST /) are pinned to the primary schema. A
 * request carrying a `?schema=` that is neither empty nor the primary schema is
 * rejected with a 400 rather than silently writing to the primary target.
 */
import { SUB_SPORT_OPTIONS } from "@activity-calendar/shared";
import { Hono } from "hono";
import { z } from "zod";
import sql, { assertPrimaryWriteSchema, getPrimarySchema, resolveReadSchema, UnknownSchemaError } from "../db.js";

export const activitiesRoutes = new Hono();

activitiesRoutes.get("/:id", async (c) => {
	const id = Number(c.req.param("id"));
	let schema: string;
	try {
		schema = resolveReadSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError) return c.json({ error: err.message }, 400);
		throw err;
	}
	const rows = await sql`
		SELECT
			a.activity_id,
			a.adjusted_distance AS distance,
			a.adjusted_duration AS duration,
			CAST(s.avg_power AS INTEGER) AS avg_power,
			a.description,
			a.workout_feel AS feel,
			a.effort,
			COALESCE(a.local_timestamp, a.timestamp::timestamp) AS local_timestamp,
			a.activity_name AS name,
			a.category
		FROM ${sql(schema)}.activity a
		JOIN ${sql(schema)}.session s ON a.activity_id = s.activity_id
		WHERE a.activity_id = ${id}
		LIMIT 1
	`;
	if (rows.length === 0) return c.json({ error: "Not found" }, 404);
	return c.json(rows[0]);
});

const activityUpdateSchema = z.object({
	adjustedDistance: z.number().optional(),
	adjustedDuration: z.number().optional(),
	description: z.string().nullable().optional(),
	workoutFeel: z.number().nullable().optional(),
	effort: z.number().nullable().optional(),
	activityName: z.string().nullable().optional(),
	category: z.string().nullable().optional(),
});

activitiesRoutes.patch("/:id", async (c) => {
	try {
		assertPrimaryWriteSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError)
			return c.json({ error: `Writes are only allowed on the primary schema (got '${err.schemaName}')` }, 400);
		throw err;
	}
	const schema = getPrimarySchema();
	const id = Number(c.req.param("id"));
	const body = activityUpdateSchema.parse(await c.req.json());

	// Determine whether this activity is single-session or multisport. The count
	// decides the source of truth for distance/duration (see route doc block).
	const countRows = await sql<{ n: number }[]>`
		SELECT COUNT(*)::int AS n
		FROM ${sql(schema)}.session
		WHERE activity_id = ${id}
	`;
	const isMultisport = (countRows[0]?.n ?? 0) > 1;

	// Track whether the caller attempted to edit the whole-activity totals so we
	// can reject a totals-only edit on a multisport activity.
	const wantsDistance = body.adjustedDistance !== undefined;
	const wantsDuration = body.adjustedDuration !== undefined;

	const updates: string[] = [];
	const values: unknown[] = [];

	// For a multisport activity the totals are derived from its sessions and must
	// not be written directly — silently ignore them here.
	if (!isMultisport) {
		if (wantsDistance) {
			updates.push("adjusted_distance");
			values.push(body.adjustedDistance);
		}
		if (wantsDuration) {
			updates.push("adjusted_duration");
			values.push(body.adjustedDuration);
		}
	}
	if (body.description !== undefined) {
		updates.push("description");
		values.push(body.description);
	}
	if (body.workoutFeel !== undefined) {
		updates.push("workout_feel");
		values.push(body.workoutFeel);
	}
	if (body.effort !== undefined) {
		updates.push("effort");
		values.push(body.effort);
	}
	if (body.activityName !== undefined) {
		updates.push("activity_name");
		values.push(body.activityName);
	}
	if (body.category !== undefined) {
		updates.push("category");
		values.push(body.category);
	}

	// Multisport totals-only edit: nothing left to apply after stripping the
	// derived totals — reject so the client edits each leg instead.
	if (isMultisport && updates.length === 0 && (wantsDistance || wantsDuration)) {
		return c.json(
			{
				error: "Distance and duration for a multisport activity are derived from its sessions; edit each leg instead.",
			},
			409,
		);
	}

	if (updates.length === 0) return c.json({ success: true, sql: null });

	const setClause = Object.fromEntries(updates.map((col, i) => [col, values[i]]));

	// On a single-session activity the activity is the source of truth, so keep
	// the lone session's totals in sync when distance/duration change. Both the
	// activity and session writes must happen in one transaction.
	const syncSession = !isMultisport && (wantsDistance || wantsDuration);

	let sqlString: string;

	if (syncSession) {
		const sessionCols: Record<string, unknown> = {};
		if (wantsDistance) sessionCols.total_distance = body.adjustedDistance;
		if (wantsDuration) sessionCols.total_timer_time = body.adjustedDuration;

		await sql.begin(async (tx) => {
			await tx`
				UPDATE ${sql(schema)}.activity
				SET ${tx(setClause)}
				WHERE activity_id = ${id}
			`;
			await tx`
				UPDATE ${sql(schema)}.session
				SET ${tx(sessionCols)}
				WHERE activity_id = ${id}
			`;
		});

		const sessionSet = Object.entries(sessionCols)
			.map(([col, val]) => `${col} = ${JSON.stringify(val)}`)
			.join(", ");
		sqlString =
			`UPDATE ${schema}.activity SET ${updates.map((col, i) => `${col} = ${JSON.stringify(values[i])}`).join(", ")} WHERE activity_id = ${id}; ` +
			`UPDATE ${schema}.session SET ${sessionSet} WHERE activity_id = ${id};`;
	} else {
		await sql`
			UPDATE ${sql(schema)}.activity
			SET ${sql(setClause)}
			WHERE activity_id = ${id}
		`;
		sqlString = `UPDATE ${schema}.activity SET ${updates.map((col, i) => `${col} = ${JSON.stringify(values[i])}`).join(", ")} WHERE activity_id = ${id};`;
	}

	return c.json({ success: true, sql: process.env.NODE_ENV === "production" ? null : sqlString });
});

// --- Manual activity creation ---

const createLapSchema = z.object({
	distance: z.number().min(0),
	time: z.number().min(0),
	intensity: z.string().optional(),
});

const createActivitySchema = z.object({
	title: z.string().min(1).max(200),
	description: z.string().optional(),
	sport: z.enum(["running", "cycling", "swimming"]),
	subSport: z.string().optional(),
	category: z.string().max(15).optional(),
	localTimestamp: z.string().min(1),
	/**
	 * Start instant as a UTC ISO string (e.g. `new Date(localTime).toISOString()` from the
	 * browser). Lets the server store the correct absolute time without knowing any timezone.
	 */
	startTimestamp: z.string().datetime().optional(),
	duration: z.number().positive(),
	distance: z.number().min(0).optional(),
	workoutFeel: z.number().nullable().optional(),
	// Effort is stored on a 1–100 scale (the UI's 1–10 slider is multiplied by 10
	// before submission, matching the details-page editor and PATCH schema).
	effort: z.number().min(1).max(100).nullable().optional(),
	laps: z.array(createLapSchema),
	debugSql: z.boolean().optional(),
});

/**
 * POST /api/activities — Create a manual activity.
 *
 * Inserts an activity, session, and lap rows in a single transaction.
 * No GPS record data is generated for manual activities.
 *
 * Body: CreateActivityPayload (validated via Zod)
 * Response: { activityId: number } with status 201
 */
activitiesRoutes.post("/", async (c) => {
	try {
		assertPrimaryWriteSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError)
			return c.json({ error: `Writes are only allowed on the primary schema (got '${err.schemaName}')` }, 400);
		throw err;
	}
	const body = await c.req.json();

	const result = createActivitySchema.safeParse(body);
	if (!result.success) {
		return c.json({ error: "Invalid request body", details: result.error.flatten() }, 400);
	}

	const data = result.data;

	// Validate sub_sport against allowed values for the sport
	if (data.subSport) {
		const allowed = SUB_SPORT_OPTIONS[data.sport];
		if (!allowed || !allowed.includes(data.subSport)) {
			return c.json(
				{
					error: `Invalid subSport "${data.subSport}" for sport "${data.sport}"`,
				},
				400,
			);
		}
	}

	// Compute derived values
	const laps =
		data.laps.length > 0
			? data.laps
			: [
					{
						distance: data.distance ?? 0,
						time: data.duration,
						intensity: undefined,
					},
				];
	const lapDistance = laps.reduce((sum, lap) => sum + lap.distance, 0);
	const totalDistance = data.distance ?? lapDistance;
	const totalDuration = data.duration;
	const numLaps = laps.length;
	const subSport = data.subSport || "generic";

	// `localTimestamp` is the wall-clock start time the user entered and is stored as-is in
	// the naive local_timestamp column. The absolute instant for the timestamptz columns comes
	// from the browser (`startTimestamp`, which knows the user's real UTC offset). If a client
	// omits it we fall back to the database session's TimeZone. No timezone is configured here.
	const localTs = data.localTimestamp;
	const startTz = data.startTimestamp
		? sql`${data.startTimestamp}::timestamptz`
		: sql`${localTs}::timestamp::timestamptz`;
	const startTzDebug = data.startTimestamp
		? `'${data.startTimestamp}'::timestamptz`
		: `'${localTs}'::timestamp::timestamptz`;

	// Build SQL debug strings if requested
	const schema = getPrimarySchema();
	const sqlStatements: string[] = [];
	const wantDebug = data.debugSql === true && process.env.NODE_ENV !== "production";

	const activityId = await sql.begin(async (tx) => {
		// 1. Insert activity row
		if (wantDebug) {
			sqlStatements.push(
				`INSERT INTO ${schema}.activity ("timestamp", local_timestamp, activity_name, description, category, workout_feel, effort, total_timer_time, adjusted_distance, adjusted_duration, num_sessions, type, event, event_type) VALUES ((${startTzDebug}), '${localTs}'::timestamp, '${data.title}', ${data.description ? `'${data.description}'` : "NULL"}, ${data.category ? `'${data.category}'` : "NULL"}, ${data.workoutFeel ?? "NULL"}, ${data.effort ?? "NULL"}, ${totalDuration}, ${totalDistance}, ${totalDuration}, 1, 'activity', 'activity', 'stop') RETURNING activity_id;`,
			);
		}
		const activityRows = await tx`
			INSERT INTO ${sql(schema)}.activity (
				"timestamp",
				local_timestamp,
				activity_name,
				description,
				category,
				workout_feel,
				effort,
				total_timer_time,
				adjusted_distance,
				adjusted_duration,
				num_sessions,
				type,
				event,
				event_type
			) VALUES (
				(${startTz}),
				${localTs}::timestamp,
				${data.title},
				${data.description ?? null},
				${data.category ?? null},
				${data.workoutFeel ?? null},
				${data.effort ?? null},
				${totalDuration},
				${totalDistance},
				${totalDuration},
				${1},
				${"activity"},
				${"activity"},
				${"stop"}
			)
			RETURNING activity_id
		`;
		const id = activityRows[0].activityId as number;

		// 2. Insert session row
		if (wantDebug) {
			sqlStatements.push(
				`INSERT INTO ${schema}.session (activity_id, "timestamp", start_time, total_elapsed_time, total_timer_time, total_distance, sport, sub_sport, num_laps, first_lap_index, event, event_type, trigger, message_index) VALUES (${id}, (${startTzDebug}), (${startTzDebug}), ${totalDuration}, ${totalDuration}, ${totalDistance}, '${data.sport}', '${subSport}', ${numLaps}, 0, 'lap', 'stop', 'activity_end', 0);`,
			);
		}
		await tx`
			INSERT INTO ${sql(schema)}.session (
				activity_id,
				"timestamp",
				start_time,
				total_elapsed_time,
				total_timer_time,
				total_distance,
				sport,
				sub_sport,
				num_laps,
				first_lap_index,
				event,
				event_type,
				trigger,
				message_index
			) VALUES (
				${id},
				(${startTz}),
				(${startTz}),
				${totalDuration},
				${totalDuration},
				${totalDistance},
				${data.sport},
				${subSport},
				${numLaps},
				${0},
				${"lap"},
				${"stop"},
				${"activity_end"},
				${0}
			)
		`;

		// 3. Insert lap rows with sequential start times
		let lapStartOffset = 0;
		for (let i = 0; i < laps.length; i++) {
			const lap = laps[i];
			const intensity = lap.intensity || null;

			if (wantDebug) {
				sqlStatements.push(
					`INSERT INTO ${schema}.lap (activity_id, start_time, number, total_distance, total_timer_time, intensity) VALUES (${id}, ((${startTzDebug}) + INTERVAL '1 second' * ${lapStartOffset}), ${i}, ${lap.distance}, ${lap.time}, ${intensity ? `'${intensity}'` : "NULL"});`,
				);
			}
			await tx`
				INSERT INTO ${sql(schema)}.lap (
					activity_id,
					start_time,
					number,
					total_distance,
					total_timer_time,
					intensity
				) VALUES (
					${id},
					((${startTz}) + INTERVAL '1 second' * ${lapStartOffset}),
					${i},
					${lap.distance},
					${lap.time},
					${intensity}
				)
			`;
			lapStartOffset += lap.time;
		}

		return id;
	});

	const response: { activityId: number; sql?: string[] } = { activityId };
	if (wantDebug) response.sql = sqlStatements;

	return c.json(response, 201);
});
