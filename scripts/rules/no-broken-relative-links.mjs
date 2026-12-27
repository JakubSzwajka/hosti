// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Jakub Szwajka

import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;

const REPO_LOCAL_GIT_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
];

export const relativeLinkPath = (target) => {
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return null;
  if (SCHEME.test(trimmed) || trimmed.includes("{")) return null;
  const bare = trimmed.split("#")[0].split("?")[0];
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
};

export const resolveLink = (fromFile, linkedPath) => {
  const joined = linkedPath.startsWith("/")
    ? linkedPath.slice(1)
    : path.posix.join(path.posix.dirname(fromFile), linkedPath);
  const normalized = path.posix.normalize(joined || ".").replace(/\/+$/u, "");
  const resolved = normalized === "." ? "" : normalized;
  return resolved === ".." || resolved.startsWith("../") ? null : resolved;
};

const git = (args, cwd) => {
  // Hooks export GIT_DIR and friends, which would pin git to the hook's repository and cwd.
  const env = { ...process.env };
  for (const name of REPO_LOCAL_GIT_ENV) delete env[name];
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
};

const nullSeparated = (output) => output.split("\0").filter(Boolean);

const repositoryOf = (directory) => {
  try {
    return realpathSync(path.resolve(git(["rev-parse", "--show-toplevel"], directory).trim()));
  } catch {
    return null;
  }
};

const eligibleFiles = (root) => {
  const files = new Set(
    nullSeparated(git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], root)),
  );
  const ignored = git(["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"], root);
  for (const file of nullSeparated(ignored)) files.delete(file);
  return files;
};

const existsWithExactCase = (root, relativePath) => {
  let directory = root;
  for (const segment of relativePath ? relativePath.split("/") : []) {
    try {
      if (!readdirSync(directory).includes(segment)) return false;
    } catch {
      return false;
    }
    directory = path.join(directory, segment);
  }
  return true;
};

const insideRoot = (root, absolute) => {
  const relative = path.relative(root, absolute);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

const toPosix = (relativePath) => relativePath.split(path.sep).join("/");

const linkable = (root, files, relativePath, seen = new Set()) => {
  if (seen.has(relativePath) || !files.has(relativePath)) return false;
  seen.add(relativePath);
  if (!existsWithExactCase(root, relativePath)) return false;
  try {
    const absolute = path.resolve(root, relativePath);
    const canonical = realpathSync.native(absolute);
    if (!insideRoot(root, canonical) || !statSync(absolute).isFile()) return false;
    if (!files.has(toPosix(path.relative(root, canonical)))) return false;
    const parts = relativePath.split("/");
    let current = root;
    for (const [index, segment] of parts.entries()) {
      current = path.join(current, segment);
      if (!lstatSync(current).isSymbolicLink()) continue;
      // Follow each link hop on disk: `alias/..` in its text can cross a real boundary.
      const target = path.resolve(
        path.dirname(current),
        readlinkSync(current),
        ...parts.slice(index + 1),
      );
      if (!insideRoot(root, target)) return false;
      return linkable(root, files, toPosix(path.relative(root, target)), seen);
    }
    return true;
  } catch {
    return false;
  }
};

export const noBrokenRelativeLinksRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require relative Markdown links, images, and definitions to name existing tracked or non-ignored untracked files inside the repository.",
    },
    messages: { broken: 'Broken relative link "{{target}}": no eligible file at that path.' },
    schema: [],
  },

  create(context) {
    const filename = path.resolve(context.cwd, context.physicalFilename ?? context.filename);
    const directory = realpathSync(path.dirname(filename));
    let repository;

    const check = (node) => {
      const linked = relativeLinkPath(node.url ?? "");
      if (linked === null) return;
      if (repository === undefined) {
        const root = repositoryOf(directory);
        repository =
          root === null
            ? null
            : {
                root,
                files: eligibleFiles(root),
                fromFile: toPosix(
                  path.relative(root, path.join(directory, path.basename(filename))),
                ),
              };
      }
      if (repository === null) return;
      const resolved = resolveLink(repository.fromFile, linked);
      if (resolved !== null && linkable(repository.root, repository.files, resolved)) return;
      context.report({ loc: node.position, messageId: "broken", data: { target: node.url } });
    };

    return { link: check, image: check, definition: check };
  },
};
