#!/usr/bin/env node

import path, { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import fg from 'fast-glob';
import semver from 'semver';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface Config {
  ignore?: string[];
  major?: Record<string, number>[];
}

interface PackageJson {
  [x: string]: Record<string, string>;
}

interface dependency {
  section: string;
  pkg: string;
  spec: string;
  current: string;
  latest?: string;
  skipped?: string;
}

interface PackageMetadata {
  'dist-tags': { latest: string };
  time: Record<string, string>;
  versions: Record<string, { deprecated?: string }>;
}

const defaultIgnore = [
  '**/node_modules/**',
  '**/dist/**',
  '**/coverage/**',
  '**/build/**',
  '**/.next/**',
  '**/.docusaurus/**',
];
const depSections = ['dependencies', 'devDependencies'];

const msPerDay = 24 * 60 * 60 * 1000;

// The version in a simple spec, such as 1.2.0 for 1.2.0, ^1.2.0, ~1.2.0 or 1.2.x.
// Others have none, because replacing them could drop versions they allow on purpose.
const getCurrentVersion = (spec: string) =>
  /^[\^~]?v?\d[^\s|]*$/.test(spec) && semver.validRange(spec)
    ? semver.minVersion(spec)?.version
    : undefined;

const loadConfig = async () => {
  const configPath = path.resolve('deplift.config.json');
  try {
    const raw = await readFile(configPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as Config;
    }
    console.warn(
      `⚠️ Config file exists but is not a valid object: ${configPath}`,
    );
  } catch {
    // no config file or cannot read, ignore silently
  }
  return {};
};

const getConfigMajorCaps = (major: Config['major'] = []) => {
  if (
    !Array.isArray(major) ||
    major.some(
      (entry) => !entry || typeof entry !== 'object' || Array.isArray(entry),
    )
  )
    throw new Error(
      'Invalid major in deplift.config.json, expected an array of objects',
    );

  const entries = major.flatMap((entry) => Object.entries(entry));
  for (const [pkg, version] of entries) {
    if (!Number.isInteger(version) || version < 0)
      throw new Error(
        `Invalid major version for "${pkg}" in deplift.config.json, expected a whole number`,
      );
  }
  return Object.fromEntries(entries);
};

// Use the strictest of --min-age and npm's own settings for the package
const getAgeLimit = (minAge: number, packageDir: string) => {
  const daysAgo = (days: number) => Date.now() - days * msPerDay;
  const npm = (args: string, cwd = packageDir) =>
    execSync(`npm ${args}`, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

  let npmVersion = '0.0.0';
  let npmCutoffs: number[] = [];
  try {
    npmVersion = npm('--version');
    // In a workspace, npm only shows its settings from the root folder
    const config = npm('config get before min-release-age', npm('prefix'));
    const [, before] = config.match(/^before=(.*)$/m) ?? [];
    const [, days] = config.match(/^min-release-age=(.*)$/m) ?? [];
    // Settings that aren't set become NaN
    npmCutoffs = [Date.parse(before), daysAgo(parseFloat(days))].filter(
      (time) => !isNaN(time),
    );
  } catch (err: any) {
    console.warn(`  ⚠️ Failed to read npm's age settings: ${err.message}`);
  }

  const time = Math.min(daysAgo(minAge), ...npmCutoffs);
  const isSetInNpm = npmCutoffs.includes(time);
  const cutoff = new Date(time);

  let npmOption = '';
  if (semver.lt(npmVersion, '11.10.0')) {
    // These versions don't support min-release-age
    if (minAge || isSetInNpm) npmOption = ` --before=${cutoff.toISOString()}`;
  } else if (minAge && !isSetInNpm) {
    // Not --before, which npm 11.10 to 11.14 reject if min-release-age is set
    npmOption = ` --min-release-age=${minAge}`;
  }

  return { cutoff, npmOption };
};

// Find the latest version within the major cap, published on or before the cutoff
const fetchLatestVersion = async (
  dep: dependency,
  cutoff: Date,
  majorCap = Infinity,
): Promise<dependency> => {
  const { pkg, current } = dep;
  try {
    const res = await fetch(`https://registry.npmjs.org/${pkg}`);
    if (!res.ok) {
      throw new Error(`status: ${res.status}`);
    }

    const metadata = (await res.json()) as PackageMetadata;
    const { time, versions } = metadata;
    const { latest } = metadata['dist-tags'];
    const isOldEnough = (version: string) => new Date(time[version]) <= cutoff;
    // The cap doesn't apply if the current version is already above it
    const isCapped = (version: string) =>
      semver.major(current) <= majorCap && semver.major(version) > majorCap;

    if (latest === current || (isOldEnough(latest) && !isCapped(latest)))
      return { ...dep, latest };

    // A latest version above the cap says nothing about prereleases within it
    const allowPrerelease =
      !isCapped(latest) &&
      semver.prerelease(latest) &&
      semver.prerelease(current);
    const allowed = Object.keys(versions)
      .filter(
        (version) =>
          semver.valid(version) &&
          (allowPrerelease ||
            !semver.prerelease(version) ||
            version === current) &&
          !isCapped(version) &&
          semver.lte(version, latest) &&
          semver.gte(version, current),
      )
      .sort(semver.rcompare);
    // Old majors are often deprecated completely. Otherwise, avoid deprecated
    // versions, even if that means waiting for one that is still too new.
    const supported = allowed.filter(
      (version) => !versions[version].deprecated,
    );
    const newestAllowed = (supported.length ? supported : allowed).find(
      isOldEnough,
    );

    const skipped = isCapped(latest)
      ? `⚠️ [skipped] ${pkg}: ${latest} is available, but the major version is capped at v${majorCap}`
      : `⏳ [skipped] ${pkg}: ${latest} is too new, published after ${cutoff.toISOString()}`;
    return { ...dep, latest: newestAllowed, skipped };
  } catch (err: any) {
    console.warn(`  ⚠️ Failed to fetch version for ${pkg}: ${err.message}`);
  }
  return dep;
};

const parseArgs = async () => {
  let pkg = { version: 'unknown' };
  try {
    pkg = JSON.parse(
      await readFile(resolve(__dirname, '../../package.json'), 'utf8'),
    );
  } catch {}

  const argv = await yargs(hideBin(process.argv))
    .command<{ path?: string }>(
      '$0 [pkgPath]',
      'CLI to update deps in monorepos',
      (yargs) => {
        yargs.positional('pkgPath', {
          type: 'string',
          describe: 'Path to package.json',
        });
      },
    )
    .option('major', {
      type: 'array',
      describe: 'Set major version caps: dep=version pairs',
      default: [] as string[],
      coerce: (pairs: string[]) => {
        const result: Record<string, number> = {};
        for (const pair of pairs) {
          const idx = pair.indexOf('=');
          if (idx === -1) {
            throw new Error(
              `Invalid --major value "${pair}", expected dep=version`,
            );
          }
          const key = pair.slice(0, idx);
          const value = pair.slice(idx + 1);
          if (!/^\d+$/.test(value))
            throw new Error(
              `Invalid --major version "${value}" for "${key}", expected a whole number`,
            );
          result[key] = Number(value);
        }
        return result;
      },
    })
    .option('min-age', {
      type: 'number',
      describe: 'Skip versions published less than this many days ago',
      default: 3,
      coerce: (days: number) => {
        if (!(days >= 0))
          throw new Error('Invalid --min-age value, expected a number of days');
        return days;
      },
    })
    .option('dry-run', {
      type: 'boolean',
      alias: 'd',
      describe: 'Run without making changes',
      default: false,
    })
    .option('install', {
      type: 'boolean',
      describe: 'Run npm install',
      default: true,
    })
    .version(pkg.version)
    .help()
    .alias('v', 'version')
    .alias('h', 'help')
    .strict()
    .parse();

  console.log(`[deplift] v${pkg.version}\n`);

  return argv as typeof argv & { pkgPath?: string };
};

async function main() {
  const {
    dryRun,
    install: runInstall,
    major: cliMajorCaps,
    minAge,
    pkgPath,
  } = await parseArgs();

  if (dryRun)
    console.log('💡 Dry run enabled — no files will be changed or installed.');

  const config = await loadConfig();
  const majorCaps = { ...getConfigMajorCaps(config.major), ...cliMajorCaps };

  const ignorePatterns = Array.isArray(config.ignore)
    ? Array.from(new Set([...defaultIgnore, ...config.ignore]))
    : defaultIgnore;

  const searchPath =
    pkgPath && (pkgPath.endsWith('/') ? pkgPath : `${pkgPath}/`);

  const packageFiles = await fg.glob(`${searchPath ?? '**/'}package.json`, {
    ignore: ignorePatterns,
  });

  if (packageFiles.length === 0) {
    console.log('❌ No package.json files found.');
    process.exit(0);
  }

  for (const packageJson of packageFiles) {
    const packageJsonPath = path.resolve(packageJson);
    const targetDir = path.dirname(packageJsonPath);
    const pkgRaw = await readFile(packageJsonPath, 'utf-8');

    let pkgData: PackageJson;
    try {
      pkgData = JSON.parse(pkgRaw);
    } catch {
      console.warn(`⚠️ Failed to parse JSON in ${packageJson}, skipping.`);
      continue;
    }

    console.log(`\n📦 Processing: ${packageJson}`);

    const dependencies = depSections.reduce<dependency[]>((accu, section) => {
      const sectionData = pkgData[section];

      if (!sectionData) return accu;

      const entries = Object.entries(sectionData).flatMap<dependency>(
        ([pkg, spec]) => {
          const current = getCurrentVersion(spec);
          return current ? [{ section, pkg, spec, current }] : [];
        },
      );

      return [...accu, ...entries];
    }, []);

    const { cutoff, npmOption } = getAgeLimit(minAge, targetDir);
    const latestDeps = await Promise.all(
      dependencies.map((dep) =>
        fetchLatestVersion(dep, cutoff, majorCaps[dep.pkg]),
      ),
    );

    let updated = false;
    for (const { section, pkg, spec, current, latest, skipped } of latestDeps) {
      if (skipped) console.log(`  ${skipped}`);

      // Failed to fetch the pkg, or no version is allowed
      if (!latest) continue;

      if (current === latest) {
        console.log(`    ${pkg} is already up to date (${latest})`);
        continue;
      }

      if (semver.prerelease(latest) && !semver.prerelease(current)) {
        console.log(
          `  ⚠️ [skipped] ${pkg}: latest version is not a stable release (${latest})`,
        );
        continue;
      }

      if (semver.gt(current, latest)) {
        console.log(
          `  ⚠️ [skipped] ${pkg}: current (${current}) version is higher than the latest (${latest})`,
        );
        continue;
      }

      const currentMajor = semver.major(current);
      const latestMajor = semver.major(latest);
      console.log(
        `  ${
          currentMajor === latestMajor ? '✔' : '🚨[major]'
        } ${pkg}(${section}): ${spec} → ^${latest}`,
      );

      updated = true;
      if (!dryRun) {
        pkgData[section][pkg] = `^${latest}`;
      }
    }

    if (updated) {
      if (!dryRun) {
        await writeFile(
          packageJsonPath,
          JSON.stringify(pkgData, null, 2) + '\n',
        );
        console.log(`  💾 ${packageJson} updated.`);
      }
    } else {
      console.log(`  ✅ No changes needed for ${packageJson}.`);
    }

    if (!runInstall || dryRun) continue;

    try {
      console.log('  📥 Installing...');
      // Apply the same cutoff to indirect dependencies
      execSync(`npm install${npmOption}`, { stdio: 'inherit', cwd: targetDir });
      execSync(`npm audit fix${npmOption}`, {
        stdio: 'inherit',
        cwd: targetDir,
      });
    } catch (err: any) {
      console.error(`  ❌ Failed to install in ${packageJson}: ${err.message}`);
    }
  }
}

main()
  .then(() => console.log('\n[deplift] ✅ All dependency updates completed!'))
  .catch((err) => {
    console.error('\n[deplift] ❌ Unexpected error:', err);
    process.exit(1);
  });
