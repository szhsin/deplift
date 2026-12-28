import { defineConfig } from 'rolldown';

export default defineConfig({
  platform: 'node',
  external: ['fast-glob', 'semver', 'yargs', 'yargs/helpers'],
  transform: {
    target: ['node20.19'], // The oldest version that yargs supports
  },
  input: 'src/index.ts',
  output: [
    {
      dir: 'dist/cjs',
      format: 'cjs',
      entryFileNames: '[name].cjs',
    },
    {
      dir: 'dist/esm',
      format: 'es',
      entryFileNames: '[name].mjs',
    },
  ],
});
