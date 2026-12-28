#!/usr/bin/env node

import path, { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import fg from 'fast-glob';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface Config {
  ignore?: string[];
}

interface PackageJson {
  [x: string]: Record<string, string>;
}

interface dependency {
  section: string;
  pkg: string;
  current: string;
  latest?: string;
  tooNew?: string;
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

// Exact versions and ranges, but not aliases, links, tags or "*"
const isVersionRange = (spec: string) => /^[\^~<>=v\s]*\d[^:/]*$/.test(spec);

const stripPrefix = (version: string) => version.replace(/^\D+/, '');

const isStableRelease = (version: string) => /^\d+\.\d+\.\d+$/.test(version);

const extractSemVerParts = (semver: string) => semver.split('.').map(Number);

function isSemVerGreater(v1: string, v2: string) {
  const [major1, minor1, patch1] = extractSemVerParts(v1);
  const [major2, minor2, patch2] = extractSemVerParts(v2);

  if (major1 !== major2) return major1 > major2;
  if (minor1 !== minor2) return minor1 > minor2;
  return patch1 > patch2;
}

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

// Use the strictest of --min-age and npm's own settings for the package
const getCutoff = (minAge: number, cwd: string) => {
  const daysAgo = (days: number) => Date.now() - days * 24 * 60 * 60 * 1000;
  const npmConfig = execSync('npm config get before min-release-age', {
    cwd,
    encoding: 'utf8',
  });
  const [, before] = npmConfig.match(/^before=(.*)$/m) ?? [];
  const [, npmMinAge] = npmConfig.match(/^min-release-age=(.*)$/m) ?? [];

  // Settings that aren't set become NaN
  const cutoffs = [
    daysAgo(minAge),
    Date.parse(before),
    daysAgo(parseFloat(npmMinAge)),
  ].filter((cutoff) => !isNaN(cutoff));
  return new Date(Math.min(...cutoffs));
};

// Find the latest version published on or before the cutoff
const fetchLatestVersion = async (
  dep: dependency,
  cutoff: Date,
): Promise<dependency> => {
  const { pkg } = dep;
  try {
    const res = await fetch(`https://registry.npmjs.org/${pkg}`);
    if (!res.ok) {
      throw new Error(`status: ${res.status}`);
    }

    const metadata = (await res.json()) as PackageMetadata;
    const { time, versions } = metadata;
    const { latest } = metadata['dist-tags'];
    const current = stripPrefix(dep.current);
    const isOldEnough = (version: string) => new Date(time[version]) <= cutoff;

    if (latest === current || isOldEnough(latest)) return { ...dep, latest };

    const [newestOldEnough] = Object.keys(versions)
      .filter(
        (version) =>
          isStableRelease(version) &&
          isOldEnough(version) &&
          !versions[version].deprecated &&
          isSemVerGreater(latest, version) &&
          !isSemVerGreater(current, version),
      )
      .sort((v1, v2) => (isSemVerGreater(v1, v2) ? -1 : 1));

    return { ...dep, latest: newestOldEnough, tooNew: latest };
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
          const num = Number(value);
          if (isNaN(num))
            throw new Error(
              `Invalid --major version "${value}" for "${key}", expected a number`,
            );
          result[key] = num;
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
    major: majorCaps,
    minAge,
    pkgPath,
  } = await parseArgs();

  if (dryRun)
    console.log('💡 Dry run enabled — no files will be changed or installed.');

  const config = await loadConfig();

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

      const entries = Object.entries(sectionData)
        .filter(([_, version]) => isVersionRange(version))
        .map<dependency>(([pkg, current]) => ({ section, pkg, current }));

      return [...accu, ...entries];
    }, []);

    const cutoff = getCutoff(minAge, targetDir);
    const latestDeps = await Promise.all(
      dependencies.map((dep) => fetchLatestVersion(dep, cutoff)),
    );

    let updated = false;
    for (const {
      section,
      pkg,
      current: rawCurrent,
      latest,
      tooNew,
    } of latestDeps) {
      if (tooNew) {
        console.log(
          `  ⏳ [skipped] ${pkg}: ${tooNew} is too new, published after ${cutoff.toISOString()}`,
        );
      }

      // Failed to fetch the pkg, or no version is old enough
      if (!latest) continue;

      const current = stripPrefix(rawCurrent);

      if (current === latest) {
        console.log(`    ${pkg} is already up to date (${latest})`);
        continue;
      }

      if (isStableRelease(current) && !isStableRelease(latest)) {
        console.log(
          `  ⚠️ [skipped] ${pkg}: latest version is not a stable release (${latest})`,
        );
        continue;
      }

      if (isSemVerGreater(current, latest)) {
        console.log(
          `  ⚠️ [skipped] ${pkg}: current (${current}) version is higher than the latest (${latest})`,
        );
        continue;
      }

      const [currentMajor] = extractSemVerParts(current);
      const [latestMajor] = extractSemVerParts(latest);
      if (currentMajor <= majorCaps[pkg] && latestMajor > majorCaps[pkg]) {
        console.log(
          `  ⚠️ [skipped] ${pkg}: ${latest} is available, but the major version is capped at v${majorCaps[pkg]}`,
        );
        continue;
      }

      console.log(
        `  ${
          currentMajor === latestMajor ? '✔' : '🚨[major]'
        } ${pkg}(${section}): ${rawCurrent} → ^${latest}`,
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
      const before = minAge ? ` --before=${cutoff.toISOString()}` : '';
      execSync(`npm install${before}`, { stdio: 'inherit', cwd: targetDir });
      execSync(`npm audit fix${before}`, { stdio: 'inherit', cwd: targetDir });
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
