import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";
import { ZodError } from "zod";
import { closeDb } from "./db.js";
import { createCfAccessMiddleware } from "./middleware/cf-access.js";
import { createUserSchemaMiddleware } from "./middleware/user-schema.js";
import { activitiesRoutes } from "./routes/activities.js";
import { autoLapsRoutes } from "./routes/auto-laps.js";
import { calendarRoutes } from "./routes/calendar.js";
import { eventsRoutes } from "./routes/events.js";
import { exportRoutes } from "./routes/export.js";
import { lapsRoutes } from "./routes/laps.js";
import { lengthsRoutes } from "./routes/lengths.js";
import { recordsRoutes } from "./routes/records.js";
import { reportRoutes } from "./routes/report.js";
import { searchRoutes } from "./routes/search.js";
import { sessionsRoutes } from "./routes/sessions.js";
import { similarRoutes } from "./routes/similar.js";
import { trimRoutes } from "./routes/trim.js";
import { workoutsRoutes } from "./routes/workouts.js";

const app = new Hono();
const isProduction = process.env.NODE_ENV === "production";
const allowedOrigin = isProduction
	? process.env.CLIENT_ORIGIN?.trim() || ""
	: process.env.CLIENT_ORIGIN?.trim() || "http://localhost:5173";

app.use("*", async (c, next) => {
	await next();
	c.res.headers.set("X-Content-Type-Options", "nosniff");
	c.res.headers.set("X-Frame-Options", "DENY");
	c.res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	if (isProduction) {
		c.res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
	}
});

app.use(
	"*",
	cors({
		origin: allowedOrigin,
	}),
);

app.use("/api/*", createCfAccessMiddleware());
app.use("/api/*", createUserSchemaMiddleware());

app.onError((err, c) => {
	if (err instanceof ZodError) {
		return c.json({ error: "Invalid request body", details: err.flatten() }, 400);
	}
	if (err instanceof SyntaxError) {
		return c.json({ error: "Invalid JSON body" }, 400);
	}
	console.error("Unhandled server error:", err);
	return c.json({ error: "Internal server error" }, 500);
});

app.route("/api/calendar", calendarRoutes);
app.route("/api/activities", activitiesRoutes);
app.route("/api/laps", lapsRoutes);
app.route("/api/records", recordsRoutes);
app.route("/api/sessions", sessionsRoutes);
app.route("/api/lengths", lengthsRoutes);
app.route("/api/events", eventsRoutes);
app.route("/api/report", reportRoutes);
app.route("/api/search", searchRoutes);
app.route("/api/similar", similarRoutes);
app.route("/api/activities", autoLapsRoutes);
app.route("/api/activities", exportRoutes);
app.route("/api/activities", trimRoutes);
app.route("/api/export", exportRoutes);
app.route("/api/workouts", workoutsRoutes);

app.get("/health", (c) => c.json({ status: "ok" }));

// Serve static client build in production
if (isProduction) {
	// Absolute root: Hono's serveStatic rejects any path containing "..", which
	// broke the SPA fallback for deep links (e.g. /activity/123).
	const clientRoot = new URL("../../client/dist", import.meta.url).pathname;
	app.use("/*", serveStatic({ root: clientRoot }));
	// Don't return index.html for unknown API routes.
	app.all("/api/*", (c) => c.notFound());
	app.get("*", serveStatic({ root: clientRoot, path: "index.html" }));
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`Received ${signal}, closing database connections...`);
	try {
		await closeDb();
	} catch (err) {
		console.error("Error closing database connections:", err);
	}
	process.exit(0);
}

process.on("SIGTERM", () => {
	void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
	void shutdown("SIGINT");
});

const port = Number(process.env.PORT) || 3000;
console.log(`Server listening on port ${port}`);

export default { port, fetch: app.fetch };
