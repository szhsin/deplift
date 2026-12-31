import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync } from 'node:fs';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cli = path.resolve('dist/cjs/index.cjs');
const mockRegistry = path.resolve('test/mock-registry.mjs');

// Ignore the npm settings of the machine that runs the tests
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)),
);

// Create a project from { [file]: content }, run deplift in it, and return the results
const run = (t, { files, packages = {}, args = ['--no-install'], env }) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'deplift-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const [file, content] of Object.entries(files)) {
    const filePath = path.join(dir, file);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      typeof content === 'string' ? content : JSON.stringify(content),
    );
    if (file.startsWith('bin/')) chmodSync(filePath, 0o755);
  }

  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--import', mockRegistry, cli, ...args],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        NPM_CONFIG_USERCONFIG: path.join(dir, 'no-user-npmrc'),
        NPM_CONFIG_GLOBALCONFIG: path.join(dir, 'no-global-npmrc'),
        MOCK_PACKAGES: JSON.stringify(packages),
        ...env?.(dir),
      },
    },
  );
  const read = (file) => readFileSync(path.join(dir, file), 'utf8');
  return {
    status,
    output: stdout + stderr,
    read,
    deps: (file = 'package.json') => JSON.parse(read(file)).dependencies,
  };
};

// Update one dependency and return its new spec
const update = (t, spec, pkg, options) =>
  run(t, {
    files: { 'package.json': { dependencies: { pkg: spec } } },
    packages: { pkg },
    ...options,
  }).deps().pkg;

test('uses the latest version if it is old enough', (t) => {
  const pkg = { latest: '1.2.0', versions: { '1.0.0': 90, '1.2.0': 4 } };
  assert.equal(update(t, '^1.0.0', pkg), '^1.2.0');
});

test('falls back to the newest version that is old enough', (t) => {
  const versions = { '1.0.0': 90, '1.9.0': 9, '1.10.0': 5, '1.11.0': 1 };
  const pkg = { latest: '1.11.0', versions };
  assert.equal(update(t, '^1.0.0', pkg), '^1.10.0');
});

test('never falls back to deprecated, prerelease or newer-than-latest versions', (t) => {
  const pkg = {
    latest: '1.3.0',
    versions: {
      '1.0.0': 90,
      '1.1.0': 30,
      '1.2.0': 20,
      '1.3.0-beta.1': 10,
      '1.3.0': 1,
      '2.0.0': 10,
    },
    deprecated: { '1.2.0': 'broken' },
  };
  assert.equal(update(t, '^1.0.0', pkg), '^1.1.0');
});

test('keeps the current version if nothing newer is old enough', (t) => {
  const pkg = { latest: '1.1.0', versions: { '1.0.0': 90, '1.1.0': 1 } };
  assert.equal(update(t, '^1.0.0', pkg), '^1.0.0');
  assert.equal(update(t, '^1.1.0', pkg), '^1.1.0');
});

test('--min-age changes the limit, and 0 turns it off', (t) => {
  const versions = { '1.0.0': 90, '1.1.0': 8, '1.2.0': 5, '1.3.0': 1 };
  const pkg = { latest: '1.3.0', versions };
  const withAge = (age) => ({ args: ['--no-install', `--min-age=${age}`] });
  assert.equal(update(t, '^1.0.0', pkg, withAge(7)), '^1.1.0');
  assert.equal(update(t, '^1.0.0', pkg, withAge(0)), '^1.3.0');
});

test('--major caps the major version', (t) => {
  const pkg = { latest: '2.0.0', versions: { '1.0.0': 90, '2.0.0': 30 } };
  const args = ['--no-install', '--major', 'pkg=1'];
  assert.equal(update(t, '^1.0.0', pkg, { args }), '^1.0.0');
  assert.equal(update(t, '^1.0.0', pkg), '^2.0.0');
});

test('reads major caps alongside ignore in deplift.config.json', (t) => {
  const dependencies = { eslint: '^9.0.0' };
  const { status, output, deps } = run(t, {
    files: {
      'deplift.config.json': { major: [{ eslint: 9 }], ignore: ['legacy/**'] },
      'package.json': { dependencies },
      'legacy/package.json': { dependencies },
    },
    packages: {
      eslint: {
        latest: '10.0.0',
        versions: { '9.0.0': 90, '9.1.0': 30, '10.0.0': 10 },
      },
    },
  });
  assert.equal(status, 0, output);
  assert.equal(deps().eslint, '^9.1.0');
  assert.deepEqual(deps('legacy/package.json'), dependencies);
});

