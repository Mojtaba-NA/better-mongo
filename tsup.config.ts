import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/mongoose.ts'],
    format: ['esm', 'cjs'],
    dts: false,
    sourcemap: true,
    clean: false,
    external: ['bson', 'mongodb', 'mongoose'],
  },
  {
    entry: [
      'src/mapper-server.ts',
      'src/agg-loader.ts',
      'src/agg-register.ts',
      'src/inline-project.ts',
      'src/inline-session.ts',
      'src/inline-cli.ts',
    ],
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    external: ['bson', 'mongodb', 'mongoose', 'typescript'],
  },
]);
