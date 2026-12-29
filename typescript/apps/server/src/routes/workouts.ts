/**
 * Workout routes — FIT file generation and CRUD for saved workouts.
 *
 * POST /api/workouts/generate
 *   Body: WorkoutDefinition JSON
 *   Response: Binary .fit file (application/octet-stream)
 *   Encodes an ad-hoc workout definition into a Garmin-compatible FIT file.
 *
 * GET /api/workouts
 *   Query: ?sport=running (optional filter), ?schema=<name> (optional read-only cross-schema override)
 *   Response: WorkoutListItem[] ordered by updated_at DESC
 *
 * POST /api/workouts
 *   Body: WorkoutDefinition JSON (with optional scheduledDate)
 *   Query: ?schema= is rejected with 400 unless it equals the primary SCHEMA (writes are primary-only)
 *   Response: { workoutId: number } with status 201
 *   Saves a new workout to the database.
 *
 * GET /api/workouts/:id
 *   Query: ?schema=<name> (optional read-only cross-schema override)
 *   Response: SavedWorkout (includes full step definition and scheduledDate)
 *   Returns 404 if not found.
 *
 * PUT /api/workouts/:id
 *   Body: WorkoutDefinition JSON (with optional scheduledDate)
 *   Query: ?schema= is rejected with 400 unless it equals the primary SCHEMA (writes are primary-only)
 *   Response: { success: true }
 *   Updates all fields + updated_at. Returns 404 if not found.
 *
 * PATCH /api/workouts/:id/schedule
 *   Body: { scheduledDate: string | null } (ISO date YYYY-MM-DD or null to unschedule)
 *   Query: ?schema= is rejected with 400 unless it equals the primary SCHEMA (writes are primary-only)
 *   Response: { success: true }
 *   Updates only the scheduled_date column. Returns 404 if not found.
 *
 * DELETE /api/workouts/:id
 *   Query: ?schema= is rejected with 400 unless it equals the primary SCHEMA (writes are primary-only)
 *   Response: { success: true }
 *
 * POST /api/workouts/:id/generate
 *   Query: ?schema=<name> (optional read-only cross-schema override — the saved
 *     workout row is read from that schema so exporting while viewing another
 *     schema encodes that schema's workout)
 *   Response: Binary .fit file (application/octet-stream)
 *   Generates a FIT file from a saved workout. Uses workout_id as serialNumber.
 *   When scheduled_date is set, filename is the date (e.g., "2026-08-18.fit").
 */

import {
	type RepeatStep,
	type WorkoutDefinition,
	type WorkoutStep,
	type WorkoutStepOrRepeat,
	isRepeatStep,
} from "@activity-calendar/shared";
import { Encoder, Profile } from "@garmin/fitsdk";
import { Hono } from "hono";
import { z } from "zod";
import sql, { assertPrimaryWriteSchema, getPrimarySchema, resolveReadSchema, UnknownSchemaError } from "../db.js";

export const workoutsRoutes = new Hono();

// --- Zod validation schema ---

const stepSchema = z.object({
	name: z.string().optional(),
	durationType: z.enum(["time", "distance", "open"]),
	durationValue: z.number().optional(),
	targetType: z.enum(["speed", "heartRate", "power", "cadence", "open"]),
	customTargetValueLow: z.number().optional(),
	customTargetValueHigh: z.number().optional(),
	intensity: z.enum(["active", "rest", "warmup", "cooldown", "recovery", "interval"]),
});

/** Maximum repeat nesting depth accepted by the API (a top-level repeat is depth 1). */
const MAX_REPEAT_DEPTH = 4;

// Repeat groups may contain other repeat groups (nested intervals), so the schema is recursive.
const repeatStepSchema: z.ZodType<RepeatStep, z.ZodTypeDef, unknown> = z.lazy(() =>
	z.object({
		steps: z.array(workoutStepOrRepeatSchema).min(1),
		repeatCount: z.number().int().min(1).max(99),
	}),
);

const workoutStepOrRepeatSchema: z.ZodType<WorkoutStepOrRepeat, z.ZodTypeDef, unknown> = z.lazy(() =>
	z.union([repeatStepSchema, stepSchema]),
);

