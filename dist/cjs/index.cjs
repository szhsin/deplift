#!/usr/bin/env node
// \0rolldown/runtime.js
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
	if (from && typeof from === "object" || typeof from === "function") {
		for (let key of __getOwnPropNames(from)) if (!__hasOwnProp.call(to, key) && key !== except) {
			desc = __getOwnPropDesc(from, key);
			__defProp(to, key, {
				get: desc && desc.get && !desc.configurable ? desc.get : () => from[key],
				enumerable: !desc || desc.enumerable
			});
		}
	}
	return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", {
	value: mod,
	enumerable: true
}) : target, mod));
let node_path = require("node:path");
let node_url = require("node:url");
let node_fs_promises = require("node:fs/promises");
let node_child_process = require("node:child_process");
let fast_glob = require("fast-glob");
let semver = require("semver");
let yargs = require("yargs");
let yargs_helpers = require("yargs/helpers");
node_path = __toESM(node_path, 1);
fast_glob = __toESM(fast_glob, 1);
semver = __toESM(semver, 1);
yargs = __toESM(yargs, 1);
// src/index.ts
const __dirname$1 = (0, node_path.dirname)((0, node_url.fileURLToPath)(require("url").pathToFileURL(__filename).href));
const defaultIgnore = [
	"**/node_modules/**",
	"**/dist/**",
	"**/coverage/**",
	"**/build/**",
	"**/.next/**",
	"**/.docusaurus/**"
];
const depSections = ["dependencies", "devDependencies"];
const msPerDay = 864e5;
const getCurrentVersion = (spec) => /^[\^~]?v?\d[^\s|]*$/.test(spec) && semver.default.validRange(spec) ? semver.default.minVersion(spec)?.version : void 0;
const loadConfig = async () => {
	const configPath = node_path.default.resolve("deplift.config.json");
	try {
		const raw = await (0, node_fs_promises.readFile)(configPath, "utf-8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object") return parsed;
		console.warn(`⚠️ Config file exists but is not a valid object: ${configPath}`);
	} catch {}
	return {};
};
const getConfigMajorCaps = (major = []) => {
	if (!Array.isArray(major) || major.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) throw new Error("Invalid major in deplift.config.json, expected an array of objects");
	const entries = major.flatMap((entry) => Object.entries(entry));
	for (const [pkg, version] of entries) if (!Number.isInteger(version) || version < 0) throw new Error(`Invalid major version for "${pkg}" in deplift.config.json, expected a whole number`);
	return Object.fromEntries(entries);
};
const getAgeLimit = (minAge, packageDir) => {
	const daysAgo = (days) => Date.now() - days * msPerDay;
	const npm = (args, cwd = packageDir) => (0, node_child_process.execSync)(`npm ${args}`, {
		cwd,
		encoding: "utf8",
		stdio: "pipe"
	}).trim();
	let npmVersion = "0.0.0";
	let npmCutoffs = [];
	try {
		npmVersion = npm("--version");
		const config = npm("config get before min-release-age", npm("prefix"));
		const [, before] = config.match(/^before=(.*)$/m) ?? [];
		const [, days] = config.match(/^min-release-age=(.*)$/m) ?? [];
		npmCutoffs = [Date.parse(before), daysAgo(parseFloat(days))].filter((time) => !isNaN(time));
	} catch (err) {
		console.warn(`  ⚠️ Failed to read npm's age settings: ${err.message}`);
	}
	const time = Math.min(daysAgo(minAge), ...npmCutoffs);
	const isSetInNpm = npmCutoffs.includes(time);
	const cutoff = new Date(time);
	let npmOption = "";
	if (semver.default.lt(npmVersion, "11.10.0")) {
		if (minAge || isSetInNpm) npmOption = ` --before=${cutoff.toISOString()}`;
	} else if (minAge && !isSetInNpm) npmOption = ` --min-release-age=${minAge}`;
	return {
		cutoff,
		npmOption
	};
};
const fetchLatestVersion = async (dep, cutoff, majorCap = 1e400) => {
	const { pkg, current } = dep;
	try {
		const res = await fetch(`https://registry.npmjs.org/${pkg}`);
		if (!res.ok) throw new Error(`status: ${res.status}`);
		const metadata = await res.json();
		const { time, versions } = metadata;
		const { latest } = metadata["dist-tags"];
		const isOldEnough = (version) => new Date(time[version]) <= cutoff;
		const isCapped = (version) => semver.default.major(current) <= majorCap && semver.default.major(version) > majorCap;
		if (latest === current || isOldEnough(latest) && !isCapped(latest)) return {
			...dep,
			latest
		};
		const allowPrerelease = !isCapped(latest) && semver.default.prerelease(latest) && semver.default.prerelease(current);
		const allowed = Object.keys(versions).filter((version) => semver.default.valid(version) && (allowPrerelease || !semver.default.prerelease(version) || version === current) && !isCapped(version) && semver.default.lte(version, latest) && semver.default.gte(version, current)).sort(semver.default.rcompare);
		const supported = allowed.filter((version) => !versions[version].deprecated);
		const newestAllowed = (supported.length ? supported : allowed).find(isOldEnough);
		const skipped = isCapped(latest) ? `⚠️ [skipped] ${pkg}: ${latest} is available, but the major version is capped at v${majorCap}` : `⏳ [skipped] ${pkg}: ${latest} is too new, published after ${cutoff.toISOString()}`;
		return {
			...dep,
			latest: newestAllowed,
			skipped
		};
	} catch (err) {
		console.warn(`  ⚠️ Failed to fetch version for ${pkg}: ${err.message}`);
	}
	return dep;
};
const parseArgs = async () => {
	let pkg = { version: "unknown" };
	try {
		pkg = JSON.parse(await (0, node_fs_promises.readFile)((0, node_path.resolve)(__dirname$1, "../../package.json"), "utf8"));
	} catch {}
	const argv = await (0, yargs.default)((0, yargs_helpers.hideBin)(process.argv)).command("$0 [pkgPath]", "CLI to update deps in monorepos", (yargs) => {
		yargs.positional("pkgPath", {
			type: "string",
			describe: "Path to package.json"
		});
	}).option("major", {
		type: "array",
		describe: "Set major version caps: dep=version pairs",
		default: [],
		coerce: (pairs) => {
			const result = {};
			for (const pair of pairs) {
				const idx = pair.indexOf("=");
				if (idx === -1) throw new Error(`Invalid --major value "${pair}", expected dep=version`);
				const key = pair.slice(0, idx);
				const value = pair.slice(idx + 1);
				if (!/^\d+$/.test(value)) throw new Error(`Invalid --major version "${value}" for "${key}", expected a whole number`);
				result[key] = Number(value);
			}
			return result;
		}
	}).option("min-age", {
		type: "number",
		describe: "Skip versions published less than this many days ago",
		default: 3,
		coerce: (days) => {
			if (!(days >= 0)) throw new Error("Invalid --min-age value, expected a number of days");
			return days;
		}
	}).option("dry-run", {
		type: "boolean",
		alias: "d",
		describe: "Run without making changes",
		default: false
	}).option("install", {
		type: "boolean",
		describe: "Run npm install",
		default: true
	}).version(pkg.version).help().alias("v", "version").alias("h", "help").strict().parse();
	console.log(`[deplift] v${pkg.version}\n`);
	return argv;
};
async function main() {
	const { dryRun, install: runInstall, major: cliMajorCaps, minAge, pkgPath } = await parseArgs();
	if (dryRun) console.log("💡 Dry run enabled — no files will be changed or installed.");
	const config = await loadConfig();
	const majorCaps = {
		...getConfigMajorCaps(config.major),
		...cliMajorCaps
	};
	const ignorePatterns = Array.isArray(config.ignore) ? Array.from(/* @__PURE__ */ new Set([...defaultIgnore, ...config.ignore])) : defaultIgnore;
	const searchPath = pkgPath && (pkgPath.endsWith("/") ? pkgPath : `${pkgPath}/`);
	const packageFiles = await fast_glob.default.glob(`${searchPath ?? "**/"}package.json`, { ignore: ignorePatterns });
	if (packageFiles.length === 0) {
		console.log("❌ No package.json files found.");
		process.exit(0);
	}
	for (const packageJson of packageFiles) {
		const packageJsonPath = node_path.default.resolve(packageJson);
		const targetDir = node_path.default.dirname(packageJsonPath);
		const pkgRaw = await (0, node_fs_promises.readFile)(packageJsonPath, "utf-8");
		let pkgData;
		try {
			pkgData = JSON.parse(pkgRaw);
		} catch {
			console.warn(`⚠️ Failed to parse JSON in ${packageJson}, skipping.`);
			continue;
		}
		console.log(`\n📦 Processing: ${packageJson}`);
		const dependencies = depSections.reduce((accu, section) => {
			const sectionData = pkgData[section];
			if (!sectionData) return accu;
			const entries = Object.entries(sectionData).flatMap(([pkg, spec]) => {
				const current = getCurrentVersion(spec);
				return current ? [{
					section,
					pkg,
					spec,
					current
				}] : [];
			});
			return [...accu, ...entries];
		}, []);
		const { cutoff, npmOption } = getAgeLimit(minAge, targetDir);
		const latestDeps = await Promise.all(dependencies.map((dep) => fetchLatestVersion(dep, cutoff, majorCaps[dep.pkg])));
		let updated = false;
		for (const { section, pkg, spec, current, latest, skipped } of latestDeps) {
			if (skipped) console.log(`  ${skipped}`);
			if (!latest) continue;
			if (current === latest) {
				console.log(`    ${pkg} is already up to date (${latest})`);
				continue;
			}
			if (semver.default.prerelease(latest) && !semver.default.prerelease(current)) {
				console.log(`  ⚠️ [skipped] ${pkg}: latest version is not a stable release (${latest})`);
				continue;
			}
			if (semver.default.gt(current, latest)) {
				console.log(`  ⚠️ [skipped] ${pkg}: current (${current}) version is higher than the latest (${latest})`);
				continue;
			}
			const currentMajor = semver.default.major(current);
			const latestMajor = semver.default.major(latest);
			console.log(`  ${currentMajor === latestMajor ? "✔" : "🚨[major]"} ${pkg}(${section}): ${spec} → ^${latest}`);
			updated = true;
			if (!dryRun) pkgData[section][pkg] = `^${latest}`;
		}
		if (updated) {
			if (!dryRun) {
				await (0, node_fs_promises.writeFile)(packageJsonPath, JSON.stringify(pkgData, null, 2) + "\n");
				console.log(`  💾 ${packageJson} updated.`);
			}
		} else console.log(`  ✅ No changes needed for ${packageJson}.`);
		if (!runInstall || dryRun) continue;
		try {
			console.log("  📥 Installing...");
			(0, node_child_process.execSync)(`npm install${npmOption}`, {
				stdio: "inherit",
				cwd: targetDir
			});
			(0, node_child_process.execSync)(`npm audit fix${npmOption}`, {
				stdio: "inherit",
				cwd: targetDir
			});
		} catch (err) {
			console.error(`  ❌ Failed to install in ${packageJson}: ${err.message}`);
		}
	}
}
main().then(() => console.log("\n[deplift] ✅ All dependency updates completed!")).catch((err) => {
	console.error("\n[deplift] ❌ Unexpected error:", err);
	process.exit(1);
});
