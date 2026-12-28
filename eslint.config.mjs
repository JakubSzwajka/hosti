import { createRequire } from "node:module";
import css from "@eslint/css";
import markdown from "@eslint/markdown";
import { repoRules } from "./scripts/rules/eslint-plugin.mjs";

const tsParser = createRequire(import.meta.resolve("eslint"))("@typescript-eslint/parser");
const typescript = { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } };
const appTokens = ["apps/web/src/app/_styles/hosti.css"];
const landingTokens = ["landing/styles/tokens.css"];

function allowedColors(...alphaFades) {
  // allowValues replaces the rule's defaults, so every list starts from them.
  return ["transparent", "currentcolor", "inherit", "initial", "unset", ...alphaFades];
}

function appAlphaFades() {
  return [
    // The dot grid: ink at 8% on the paper behind every page.
    "rgba(43, 49, 51, 0.08)",
    // DESIGN.md's preview scrim: ink fading from 0% to 24% under the label.
    "rgba(43, 49, 51, 0)",
    "rgba(43, 49, 51, 0.24)",
    // Card at 0%, so a live preview fades into the card below it.
    "rgba(248, 253, 255, 0)",
  ];
}

function standalonePages() {
  // The not-found page can't load the token stylesheet.
  return ["apps/web/src/server/serving/respond.ts"];
}

function inlineStyleTokens() {
  // landing/index.html sets each chart bar's height in a style attribute.
  return ["--bar"];
}

function landingAlphaFades() {
  return [
    // The dot grid: ink at 8% on the paper behind the page.
    "rgba(43, 49, 51, 0.08)",
  ];
}

export default [
  {
    ignores: [
      "**/node_modules/**",
      "apps/web/.next/**",
      ".agent_sources/**",
      "apps/web/next-env.d.ts",
      ".pi/specs/**",
      "**/build/**",
      "**/dist/**",
      "**/coverage/**",
    ],
  },
  {
    files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: typescript,
    plugins: { repo: repoRules },
    rules: { "repo/comment-discipline": "error" },
  },
  {
    files: ["**/*.md"],
    plugins: { markdown, repo: repoRules },
    language: "markdown/gfm",
    languageOptions: { frontmatter: "yaml" },
    rules: { "repo/no-broken-relative-links": "error" },
  },
  {
    files: ["apps/web/src/app/_styles/**/*.css"],
    plugins: { css, repo: repoRules },
    language: "css/css",
    rules: {
      "repo/design-no-raw-color": [
        "error",
        { tokenFiles: appTokens, allowValues: allowedColors(...appAlphaFades()) },
      ],
      "repo/design-no-unknown-token": ["error", { tokenFiles: appTokens }],
      "repo/design-scale-value": [
        "error",
        [
          {
            property: "radius$",
            allowed: [
              "0",
              "2px",
              "3px",
              "4px",
              "5px",
              "6px",
              "8px",
              "10px",
              "12px",
              "999px",
              "50%",
            ],
          },
          { property: "^(box|text)-shadow$", allowed: ["none"] },
          { property: "^(transition|animation)", allowed: ["none"], requireVar: "--t" },
        ],
      ],
    },
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    languageOptions: typescript,
    plugins: { repo: repoRules },
    rules: { "repo/design-no-raw-color-literal": ["error", { allowIn: standalonePages() }] },
  },
  {
    files: ["landing/styles/**/*.css"],
    plugins: { css, repo: repoRules },
    language: "css/css",
    rules: {
      "repo/design-no-raw-color": [
        "error",
        { tokenFiles: landingTokens, allowValues: allowedColors(...landingAlphaFades()) },
      ],
      "repo/design-no-unknown-token": [
        "error",
        { tokenFiles: landingTokens, allow: inlineStyleTokens() },
      ],
    },
  },
];
