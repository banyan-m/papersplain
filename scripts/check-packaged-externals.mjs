#!/usr/bin/env node
/**
 * papersplainer: check that every package Next left outside the server
 * bundle loads in a packaged app.
 *
 * Next puts each such package under <standalone>/.next/node_modules/<name>-<hash>.
 * In development that entry is a link to the real package, so the package's
 * own imports resolve from where it really lives. In a packaged Windows app
 * the entry is a plain copy, and Node looks for what it imports only upward
 * from the copy: .next/node_modules, then <standalone>/node_modules. A
 * dependency installed only beside the original (nested under some other
 * package) is then missing and the server logs "Cannot find package" at
 * launch. Build 0.7.8 shipped that way for shiki and @shikijs/core
 * (2026-12-02).
 *
 * This imports each entry with --preserve-symlinks, which makes Node resolve
 * from the entry's own path exactly as the packaged copy does, and fails
 * when an import cannot be found. Other load errors are reported but do not
 * fail the check (a package may need a display, a binary, and so on).
 *
 *   node scripts/check-packaged-externals.mjs <standalone dir>
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const standalone = path.resolve(process.argv[2] ?? ".next/standalone");
const aliases = path.join(standalone, ".next", "node_modules");
if (!fs.existsSync(aliases)) {
	console.log(`check-packaged-externals: no ${aliases}; nothing to check`);
	process.exit(0);
}

const names = [];
for (const name of fs.readdirSync(aliases)) {
	if (name.startsWith(".")) continue;
	if (name.startsWith("@")) for (const inner of fs.readdirSync(path.join(aliases, name))) names.push(`${name}/${inner}`);
	else names.push(name);
}

const probe = `
const names = JSON.parse(process.argv[2]);
const out = [];
for (const name of names) {
	try { await import(name); out.push({ name, ok: true }); }
	catch (err) { out.push({ name, ok: false, code: err?.code ?? "", message: String(err?.message ?? err).split("\\n")[0] }); }
}
console.log("RESULT " + JSON.stringify(out));
process.exit(0);
`;
// Reach the server through a link in the temp folder, and run the probe
// from a file under that link: with --preserve-symlinks every lookup then
// climbs the link's path, so it cannot wander up into the repository's own
// node_modules (the packaged folder sits inside the checkout in CI).
const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "externals-")), "standalone");
fs.symlinkSync(standalone, link, "junction");
const probeFile = path.join(standalone, ".next", "__externals-probe.mjs");
fs.writeFileSync(probeFile, probe);
let run;
try {
	run = spawnSync(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main", path.join(link, ".next", "__externals-probe.mjs"), JSON.stringify(names)], { encoding: "utf-8", timeout: 120_000 });
} finally {
	fs.rmSync(probeFile, { force: true });
	fs.rmSync(path.dirname(link), { recursive: true, force: true });
}
const line = (run.stdout ?? "").split("\n").find((l) => l.startsWith("RESULT "));
if (!line) {
	console.error("check-packaged-externals: the probe did not finish");
	console.error(run.stderr || run.error || "");
	process.exit(1);
}
const results = JSON.parse(line.slice(7));
// A package with no main entry (pdfjs-dist is imported by subpath only)
// reports itself as not found: that is not a missing dependency.
const missingName = (message) => /'([^']+)'/.exec(message)?.[1] ?? "";
const notFound = results.filter((r) => !r.ok && /MODULE_NOT_FOUND/.test(r.code) && !missingName(r.message).replaceAll("\\", "/").includes(r.name));
for (const r of results.filter((r) => !r.ok && !notFound.includes(r))) console.log(`check-packaged-externals: ${r.name} did not load here (${r.message}); not a missing package`);
if (notFound.length > 0) {
	console.error(`check-packaged-externals: ${notFound.length} external package(s) import something the packaged server will not find:`);
	for (const r of notFound) console.error(`  ${r.name}: ${r.message}`);
	console.error("Install the missing package at the top level (package.json) so it lands in <standalone>/node_modules.");
	process.exit(1);
}
console.log(`check-packaged-externals: ${results.length} external package(s) checked, none imports a missing package`);