test('--major overrides only the named packages in deplift.config.json', (t) => {
  const pkg = {
    latest: '12.0.0',
    versions: { '9.0.0': 90, '10.0.0': 60, '11.0.0': 30, '12.0.0': 10 },
  };
  const { status, output, deps } = run(t, {
    files: {
      'deplift.config.json': { major: [{ eslint: 9 }, { '@eslint/js': 10 }] },
      'package.json': {
        dependencies: { eslint: '^9.0.0', '@eslint/js': '^9.0.0' },
      },
    },
    packages: { eslint: pkg, '@eslint/js': pkg },
    args: ['--no-install', '--major', 'eslint=11'],
  });
  assert.equal(status, 0, output);
  assert.deepEqual(deps(), { eslint: '^11.0.0', '@eslint/js': '^10.0.0' });
});

test('rejects invalid major caps in deplift.config.json before updating', (t) => {
  for (const major of [
    { pkg: 1 },
    [null],
    [{ pkg: -1 }],
    [{ pkg: 1.5 }],
    [{ pkg: '1' }],
  ]) {
    const { status, output, deps } = run(t, {
      files: {
        'deplift.config.json': { major },
        'package.json': { dependencies: { pkg: '^1.0.0' } },
      },
      packages: { pkg: { latest: '2.0.0', versions: { '2.0.0': 30 } } },
    });
    assert.equal(status, 1, output);
    assert.match(output, /Invalid major.*deplift\.config\.json/);
    assert.equal(deps().pkg, '^1.0.0');
  }
});

test('updates a capped package to the newest version within its cap', (t) => {
  const args = ['--no-install', '--major', 'pkg=1'];
  const versions = {
    '1.0.0': 90,
    '1.9.0': 60,
    '1.10.0': 40,
    '1.11.0-beta.1': 30,
    '1.11.0': 1,
  };
  const update1 = (latest, days, spec = '^1.0.0') =>
    update(
      t,
      spec,
      { latest, versions: { ...versions, [latest]: days } },
      { args },
    );
  assert.equal(update1('2.0.0', 30), '^1.10.0');
  assert.equal(update1('2.0.0', 1), '^1.10.0');
  assert.equal(update1('2.0.0-beta.1', 30), '^1.10.0');
  assert.equal(update1('2.0.0', 30, '^1.10.0'), '^1.10.0');
});

test('uses a deprecated version only if all allowed versions are deprecated', (t) => {
  const latest = '3.0.0';
  const updateWith = (spec, versions, deprecated) =>
    update(
      t,
      spec,
      {
        latest,
        versions: { ...versions, [latest]: 30 },
        deprecated: Object.fromEntries(deprecated.map((v) => [v, 'broken'])),
      },
      { args: ['--no-install', '--major', 'pkg=2'] },
    );
  const versions = { '2.0.0': 90, '2.1.0': 60, '2.2.0': 40 };
  const all = Object.keys(versions);
  assert.equal(updateWith('^2.0.0', versions, all), '^2.2.0');
  assert.equal(updateWith('^2.0.0', versions, ['2.0.0', '2.2.0']), '^2.1.0');
  assert.equal(updateWith('^2.0.0', versions, ['2.1.0', '2.2.0']), '^2.0.0');

  // Not if one that isn't deprecated is too new, including the current one
  const fixedToday = { ...versions, '2.2.1': 1 };
  assert.equal(updateWith('^2.0.0', fixedToday, all), '^2.0.0');
  assert.equal(
    updateWith('^1.5.9', { '1.5.9': 1, '2.0.0': 90 }, ['2.0.0']),
    '^1.5.9',
  );

  // Not from a prerelease that isn't deprecated
  const prerelease = { '2.0.0-rc.1': 95, '2.0.0': 90 };
  assert.equal(updateWith('^2.0.0-rc.1', prerelease, ['2.0.0']), '^2.0.0-rc.1');
});

