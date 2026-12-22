const path = require("node:path");
const { layout } = require("@house-rules/rules/dependency-cruiser");

const CLI_ROOT = "^apps/cli(?:/|$)";
const CLI_SOURCE_ROOT = "^apps/cli/src(?:/|$)";
const CLI_ENTRY = "^apps/cli/src/index[.][cm]?[jt]sx?$";
const CLI_DELIVERY_ROOT = "^apps/cli/src/delivery(?:/|$)";
const APP_DELIVERY_ROOT = "^apps/[^/]+/src/app(?:/|$)";
const APP_SERVER_ROOT = "^apps/[^/]+/src/server(?:/|$)";
const APP_USE_CASES_ROOT = "^apps/[^/]+/src/use-cases(?:/|$)";
const WEB_NEXT_ENV_DECLARATION = "^apps/web/next-env[.]d[.]ts$";
const WEB_DELIVERY_ROOT = "^apps/web/src/app(?:/|$)";
const WEB_SERVER_ROOT = "^apps/web/src/server(?:/|$)";
const WEB_DELIVERY_SERVER_GLUE =
  "^apps/web/src/server/(?:api-responses[.]ts|config[.]ts|errors[.]ts|runtime[.]ts|auth/(?:admin|cookie)[.]ts|serving/)";
const WEB_RUN_USE_CASE = "^apps/web/src/app/_http/run-use-case[.]ts$";
const WEB_SERVER_RUNTIME = "^apps/web/src/server/runtime[.]ts$";
const WEB_TEST_SERVER_ALLOWLIST =
  "^apps/web/src/server/(?:runtime[.]ts|config[.]ts|auth/(?:config|cookie)[.]ts)$";
const WEB_DOMAIN_ADAPTERS =
  "^apps/web/src/server/(?:catalog[.]ts|db(?:/|$)|storage(?:/|$)|sharing[.]ts|push[.]ts|retention[.]ts|remove-bundle[.]ts|push-tokens[.]ts|share-pin[.]ts|minted-secret[.]ts|auth/(?:session|rate-limit)[.]ts)$";
const TEST_PATH = "(?:^|/)(?:tests?|__tests__)(?:/|$)|[.](?:test|spec)[.][^/]+$";
const PACKAGE_PRIVATE_MODULES = [
  "bundles/src/bundles-error/bundles-error-mapping.ts",
  "catalog/src/catalog-error/catalog-errors.ts",
  "catalog/src/catalog/catalog-helpers.ts",
  "catalog/src/catalog/catalog-read-operations.ts",
  "catalog/src/catalog/catalog-write-operations.ts",
  "catalog/src/database/open-database.ts",
  "catalog/src/writer/writer-control.ts",
  "catalog/src/writer/writer-core.ts",
  "catalog/src/writer/writer-fence.ts",
  "catalog/src/writer/writer-lease.ts",
  "identity/src/share-pin/share-pin.ts",
  "serving/src/access/content-type.ts",
  "serving/src/access/decisions.ts",
  "serving/src/access/resolve.ts",
  "serving/src/pages/html-tags.ts",
  "serving/src/preview/preview-token.ts",
  "serving/src/unlock/unlock.ts",
  "storage/src/archive/archive-stream.ts",
  "storage/src/archive/entry-path.ts",
  "storage/src/archive/revision-sink.ts",
  "storage/src/archive/unpack.ts",
  "storage/src/archive/unzip.ts",
  "storage/src/revisions/paths.ts",
  "storage/src/revisions/revisions.ts",
  "storage/src/transfers/transfer-record.ts",
  "storage/src/transfers/transfer-staging.ts",
  "storage/src/transfers/upload-session.ts",
];
const PACKAGE_PRIVATE_MODULE = `^packages/(?:${PACKAGE_PRIVATE_MODULES.map((file) => file.replaceAll(".", "[.]")).join("|")})$`;

