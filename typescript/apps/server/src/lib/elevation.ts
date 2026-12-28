/**
 * SRTM3 elevation helper and activity elevation cache for the Activity Calendar server.
 *
 * Ports the former Python `elevation_helper.py` into async TypeScript so the
 * server runs without Python/numpy dependencies in slim Bun containers.
 * Downloads `.hgt.zip` tiles from `terrain.ardupilot.org/SRTM3`, decompresses
 * them in-process via `fflate`, samples big-endian 16-bit signed integers over
 * the 1201×1201 SRTM3 grid, and applies a 5-point edge-padded moving average.
 */
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { unzipSync } from "fflate";

const BASE_URL = "https://terrain.ardupilot.org/SRTM3";
const SAMPLES = 1201;
const MIN_HGT_BYTES = SAMPLES * SAMPLES * 2;

const REGIONS: readonly [name: string, latMin: number, latMax: number, lonMin: number, lonMax: number][] = [
	["North_America", 15, 85, -180, -10],
	["South_America", -60, 15, -93, -30],
	["Africa", -40, 40, -20, 55],
	["Eurasia", 0, 85, -15, 180],
	["Australia", -50, 0, 100, 180],
	["Islands", -90, 90, -180, 180],
];

const inFlightTileDownloads = new Map<string, Promise<Uint8Array>>();

/** Directory used to cache per-activity corrected elevation JSON arrays. */
export function getElevationCacheDir(): string {
	const configured = process.env.ELEVATION_CACHE_DIR?.trim();
	if (configured) return configured;
	if (process.env.NODE_ENV === "production") return "/tmp/elevation-cache";
	return join(import.meta.dirname ?? ".", "..", "routes", ".elevation-cache");
}

/** Directory used to cache extracted SRTM3 `.hgt` tiles. */
export function getSrtmTileDir(): string {
	const configured = process.env.ELEVATION_CACHE_DIR?.trim();
	if (configured || process.env.NODE_ENV === "production") {
		return join(getElevationCacheDir(), "srtm");
	}
	return join(import.meta.dirname ?? ".", "..", "..", ".elevation-cache-srtm");
}

/**
 * On-disk cache path for an activity's corrected elevations.
 *
 * Namespaced by schema so activity ids that collide across schemas get
 * independent cache entries.
 */
export function getActivityElevationCachePath(schema: string, activityId: number): string {
	return join(getElevationCacheDir(), `${schema}__${activityId}.json`);
}

/** Read a cached elevation array for `(schema, activityId)`, or `null` on miss/error. */
export async function readActivityElevationCache(
	schema: string,
	activityId: number,
): Promise<(number | null)[] | null> {
	try {
		const raw = await readFile(getActivityElevationCachePath(schema, activityId), "utf-8");
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as (number | null)[]) : null;
	} catch {
		return null;
	}
}

/** Best-effort write of corrected elevations to the on-disk cache. */
export async function writeActivityElevationCache(
	schema: string,
	activityId: number,
	elevations: (number | null)[],
): Promise<void> {
	try {
		const cacheDir = getElevationCacheDir();
		await mkdir(cacheDir, { recursive: true });
		await writeFile(getActivityElevationCachePath(schema, activityId), JSON.stringify(elevations));
	} catch (err) {
		console.warn(`Failed to write elevation cache for ${schema}__${activityId}: ${String(err)}`);
	}
}

/** Best-effort invalidation of an activity's cached elevations (e.g. after trimming). */
export async function invalidateActivityElevationCache(schema: string, activityId: number): Promise<void> {
	try {
		await unlink(getActivityElevationCachePath(schema, activityId));
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== "ENOENT") {
			console.warn(`Failed to invalidate elevation cache for ${schema}__${activityId}: ${String(err)}`);
		}
	}
}

/** Build the SRTM3 `.hgt` filename from integer floor lat/lon. */
export function getHgtName(latInt: number, lonInt: number): string {
	const latPrefix = latInt >= 0 ? "N" : "S";
	const lonPrefix = lonInt >= 0 ? "E" : "W";
	return `${latPrefix}${String(Math.abs(latInt)).padStart(2, "0")}${lonPrefix}${String(Math.abs(lonInt)).padStart(3, "0")}.hgt`;
}

function getRegion(latInt: number, lonInt: number): string {
	for (const [region, latMin, latMax, lonMin, lonMax] of REGIONS) {
		if (latInt >= latMin && latInt <= latMax && lonInt >= lonMin && lonInt <= lonMax) {
			return region;
		}
	}
	return "North_America";
}

