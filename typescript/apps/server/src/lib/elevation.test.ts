import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getElevationBatch,
	getHgtName,
	invalidateActivityElevationCache,
	readActivityElevationCache,
	readElevationFromHgt,
	smoothElevations,
	writeActivityElevationCache,
} from "./elevation.js";

const SAMPLES = 1201;

function makeSyntheticHgt(fillValue = 0): Uint8Array {
	const bytes = new Uint8Array(SAMPLES * SAMPLES * 2);
	if (fillValue !== 0) {
		const view = new DataView(bytes.buffer);
		for (let i = 0; i < SAMPLES * SAMPLES; i++) {
			view.setInt16(i * 2, fillValue, false);
		}
	}
	return bytes;
}

function setHgtCell(bytes: Uint8Array, lat: number, lon: number, elevationMeters: number): void {
	const latRow = Math.round((lat - Math.floor(lat)) * (SAMPLES - 1));
	const lonCol = Math.round((lon - Math.floor(lon)) * (SAMPLES - 1));
	const offset = ((SAMPLES - 1 - latRow) * SAMPLES + lonCol) * 2;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	view.setInt16(offset, elevationMeters, false);
}

describe("elevation helper", () => {
	const tempDirs: string[] = [];
	const origCacheDir = process.env.ELEVATION_CACHE_DIR;

	afterEach(async () => {
		if (origCacheDir === undefined) Reflect.deleteProperty(process.env, "ELEVATION_CACHE_DIR");
		else process.env.ELEVATION_CACHE_DIR = origCacheDir;

		await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
	});

	test("getHgtName formats positive and negative coordinates", () => {
		expect(getHgtName(36, -118)).toBe("N36W118.hgt");
		expect(getHgtName(-33, 151)).toBe("S33E151.hgt");
		expect(getHgtName(0, -5)).toBe("N00W005.hgt");
	});

	test("readElevationFromHgt reads big-endian int16 values including negative elevations", () => {
		const hgt = makeSyntheticHgt(100);
		setHgtCell(hgt, 36.5, -118.5, 1234);
		setHgtCell(hgt, 36.25, -118.75, -45);

		const values = readElevationFromHgt(hgt, [36.5, 36.25], [-118.5, -118.75]);
		expect(values).toEqual([1234, -45]);
	});

	test("smoothElevations applies 5-point edge-padded moving average", () => {
		expect(smoothElevations([10, 20, 30])).toEqual([10, 20, 30]);
		expect(smoothElevations([10, 20, 30, 40, 50, 60])).toEqual([16, 22, 30, 40, 48, 54]);
	});

	test("getElevationBatch reads cached .hgt tile and activity cache round-trips and invalidates", async () => {
		const dir = await mkdtemp(join(tmpdir(), "elev-test-"));
		tempDirs.push(dir);
		process.env.ELEVATION_CACHE_DIR = dir;

		const srtmDir = join(dir, "srtm");
		await import("node:fs/promises").then(({ mkdir }) => mkdir(srtmDir, { recursive: true }));
		const hgt = makeSyntheticHgt(250);
		setHgtCell(hgt, 36.5, -118.5, 500);
		await writeFile(join(srtmDir, "N36W119.hgt"), hgt);

		const elevations = await getElevationBatch([
			[36.5, -118.5],
			[36.6, -118.6],
			[36.7, -118.7],
			[36.8, -118.8],
			[36.9, -118.9],
		]);
		expect(elevations).toEqual([400, 350, 300, 250, 250]);

		await writeActivityElevationCache("public", 42, elevations);
		expect(await readActivityElevationCache("public", 42)).toEqual(elevations);

		await invalidateActivityElevationCache("public", 42);
		expect(await readActivityElevationCache("public", 42)).toBeNull();
	});
});
