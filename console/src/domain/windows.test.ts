import { expect, test } from "vite-plus/test";

import { mainWindow, windowKind } from "#/domain/windows";

test("every provider's labels fall into one window kind, suffixed windows included", () => {
	const labels = [
		"5-hour",
		"5h",
		"session",
		"5h other",
		"weekly",
		"weekly fable",
		"weekly other",
		"grokbot",
		"api",
		"weekly-ish",
	];
	expect(Object.fromEntries(labels.map((label) => [label, windowKind(label)]))).toEqual({
		"5-hour": "session",
		"5h": "session",
		session: "session",
		"5h other": "session",
		weekly: "weekly",
		"weekly fable": "weekly",
		"weekly other": "weekly",
		grokbot: "other",
		api: "other",
		"weekly-ish": "other",
	});
});

test("the main window of a kind is the unsuffixed one, whatever the order", () => {
	const windows = [
		{ label: "5h other" },
		{ label: "weekly other" },
		{ label: "weekly" },
		{ label: "5h" },
	];
	expect(mainWindow(windows, "session")?.label).toBe("5h");
	expect(mainWindow(windows, "weekly")?.label).toBe("weekly");
	expect(mainWindow([{ label: "weekly fable" }], "weekly")).toBeUndefined();
});