async function fetchAndExtractHgtTile(latInt: number, lonInt: number): Promise<Uint8Array> {
	const hgtName = getHgtName(latInt, lonInt);
	const srtmDir = getSrtmTileDir();
	const hgtPath = join(srtmDir, hgtName);

	try {
		const existing = await readFile(hgtPath);
		if (existing.byteLength >= MIN_HGT_BYTES) {
			return new Uint8Array(existing.buffer, existing.byteOffset, existing.byteLength);
		}
	} catch {
		// Cache miss — fall through to download
	}

	const zipName = `${hgtName}.zip`;
	const primaryRegion = getRegion(latInt, lonInt);
	const regionsToTry = [primaryRegion, ...REGIONS.map(([r]) => r).filter((r) => r !== primaryRegion)];
	const targetLower = hgtName.toLowerCase();

	for (const tryRegion of regionsToTry) {
		const url = `${BASE_URL}/${tryRegion}/${zipName}`;
		try {
			const resp = await fetch(url, {
				signal: AbortSignal.timeout(30_000),
				headers: { "User-Agent": "ActivityCalendar/2.0 elevation-helper" },
			});
			if (!resp.ok) continue;

			const zipBytes = new Uint8Array(await resp.arrayBuffer());
			// Validate ZIP magic bytes ("PK")
			if (zipBytes.byteLength < 4 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) continue;

			let entries: Record<string, Uint8Array>;
			try {
				entries = unzipSync(zipBytes);
			} catch {
				continue;
			}

			let matched: Uint8Array | undefined;
			for (const [entryName, entryBytes] of Object.entries(entries)) {
				if (basename(entryName).toLowerCase() === targetLower && entryBytes.byteLength >= MIN_HGT_BYTES) {
					matched = entryBytes;
					break;
				}
			}
			if (!matched) continue;

			try {
				await mkdir(srtmDir, { recursive: true });
				await writeFile(hgtPath, matched);
			} catch (err) {
				console.warn(`Failed to cache SRTM tile ${hgtName}: ${String(err)}`);
			}

			return matched;
		} catch {
			// Try next region
		}
	}

	throw new Error(`Could not download SRTM tile ${hgtName} from any region`);
}

async function downloadHgt(latInt: number, lonInt: number): Promise<Uint8Array> {
	const hgtName = getHgtName(latInt, lonInt);
	const existingPromise = inFlightTileDownloads.get(hgtName);
	if (existingPromise) return existingPromise;

	const downloadPromise = fetchAndExtractHgtTile(latInt, lonInt).finally(() => {
		inFlightTileDownloads.delete(hgtName);
	});
	inFlightTileDownloads.set(hgtName, downloadPromise);
	return downloadPromise;
}

/** Read elevation values (meters) from an SRTM3 `.hgt` byte buffer at given coordinates. */
export function readElevationFromHgt(hgtBytes: Uint8Array, lats: readonly number[], lons: readonly number[]): number[] {
	if (hgtBytes.byteLength < MIN_HGT_BYTES) {
		throw new Error(`SRTM tile too small: ${hgtBytes.byteLength} bytes`);
	}
	const view = new DataView(hgtBytes.buffer, hgtBytes.byteOffset, hgtBytes.byteLength);
	const out: number[] = new Array(lats.length);

	for (let i = 0; i < lats.length; i++) {
		const lat = lats[i] ?? 0;
		const lon = lons[i] ?? 0;
		const latRow = Math.min(SAMPLES - 1, Math.max(0, Math.round((lat - Math.floor(lat)) * (SAMPLES - 1))));
		const lonCol = Math.min(SAMPLES - 1, Math.max(0, Math.round((lon - Math.floor(lon)) * (SAMPLES - 1))));
		const offset = ((SAMPLES - 1 - latRow) * SAMPLES + lonCol) * 2;
		out[i] = view.getInt16(offset, false);
	}

	return out;
}

/**
 * Apply an edge-padded moving average to smooth SRTM elevation noise.
 * Matches Python `np.pad(elevations, window // 2, mode="edge")` + `np.convolve(..., mode="valid")`.
 */
export function smoothElevations(elevations: readonly number[], window = 5): number[] {
	const len = elevations.length;
	if (len < window || window <= 1) return [...elevations];

	const pad = Math.floor(window / 2);
	const smoothed = new Array<number>(len);

	for (let i = 0; i < len; i++) {
		let sum = 0;
		for (let offset = -pad; offset <= pad; offset++) {
			const idx = Math.min(len - 1, Math.max(0, i + offset));
			sum += elevations[idx] ?? 0;
		}
		smoothed[i] = sum / window;
	}

	return smoothed;
}

/** Get smoothed SRTM elevations (meters) for a list of `[lat, lon]` coordinates. */
export async function getElevationBatch(coords: readonly (readonly [number, number])[]): Promise<number[]> {
	if (coords.length === 0) return [];

	const tileGroups = new Map<
		string,
		{ latInt: number; lonInt: number; indices: number[]; lats: number[]; lons: number[] }
	>();

	for (let i = 0; i < coords.length; i++) {
		const coord = coords[i];
		if (!coord) continue;
		const [lat, lon] = coord;
		const latInt = Math.floor(lat);
		const lonInt = Math.floor(lon);
		const key = `${latInt},${lonInt}`;
		let group = tileGroups.get(key);
		if (!group) {
			group = { latInt, lonInt, indices: [], lats: [], lons: [] };
			tileGroups.set(key, group);
		}
		group.indices.push(i);
		group.lats.push(lat);
		group.lons.push(lon);
	}

	const rawElevations = new Array<number>(coords.length).fill(0);

	await Promise.all(
		Array.from(tileGroups.values()).map(async ({ latInt, lonInt, indices, lats, lons }) => {
			const hgtBytes = await downloadHgt(latInt, lonInt);
			const sampled = readElevationFromHgt(hgtBytes, lats, lons);
			for (let j = 0; j < indices.length; j++) {
				const targetIdx = indices[j];
				if (targetIdx !== undefined) {
					rawElevations[targetIdx] = sampled[j] ?? 0;
				}
			}
		}),
	);

	return smoothElevations(rawElevations);
}