/** Deepest repeat nesting in a step list (0 when there are no repeats). */
function repeatDepth(steps: WorkoutStepOrRepeat[]): number {
	let max = 0;
	for (const s of steps) {
		if (isRepeatStep(s)) max = Math.max(max, 1 + repeatDepth(s.steps));
	}
	return max;
}

const workoutDefinitionSchema = z.object({
	name: z.string().min(1).max(50),
	sport: z.enum(["running", "cycling", "swimming"]),
	description: z.string().optional(),
	steps: z.array(workoutStepOrRepeatSchema).min(1),
	scheduledDate: z.string().date().optional().nullable(),
});

// --- FIT encoding helpers ---

/** Map sport string to FIT sport enum value. */
const SPORT_MAP: Record<string, string> = {
	running: "running",
	cycling: "cycling",
	swimming: "swimming",
};

/** Map intensity string to FIT intensity enum value. */
const INTENSITY_MAP: Record<string, string> = {
	active: "active",
	rest: "rest",
	warmup: "warmup",
	cooldown: "cooldown",
	recovery: "recovery",
	interval: "interval",
};

/** Map duration type to FIT wktStepDuration enum value. */
const DURATION_TYPE_MAP: Record<string, string> = {
	time: "time",
	distance: "distance",
	open: "open",
};

/** Map target type to FIT wktStepTarget enum value. */
const TARGET_TYPE_MAP: Record<string, string> = {
	speed: "speed",
	heartRate: "heartRate",
	power: "power",
	cadence: "cadence",
	open: "open",
};

/**
 * Encode duration value for the FIT file.
 *
 * The SDK writes `durationValue` as a raw uint32 — it does NOT auto-apply
 * the subField scale factors. We must pre-scale ourselves:
 *   - time: seconds × 1000 → milliseconds
 *   - distance: meters × 100 → centimeters
 *   - open: 0
 */
function encodeDurationValue(durationType: string, value?: number): number {
	if (durationType === "open" || value === undefined) return 0;
	if (durationType === "time") return Math.round(value * 1000); // seconds → ms
	if (durationType === "distance") return Math.round(value * 100); // meters → cm
	return Math.round(value);
}

/**
 * Encode custom target low/high values for the FIT file.
 *
 * The SDK writes `customTargetValueLow/High` as raw uint32 without applying
 * subField scales. We must pre-scale:
 *   - speed: m/s × 1000 → mm/s
 *   - heartRate: 100 + bpm (FIT convention for custom absolute HR)
 *   - power: 1000 + watts (FIT convention for custom absolute power)
 *   - cadence: rpm/spm as-is
 *   - open: 0
 */
function encodeCustomTargetLow(targetType: string, value?: number): number {
	if (value === undefined) return 0;
	switch (targetType) {
		case "speed":
			return Math.round(value * 1000); // m/s → mm/s
		case "heartRate":
			return 100 + Math.round(value); // FIT convention: 100 + bpm for absolute
		case "power":
			return 1000 + Math.round(value); // FIT convention: 1000 + watts for absolute
		case "cadence":
			return Math.round(value);
		default:
			return 0;
	}
}

function encodeCustomTargetHigh(targetType: string, value?: number): number {
	if (value === undefined) return 0;
	switch (targetType) {
		case "speed":
			return Math.round(value * 1000); // m/s → mm/s
		case "heartRate":
			return 100 + Math.round(value); // FIT convention: 100 + bpm for absolute
		case "power":
			return 1000 + Math.round(value); // FIT convention: 1000 + watts for absolute
		case "cadence":
			return Math.round(value);
		default:
			return 0;
	}
}

/**
 * Flatten WorkoutStepOrRepeat[] into indexed FIT workout step messages.
 *
 * Single steps become one WORKOUT_STEP message each.
 * RepeatStep groups expand to: [inner steps...] + [repeat step]; nested groups expand recursively.
 * The repeat step uses durationType="repeatUntilStepsCmplt",
 * durationValue=index of first step in the group, and
 * targetValue=repeatCount.
 *
 * Returns an array of FIT-ready step objects with messageIndex assigned.
 */
interface FlatStep {
	messageIndex: number;
	wktStepName?: string;
	durationType: string;
	durationValue: number;
	targetType: string;
	targetValue: number;
	customTargetValueLow: number;
	customTargetValueHigh: number;
	intensity: string;
}

