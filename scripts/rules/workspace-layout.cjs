// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Jakub Szwajka

const TEST_PATH = "(?:^|/)(?:tests?|__tests__)(?:/|$)|[.](?:test|spec)[.][^/]+$";

const WORKSPACE_RULES = [
  {
    name: "no-cycles",
    severity: "error",
    comment: "No import cycles.",
    from: {},
    to: { circular: true },
  },
  {
    name: "packages-do-not-import-apps",
    severity: "error",
    comment: "A package never imports an app.",
    from: { path: "^packages/" },
    to: { path: "^apps/" },
  },
  {
    name: "apps-do-not-import-other-apps",
    severity: "error",
    comment: "An app never imports another app.",
    from: { path: "^(apps/[^/]+)/" },
    to: { path: "^apps/", pathNot: "^$1/" },
  },
  {
    name: "packages-imported-by-name",
    severity: "error",
    comment: "Another package is imported by its name, never by a relative path.",
    from: { path: "^((?:apps|packages)/[^/]+)/" },
    to: { path: "^packages/", pathNot: "^$1/", dependencyTypes: ["local"] },
  },
  {
    name: "packages-public-entry-only",
    severity: "error",
    comment: "Another package is reached only through its src/index.ts.",
    from: { path: "^((?:apps|packages)/[^/]+)/" },
    to: { path: "^packages/[^/]+/(?!src/index[.]ts$)", pathNot: "^$1/" },
  },
  {
    name: "no-unresolved-deep-package-imports",
    severity: "error",
    comment: "No deep import into a workspace package.",
    from: {},
    to: { path: "^@hosti/[^/]+/.+", couldNotResolve: true },
  },
  {
    name: "production-does-not-import-tests",
    severity: "error",
    comment: "Production code never imports tests.",
    from: { pathNot: TEST_PATH },
    to: { path: TEST_PATH },
  },
  {
    name: "tests-live-in-tests-dir",
    severity: "error",
    comment: "A test file sits in a tests/ folder under src/.",
    module: {
      path: "^(?:apps|packages)/[^/]+/.*[.](?:test|spec)[.][^/]+$",
      pathNot: "^(?:apps|packages)/[^/]+/src/(?:tests|.*/tests)/[^/]+[.](?:test|spec)[.][^/]+$",
      numberOfDependentsLessThan: 100,
    },
    from: {},
  },
  {
    name: "tests-do-not-import-internals",
    severity: "error",
    comment: "Tests never import a package's internal/ folder.",
    from: { path: TEST_PATH },
    to: { path: "^packages/[^/]+/src/internal(?:/|$)" },
  },
  {
    name: "no-unresolved-imports",
    severity: "error",
    comment: "Every import resolves.",
    from: { pathNot: "^apps/web/next-env[.]d[.]ts$" },
    to: { couldNotResolve: true },
  },
  {
    name: "no-ownerless-files",
    severity: "error",
    comment: "No utils, helpers, misc, types or similar ownerless files or folders.",
    module: {
      path: [
        "^(?:apps|packages)/(?:.*/)?(?:utils|helpers|misc)(?:[.][^/]*)?(?:/|$)",
        "^packages/[^/]+/(?:.*/)?(?:[tT][yY][pP][eE][sS]|[mM][oO][dD][eE][lL][sS]|[sS][cC][hH][eE][mM][aA][sS]|[dD][rR][aA][fF][tT][sS]|[eE][rR][rR][oO][rR][sS]|[vV][aA][lL][iI][dD][aA][tT][eE]|[vV][aA][lL][iI][dD][aA][tT][iI][oO][nN]|[cC][oO][nN][sS][tT][aA][nN][tT][sS]|[iI][nN][tT][eE][rR][fF][aA][cC][eE][sS]|[iI][nN][tT][eE][rR][nN][aA][lL])(?:[.][^/]*)?(?:/|$)",
      ],
      numberOfDependentsLessThan: 100,
    },
    from: {},
  },
  {
    name: "package-root-files",
    severity: "error",
    comment: "Only index.ts sits at a package src root.",
    module: {
      path: "^packages/[^/]+/src/[^/]+$",
      pathNot: ["^packages/[^/]+/src/(?:index[.]ts)$", TEST_PATH],
      numberOfDependentsLessThan: 100,
    },
    from: {},
  },
  {
    name: "domain-does-not-import-adapters",
    severity: "error",
    comment:
      "Only src/index.ts and adapter code import a package's adapters. Its tests may use adapters/tests support.",
    from: {
      path: "^(packages/[^/]+)/src/",
      pathNot: ["^packages/[^/]+/src/adapters(?:/|$)", "^packages/[^/]+/src/index[.]ts$"],
    },
    to: { path: "^$1/src/adapters(?:/|$)", pathNot: "^$1/src/adapters/tests(?:/|$)" },
  },
  {
    name: "domain-does-not-import-adapters",
    severity: "error",
    comment:
      "Only src/index.ts and adapter code import a package's adapters. Its tests may use adapters/tests support.",
    from: {
      path: "^(packages/[^/]+)/src/",
      pathNot: [
        "^packages/[^/]+/src/adapters(?:/|$)",
        "^packages/[^/]+/src/index[.]ts$",
        TEST_PATH,
      ],
    },
    to: { path: "^$1/src/adapters/tests(?:/|$)" },
  },
  {
    name: "subjects-do-not-import-package-root",
    severity: "error",
    comment: "A subject reaches another subject directly, never through its own index.ts.",
    from: {
      path: "^(packages/[^/]+)/src/[^/]+/",
      pathNot: [
        "^packages/[^/]+/src/adapters(?:/|$)",
        "^packages/[^/]+/src/(?:tests?|__tests__)(?:/|$)",
        TEST_PATH,
      ],
    },
    to: { path: "^$1/src/index[.]ts$" },
  },
  {
    name: "adapter-imports-only-in-adapters",
    severity: "error",
    comment: "SQL and platform packages are imported only under src/adapters/.",
    from: { path: "^packages/[^/]+/src/", pathNot: ["^packages/[^/]+/src/adapters(?:/|$)"] },
    to: {
      path: [
        "(?:^|/)node_modules/effect/(?:[^/]+/|)unstable/sql(?:[/.]|$)",
        "(?:^|/)node_modules/effect/(?:[^/]+/|)sql(?:[/.]|$)",
        "(?:^|/)node_modules/@effect/sql-[^/]*/",
        "(?:^|/)node_modules/@effect/platform-[^/]*/",
      ],
    },
  },
];

module.exports = { TEST_PATH, WORKSPACE_RULES };
