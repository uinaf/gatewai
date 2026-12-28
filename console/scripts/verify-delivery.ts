import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const root = mkdtempSync(`${tmpdir()}/usage-model-`);
try {
	for (const fault of ["pop", "volatile", "early", "stale", "duplicate", "pruned", "none"]) {
		const cfg = `${root}/${fault}.cfg`;
		writeFileSync(
			cfg,
			`CONSTANT Fault = "${fault}"\nSPECIFICATION Spec\nINVARIANTS Recoverable Unique\n`,
		);
		const run = spawnSync(
			"npx",
			["--yes", "--ignore-scripts", "everystate@0.4.13", "-config", cfg, "Delivery.tla"],
			{ cwd: new URL("../tla/", import.meta.url), encoding: "utf8", timeout: 120000 },
		);
		if (run.error) throw run.error;
		const log = run.stdout + run.stderr;
		const expected =
			fault === "none"
				? "0 states left on queue."
				: `Invariant ${["duplicate", "pruned"].includes(fault) ? "Unique" : "Recoverable"} is violated`;
		assert.equal(run.status, fault === "none" ? 0 : 12, log.slice(-900));
		assert.ok(log.includes(expected), log.slice(-900));
		console.log(fault, expected, log.match(/\d+ distinct states/)?.[0]);
	}
} finally {
	rmSync(root, { recursive: true });
}
