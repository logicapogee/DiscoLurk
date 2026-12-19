// Loads push-all-in-one lazily via CommonJS so both Node/Vitest and esbuild's CJS bundles resolve
// `exports["."].require` (`dist/index.cjs`). Its ESM build calls `createRequire(import.meta.url)`,
// which evaluates to `createRequire(undefined)` once esbuild bundles to `format: 'cjs'`, and lazy
// loading keeps CLI commands that never notify from loading nodemailer/axios at startup.
exports.loadPushAllInOne = function loadPushAllInOne() {
  return require('push-all-in-one').PushAllInOne;
};
