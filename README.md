# deplift

> CLI to update deps in monorepos

[![NPM](https://img.shields.io/npm/v/deplift.svg)](https://www.npmjs.com/package/deplift)

## Install

```bash
npm install -D deplift
```

## Usage

```bash
npx deplift

Positionals:
  pkgPath  Path to package.json                                   [string]

Options:
      --major    Set major version caps: dep=version pairs
                                                     [array] [default: []]
      --min-age  Skip versions published less than this many days ago
                                                       [number] [default: 3]
  -d, --dry-run  Run without making changes     [boolean] [default: false]
      --install  Run npm install                 [boolean] [default: true]
  -v, --version  Show version number                             [boolean]
  -h, --help     Show help
```

If npm's own [`min-release-age`](https://docs.npmjs.com/cli/using-npm/config#min-release-age) or [`before`](https://docs.npmjs.com/cli/using-npm/config#before) setting is stricter than `--min-age`, it is used instead.

Only simple versions are updated, such as `1.2.3`, `^1.2.3`, `~1.2.3` and `1.x`. Everything else is left alone, including ranges such as `>=1.0.0` or `^1.0.0 || ^2.0.0`, `file:`, `npm:`, `workspace:` and GitHub dependencies, tags and `*`.