const HOSTI_LAYER_RULES = [
  {
    name: "delivery-does-not-import-server",
    severity: "error",
    comment:
      "Delivery imports only the web server glue named in AGENTS.md; every other server edge stays banned.",
    from: { path: [APP_DELIVERY_ROOT, CLI_DELIVERY_ROOT] },
    to: { path: APP_SERVER_ROOT, pathNot: WEB_DELIVERY_SERVER_GLUE },
  },
  {
    name: "server-does-not-import-delivery",
    severity: "error",
    comment: "App server modules do not import web src/app or CLI src/delivery code.",
    from: { path: APP_SERVER_ROOT },
    to: { path: [APP_DELIVERY_ROOT, CLI_DELIVERY_ROOT] },
  },
  {
    name: "use-cases-do-not-import-outer-layers",
    severity: "error",
    comment: "Use-cases do not import delivery or server modules.",
    from: { path: APP_USE_CASES_ROOT },
    to: { path: [APP_DELIVERY_ROOT, APP_SERVER_ROOT, CLI_DELIVERY_ROOT] },
  },
  {
    name: "app-code-in-layers",
    severity: "error",
    comment:
      "App code under src/ sits in app, delivery (CLI), server or use-cases, or is the src/index.ts entry.",
    from: {},
    module: {
      path: "^apps/[^/]+/src/",
      pathNot: [
        "^apps/[^/]+/src/(?:app|server|use-cases)/",
        "^apps/[^/]+/src/(?:index[.]ts)$",
        TEST_PATH,
        "^apps/cli/src/delivery/",
      ],
      numberOfDependentsLessThan: 100,
    },
  },
  {
    name: "use-cases-do-not-import-use-cases",
    severity: "error",
    comment: "A use-case does not import another use-case.",
    from: { path: "^(apps/[^/]+/src/use-cases/[^/]+)", pathNot: TEST_PATH },
    to: { path: "^apps/[^/]+/src/use-cases/[^/]+", pathNot: ["^$1(?:/|$)", TEST_PATH] },
  },
];

const HOSTI_RULES = [
  {
    name: "delivery-runtime-only-from-run-use-case",
    severity: "error",
    comment:
      "Only run-use-case.ts may import runtime.ts; routes and pages call use-cases through it.",
    from: { path: WEB_DELIVERY_ROOT, pathNot: WEB_RUN_USE_CASE },
    to: { path: WEB_SERVER_RUNTIME },
  },
  {
    name: "delivery-reaches-domain-through-use-cases",
    severity: "error",
    comment: "Delivery must call web use-cases instead of server domain adapters.",
    from: { path: WEB_DELIVERY_ROOT },
    to: { path: WEB_DOMAIN_ADAPTERS },
  },
  {
    name: "web-tests-import-only-server-test-glue",
    severity: "error",
    comment:
      "Web tests seed through src/tests/support.ts and may import only the explicit server glue allowlist.",
    from: { path: "^apps/web/src/tests(?:/|$)" },
    to: { path: WEB_SERVER_ROOT, pathNot: WEB_TEST_SERVER_ALLOWLIST },
  },
  {
    name: "tests-do-not-import-package-internals",
    severity: "error",
    comment:
      "Tests reach package-private modules only through the package entry; tests/package-private-modules.test.mjs keeps the list complete.",
    from: { path: TEST_PATH },
    to: { path: PACKAGE_PRIVATE_MODULE },
  },
  {
    name: "cli-public-entry-only",
    severity: "error",
    comment: "Code outside @hosti/cli must import its public entry, not its implementation.",
    from: { pathNot: CLI_ROOT },
    to: { path: CLI_SOURCE_ROOT, pathNot: CLI_ENTRY },
  },
  {
    name: "cli-entry-follows-package-exports",
    severity: "error",
    comment: "@hosti/cli has no package export; non-local imports may not resolve to its entry.",
    from: { pathNot: CLI_ROOT },
    to: { path: CLI_ENTRY, dependencyTypesNot: ["local"] },
  },
];

function houseRule(config, name) {
  const found = config.forbidden.find((rule) => rule.name === name);
  if (found === undefined) throw new Error(`house-rules layout() has no rule named ${name}`);
  return found;
}

function hostiLayout() {
  const config = layout({ scope: "@hosti/", host: "next", testsDir: "tests" });

  // Scripts and configs outside src/ must not import tests either.
  houseRule(config, "production-does-not-import-tests").from = { pathNot: TEST_PATH };

  // next-env.d.ts references generated .next types that are excluded from the cruise.
  houseRule(config, "no-unresolved-imports").from = { pathNot: WEB_NEXT_ENV_DECLARATION };

  config.forbidden.push(...HOSTI_LAYER_RULES, ...HOSTI_RULES);

  const { enhancedResolveOptions } = config.options;
  config.options = {
    ...config.options,
    baseDir: __dirname,
    tsConfig: { fileName: path.join(__dirname, "apps/web/tsconfig.json") },
    enhancedResolveOptions: {
      ...enhancedResolveOptions,
      // `types` first resolves @hosti/catalog/schema to its public entry, as its exports map declares.
      conditionNames: ["types", ...enhancedResolveOptions.conditionNames],
    },
  };
  return config;
}

module.exports = hostiLayout();