function toFlatStep(step: WorkoutStep, messageIndex: number): FlatStep {
	return {
		messageIndex,
		wktStepName: step.name,
		durationType: DURATION_TYPE_MAP[step.durationType],
		durationValue: encodeDurationValue(step.durationType, step.durationValue),
		targetType: TARGET_TYPE_MAP[step.targetType],
		targetValue: 0, // 0 = custom target range
		customTargetValueLow: encodeCustomTargetLow(step.targetType, step.customTargetValueLow),
		customTargetValueHigh: encodeCustomTargetHigh(step.targetType, step.customTargetValueHigh),
		intensity: INTENSITY_MAP[step.intensity],
	};
}

/** Recursively append steps to `flat`; nested repeats are emitted before their parent's repeat step. */
function flattenInto(steps: WorkoutStepOrRepeat[], flat: FlatStep[]): void {
	for (const step of steps) {
		if (isRepeatStep(step)) {
			const groupStartIdx = flat.length;
			flattenInto(step.steps, flat);
			flat.push({
				messageIndex: flat.length,
				durationType: "repeatUntilStepsCmplt",
				durationValue: groupStartIdx, // index of first step to loop back to
				targetType: "open",
				targetValue: step.repeatCount, // number of repetitions
				customTargetValueLow: 0,
				customTargetValueHigh: 0,
				intensity: "active",
			});
		} else {
			flat.push(toFlatStep(step, flat.length));
		}
	}
}

function flattenSteps(steps: WorkoutStepOrRepeat[]): FlatStep[] {
	const flat: FlatStep[] = [];
	flattenInto(steps, flat);
	return flat;
}

/**
 * Encode a WorkoutDefinition into a binary FIT Uint8Array.
 *
 * Shared by both ad-hoc POST /generate and POST /:id/generate routes.
 */
function encodeFitWorkout(workout: WorkoutDefinition, serialNumber: number): Uint8Array {
	const flatSteps = flattenSteps(workout.steps);
	const encoder = new Encoder();

	// 1. File ID message (required first)
	encoder.onMesg(Profile.MesgNum.FILE_ID, {
		type: "workout",
		manufacturer: "development",
		product: 0,
		timeCreated: new Date(),
		serialNumber,
	});

	// 2. Workout message
	encoder.onMesg(Profile.MesgNum.WORKOUT, {
		wktName: workout.name,
		sport: SPORT_MAP[workout.sport],
		subSport: "generic",
		numValidSteps: flatSteps.length,
	});

	// 3. Workout step messages
	for (const step of flatSteps) {
		const mesg: Record<string, unknown> = {
			messageIndex: step.messageIndex,
			durationType: step.durationType,
			durationValue: step.durationValue,
			targetType: step.targetType,
			targetValue: step.targetValue,
			customTargetValueLow: step.customTargetValueLow,
			customTargetValueHigh: step.customTargetValueHigh,
			intensity: step.intensity,
		};
		if (step.wktStepName) {
			mesg.wktStepName = step.wktStepName;
		}
		encoder.onMesg(Profile.MesgNum.WORKOUT_STEP, mesg);
	}

	// Finalize encoding
	return encoder.close();
}

// --- Route handlers ---

// 1. POST /generate — Ad-hoc FIT generation from JSON body
workoutsRoutes.post("/generate", async (c) => {
	const body = await c.req.json();

	// Validate input
	const result = workoutDefinitionSchema.safeParse(body);
	if (!result.success) {
		return c.json({ error: "Invalid workout definition", details: result.error.flatten() }, 400);
	}

	const workout = result.data as WorkoutDefinition;
	if (repeatDepth(workout.steps) > MAX_REPEAT_DEPTH) {
		return c.json({ error: `Repeat groups may be nested at most ${MAX_REPEAT_DEPTH} levels deep` }, 400);
	}

	try {
		const uint8Array = encodeFitWorkout(workout, Date.now() % 2147483647);

		// Sanitize filename
		const filename = `${workout.name.replace(/[^a-zA-Z0-9_-]/g, "_")}_workout.fit`;

		return new Response(uint8Array, {
			headers: {
				"Content-Type": "application/octet-stream",
				"Content-Disposition": `attachment; filename="${filename}"`,
				"Content-Length": String(uint8Array.byteLength),
			},
		});
	} catch (err) {
		console.error("Ad-hoc workout FIT encoding failed:", err);
		if (process.env.NODE_ENV === "production") {
			return c.json({ error: "FIT encoding failed" }, 500);
		}
		const message = err instanceof Error ? err.message : "Unknown encoding error";
		return c.json({ error: "FIT encoding failed", details: message }, 500);
	}
});