test('waits for the latest version instead of using a deprecated one', (t) => {
  const pkg = {
    latest: '2.0.1',
    versions: { '1.0.0': 90, '2.0.0': 10, '2.0.1': 1 },
    deprecated: { '1.0.0': 'old', '2.0.0': 'broken, use 2.0.1' },
  };
  assert.equal(update(t, '^1.0.0', pkg), '^1.0.0');
});

test('rejects a --major version that is not a whole number', (t) => {
  for (const version of ['5.8', 'abc', '']) {
    const files = { 'package.json': {} };
    const args = ['--no-install', '--major', `pkg=${version}`];
    const { status, output } = run(t, { files, args });
    assert.equal(status, 1);
    assert.match(output, /Invalid --major version/);
  }
});

test('updates a capped prerelease only to a stable version', (t) => {
  const args = ['--no-install', '--major', 'pkg=1'];
  const versions = {
    '1.0.0-rc.1': 90,
    '1.10.0-canary.1': 30,
    '2.0.0-rc.1': 20,
  };
  const updateWith = (extra) =>
    update(
      t,
      '^1.0.0-rc.1',
      { latest: '2.0.0-rc.1', versions: { ...versions, ...extra } },
      { args },
    );
  assert.equal(updateWith({ '1.9.0': 40 }), '^1.9.0');
  assert.equal(updateWith({}), '^1.0.0-rc.1');
});

test('ignores the cap if the current version is already above it', (t) => {
  const versions = { '1.5.0': 90, '2.0.0': 60, '3.0.0': 30 };
  const args = ['--no-install', '--major', 'pkg=1'];
  assert.equal(
    update(t, '^2.0.0', { latest: '3.0.0', versions }, { args }),
    '^3.0.0',
  );
});

test('never downgrades a prerelease', (t) => {
  const versions = { '1.0.0': 60, '1.0.1-rc.1': 20, '1.0.2': 1 };
  const pkg = { latest: '1.0.2', versions };
  assert.equal(update(t, '1.0.1-rc.1', pkg), '1.0.1-rc.1');
});

test('falls back to an older prerelease only from a prerelease', (t) => {
  const versions = {
    '1.0.0': 90,
    '2.0.0-beta.1': 30,
    '2.0.0-beta.4': 20,
    '2.0.0-beta.10': 5,
    '2.0.0-beta.11': 1,
  };
  const pkg = { latest: '2.0.0-beta.11', versions };
  assert.equal(update(t, '^2.0.0-beta.1', pkg), '^2.0.0-beta.10');
  assert.equal(update(t, '^1.0.0', pkg), '^1.0.0');
});

test('updates simple versions', (t) => {
  const pkg = { latest: '2.0.0', versions: { '1.0.0': 90, '2.0.0': 30 } };
  for (const spec of ['1.0.0', '^1.0.0', '~1.0.0', 'v1.0.0', '1.x', '^1'])
    assert.equal(update(t, spec, pkg), '^2.0.0', spec);
});

test('leaves everything that is not a simple version alone', (t) => {
  const dependencies = {
    alias: 'npm:other@^1.0.0',
    github: 'github:a/b',
    shorthand: '1user/repo',
    git: 'git+https://github.com/a/b.git#v1.0.0',
    url: 'https://example.com/1.0.0.tgz',
    file: 'file:../x',
    workspace: 'workspace:^1.0.0',
    tag: 'latest',
    'version-like-tag': 'v7.7-backport',
    any: '*',
    either: '^3.0.0 || ^4.0.0',
    'either-without-spaces': '3.0.0||4.0.0',
    minimum: '>=1.0.0',
    maximum: '<=6.0.3',
    between: '>=1.0.0 <3.0.0',
    hyphen: '1.0.0 - 2.0.0',
  };
  const pkg = { latest: '9.0.0', versions: { '9.0.0': 90 } };
  const packages = Object.fromEntries(
    Object.keys(dependencies).map((name) => [name, pkg]),
  );
  const { deps } = run(t, {
    files: { 'package.json': { dependencies } },
    packages,
  });
  assert.deepEqual(deps(), dependencies);
});

