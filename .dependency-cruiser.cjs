/**
 * Module boundaries for the modular monolith (spec §7.1, §7.3).
 * - A business module (apps/api/src/modules/<m>/) may use another module only through that module's index.ts.
 * - Platform code (apps/api/src/platform/) must not depend on business modules.
 * - Shared packages must not depend on apps.
 * - Front-end apps must not import API code; they use @enzi/contracts.
 */
module.exports = {
  forbidden: [
    {
      name: 'module-internals',
      severity: 'error',
      comment: 'Import another module only through its public index.ts',
      from: { path: '^apps/api/src/modules/([^/]+)/' },
      to: {
        path: '^apps/api/src/modules/([^/]+)/',
        pathNot: ['^apps/api/src/modules/$1/', '^apps/api/src/modules/[^/]+/index\\.ts$'],
      },
    },
    {
      name: 'platform-not-to-modules',
      severity: 'error',
      from: { path: '^apps/api/src/platform/' },
      to: { path: '^apps/api/src/modules/' },
    },
    { name: 'packages-not-to-apps', severity: 'error', from: { path: '^packages/' }, to: { path: '^apps/' } },
    {
      name: 'frontends-not-to-api',
      severity: 'error',
      from: { path: '^apps/(backoffice|store|field|storefront)/' },
      to: { path: '^apps/api/' },
    },
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|coverage)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.base.json' },
  },
};