// 2. GET / — List saved workouts
workoutsRoutes.get("/", async (c) => {
	let schema: string;
	try {
		schema = resolveReadSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError) return c.json({ error: err.message }, 400);
		throw err;
	}
	const sport = c.req.query("sport");

	const rows = sport
		? await sql`
			SELECT workout_id, name, sport, description, TO_CHAR(scheduled_date, 'YYYY-MM-DD') AS scheduled_date, created_at, updated_at
			FROM ${sql(schema)}.workout
			WHERE sport = ${sport}
			ORDER BY updated_at DESC
		`
		: await sql`
			SELECT workout_id, name, sport, description, TO_CHAR(scheduled_date, 'YYYY-MM-DD') AS scheduled_date, created_at, updated_at
			FROM ${sql(schema)}.workout
			ORDER BY updated_at DESC
		`;

	return c.json(rows);
});

// 3. POST / — Save a new workout
workoutsRoutes.post("/", async (c) => {
	try {
		assertPrimaryWriteSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError)
			return c.json({ error: `Writes are only allowed on the primary schema (got '${err.schemaName}')` }, 400);
		throw err;
	}
	const schema = getPrimarySchema();
	const body = await c.req.json();

	const result = workoutDefinitionSchema.safeParse(body);
	if (!result.success) {
		return c.json({ error: "Invalid workout definition", details: result.error.flatten() }, 400);
	}

	const workout = result.data;
	if (repeatDepth(workout.steps) > MAX_REPEAT_DEPTH) {
		return c.json({ error: `Repeat groups may be nested at most ${MAX_REPEAT_DEPTH} levels deep` }, 400);
	}

	const rows = await sql`
		INSERT INTO ${sql(schema)}.workout (name, sport, description, definition, scheduled_date)
		VALUES (${workout.name}, ${workout.sport}, ${workout.description ?? null}, ${JSON.stringify(workout.steps)}, ${workout.scheduledDate ?? null})
		RETURNING workout_id
	`;

	return c.json({ workoutId: rows[0].workoutId }, 201);
});

// 4. GET /:id — Get a single workout with full definition
workoutsRoutes.get("/:id", async (c) => {
	let schema: string;
	try {
		schema = resolveReadSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError) return c.json({ error: err.message }, 400);
		throw err;
	}
	const id = Number(c.req.param("id"));

	const rows = await sql`
		SELECT workout_id, name, sport, description, definition, TO_CHAR(scheduled_date, 'YYYY-MM-DD') AS scheduled_date, created_at, updated_at
		FROM ${sql(schema)}.workout
		WHERE workout_id = ${id}
		LIMIT 1
	`;

	if (rows.length === 0) {
		return c.json({ error: "Not found" }, 404);
	}

	const [row] = rows;
	if (!row) return c.json({ error: "Not found" }, 404);
	return c.json({
		workoutId: row.workoutId,
		name: row.name,
		sport: row.sport,
		description: row.description,
		scheduledDate: row.scheduledDate,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		definition: typeof row.definition === "string" ? JSON.parse(row.definition) : row.definition,
	});
});

// 5. PUT /:id — Update a workout
workoutsRoutes.put("/:id", async (c) => {
	try {
		assertPrimaryWriteSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError)
			return c.json({ error: `Writes are only allowed on the primary schema (got '${err.schemaName}')` }, 400);
		throw err;
	}
	const schema = getPrimarySchema();
	const id = Number(c.req.param("id"));
	const body = await c.req.json();

	const result = workoutDefinitionSchema.safeParse(body);
	if (!result.success) {
		return c.json({ error: "Invalid workout definition", details: result.error.flatten() }, 400);
	}

	const workout = result.data;
	if (repeatDepth(workout.steps) > MAX_REPEAT_DEPTH) {
		return c.json({ error: `Repeat groups may be nested at most ${MAX_REPEAT_DEPTH} levels deep` }, 400);
	}

	const rows = await sql`
		UPDATE ${sql(schema)}.workout
		SET name = ${workout.name},
			sport = ${workout.sport},
			description = ${workout.description ?? null},
			definition = ${JSON.stringify(workout.steps)},
			scheduled_date = ${workout.scheduledDate ?? null},
			updated_at = NOW()
		WHERE workout_id = ${id}
		RETURNING workout_id
	`;

	if (rows.length === 0) {
		return c.json({ error: "Not found" }, 404);
	}

	return c.json({ success: true });
});