test("uses npm's own age settings if they are stricter", (t) => {
  const versions = { '1.0.0': 90, '1.1.0': 12, '1.2.0': 5, '1.3.0': 1 };
  const pkg = { latest: '1.3.0', versions };
  const withNpmrc = (npmrc) =>
    run(t, {
      files: {
        'package.json': { dependencies: { pkg: '^1.0.0' } },
        '.npmrc': npmrc,
      },
      packages: { pkg },
    }).deps().pkg;
  const tenDaysAgo = new Date(Date.now() - 10 * 864e5).toISOString();

  assert.equal(withNpmrc('min-release-age=10'), '^1.1.0');
  assert.equal(withNpmrc(`before=${tenDaysAgo}`), '^1.1.0');
  assert.equal(withNpmrc('min-release-age=0'), '^1.2.0');
});

test('works in npm workspaces, with the settings of the root folder', (t) => {
  const { status, deps, output } = run(t, {
    files: {
      'package.json': { workspaces: ['packages/*'] },
      'packages/a/package.json': {
        name: 'a',
        version: '1.0.0',
        dependencies: { pkg: '^1.0.0' },
      },
      '.npmrc': 'min-release-age=10',
    },
    packages: {
      pkg: {
        latest: '1.2.0',
        versions: { '1.0.0': 90, '1.1.0': 12, '1.2.0': 5 },
      },
    },
  });
  assert.equal(status, 0, output);
  assert.equal(deps('packages/a/package.json').pkg, '^1.1.0');
});

test('works without npm if it does not have to install', (t) => {
  const { status, deps, output } = run(t, {
    files: { 'package.json': { dependencies: { pkg: '^1.0.0' } } },
    packages: {
      pkg: {
        latest: '1.2.0',
        versions: { '1.0.0': 90, '1.1.0': 12, '1.2.0': 1 },
      },
    },
    env: (dir) => ({ PATH: dir }),
  });
  assert.equal(status, 0, output);
  assert.match(output, /Failed to read npm's age settings/);
  assert.equal(deps().pkg, '^1.1.0');
});

// Run with a fake npm that logs its arguments, and return the options it got
const installOptions = (t, { version, before, minReleaseAge, args = [] }) => {
  const { read } = run(t, {
    files: {
      'package.json': {},
      'bin/npm': `#!/bin/sh
case "$1" in
  prefix) pwd ;;
  config) echo "before=${before}"; echo "min-release-age=${minReleaseAge}" ;;
  --version) echo "${version}" ;;
  *) echo "$@" >> npm.log ;;
esac`,
    },
    args: ['.', ...args],
    env: (dir) => ({ PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin` }),
  });
  const [install, auditFix] = read('npm.log').trim().split('\n');
  assert.ok(install.startsWith('install'), install);
  assert.equal(auditFix, install.replace('install', 'audit fix'));
  return install.replace('install', '').trim();
};
const unset = { before: 'null', minReleaseAge: 'null' };
const daysAgo = (days) => new Date(Date.now() - days * 864e5).toString();
const assertBefore = (option, days) => {
  const date = option.match(/^--before=(\S+)$/)?.[1];
  assert.equal(Math.round((Date.now() - Date.parse(date)) / 864e5), days);
};

test('gives npm install and npm audit fix the same limit', (t) => {
  const latest = { version: '11.19.0', ...unset };
  assert.equal(installOptions(t, latest), '--min-release-age=3');
  assert.equal(installOptions(t, { ...latest, args: ['--min-age=0'] }), '');
  assertBefore(installOptions(t, { version: '10.9.2', ...unset }), 3);
});

test("only overrides npm's own limit if it is looser", (t) => {
  // npm 11.10 to 11.13 show min-release-age as a before date
  const npm = { version: '11.12.1', minReleaseAge: 'null' };
  assert.equal(installOptions(t, { ...npm, before: daysAgo(7) }), '');
  assert.equal(
    installOptions(t, { ...npm, before: daysAgo(1) }),
    '--min-release-age=3',
  );

  // Older versions show min-release-age, but don't apply it
  const old = { version: '10.9.2', before: 'null', minReleaseAge: '7' };
  assertBefore(installOptions(t, old), 7);
});

test('rejects an invalid --min-age', (t) => {
  for (const age of ['abc', '-1']) {
    const files = { 'package.json': {} };
    const { status, output } = run(t, { files, args: [`--min-age=${age}`] });
    assert.equal(status, 1);
    assert.match(output, /Invalid --min-age value/);
  }
});
