// Loaded before the CLI to replace the npm registry with the packages in MOCK_PACKAGES:
// { [name]: { latest, versions: { [version]: days since it was published } } }
const packages = JSON.parse(process.env.MOCK_PACKAGES);
const daysAgo = (days) => new Date(Date.now() - days * 864e5).toISOString();

globalThis.fetch = async (url) => {
  const name = url.replace('https://registry.npmjs.org/', '');
  const pkg = packages[name];
  if (!pkg) return { ok: false, status: 404 };

  const entries = Object.entries(pkg.versions);
  const metadata = {
    'dist-tags': { latest: pkg.latest },
    time: Object.fromEntries(entries.map(([v, days]) => [v, daysAgo(days)])),
    versions: Object.fromEntries(
      entries.map(([v]) => [v, { deprecated: pkg.deprecated?.[v] }]),
    ),
  };
  return { ok: true, json: async () => metadata };
};