// 6. PATCH /:id/schedule — Update only the scheduled_date for a workout
const scheduleSchema = z.object({
	scheduledDate: z.string().date().nullable(),
});

workoutsRoutes.patch("/:id/schedule", async (c) => {
	try {
		assertPrimaryWriteSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError)
			return c.json({ error: `Writes are only allowed on the primary schema (got '${err.schemaName}')` }, 400);
		throw err;
	}
	const schema = getPrimarySchema();
	const id = Number(c.req.param("id"));
	const body = await c.req.json();

	const result = scheduleSchema.safeParse(body);
	if (!result.success) {
		return c.json({ error: "Invalid schedule payload", details: result.error.flatten() }, 400);
	}

	const { scheduledDate } = result.data;

	const rows = await sql`
		UPDATE ${sql(schema)}.workout
		SET scheduled_date = ${scheduledDate},
			updated_at = NOW()
		WHERE workout_id = ${id}
		RETURNING workout_id
	`;

	if (rows.length === 0) {
		return c.json({ error: "Not found" }, 404);
	}

	return c.json({ success: true });
});

// 7. DELETE /:id — Delete a workout
workoutsRoutes.delete("/:id", async (c) => {
	try {
		assertPrimaryWriteSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError)
			return c.json({ error: `Writes are only allowed on the primary schema (got '${err.schemaName}')` }, 400);
		throw err;
	}
	const schema = getPrimarySchema();
	const id = Number(c.req.param("id"));

	await sql`
		DELETE FROM ${sql(schema)}.workout
		WHERE workout_id = ${id}
	`;

	return c.json({ success: true });
});

// 8. POST /:id/generate — Generate FIT from a saved workout
workoutsRoutes.post("/:id/generate", async (c) => {
	let schema: string;
	try {
		schema = resolveReadSchema(c.req.query("schema"));
	} catch (err) {
		if (err instanceof UnknownSchemaError) return c.json({ error: err.message }, 400);
		throw err;
	}
	const id = Number(c.req.param("id"));

	const rows = await sql`
		SELECT workout_id, name, sport, description, definition, scheduled_date
		FROM ${sql(schema)}.workout
		WHERE workout_id = ${id}
		LIMIT 1
	`;

	if (rows.length === 0) {
		return c.json({ error: "Not found" }, 404);
	}

	const [row] = rows;
	if (!row) return c.json({ error: "Not found" }, 404);
	const steps: WorkoutStepOrRepeat[] = typeof row.definition === "string" ? JSON.parse(row.definition) : row.definition;

	const workout: WorkoutDefinition = {
		name: row.name,
		sport: row.sport,
		description: row.description,
		steps,
	};

	try {
		const uint8Array = encodeFitWorkout(workout, row.workoutId);

		// Use scheduled_date as filename when available, otherwise fall back to workout name
		const filename = row.scheduledDate
			? `${row.scheduledDate}.fit`
			: `${workout.name.replace(/[^a-zA-Z0-9_-]/g, "_")}_workout.fit`;

		return new Response(uint8Array, {
			headers: {
				"Content-Type": "application/octet-stream",
				"Content-Disposition": `attachment; filename="${filename}"`,
				"Content-Length": String(uint8Array.byteLength),
			},
		});
	} catch (err) {
		console.error("Saved workout FIT encoding failed:", err);
		if (process.env.NODE_ENV === "production") {
			return c.json({ error: "FIT encoding failed" }, 500);
		}
		const message = err instanceof Error ? err.message : "Unknown encoding error";
		return c.json({ error: "FIT encoding failed", details: message }, 500);
	}
});
