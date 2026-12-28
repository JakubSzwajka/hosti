#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Jakub Szwajka

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { languageFor } from "./non-js-comment-syntax.mjs";
import { checkNonJsComments } from "./non-js-comments.mjs";

const isPlainFile = (file) => {
  let current = "";
  let info;
  for (const part of file.split("/")) {
    current = path.join(current, part);
    info = lstatSync(current, { throwIfNoEntry: false });
    if (info === undefined || info.isSymbolicLink()) return false;
  }
  return info.isFile();
};

export const commentFiles = () => {
  const listed = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return [...new Set(listed.split("\0").filter(Boolean))].filter(
    (file) => languageFor(file) && isPlainFile(file),
  );
};

if (import.meta.main) {
  const files = commentFiles();
  const found = files.flatMap((file) => checkNonJsComments(file, readFileSync(file, "utf8")));
  for (const { file, line, message } of found) console.error(`${file}:${line}: ${message}`);
  if (found.length > 0) process.exitCode = 1;
  else console.log(`comments: ${files.length} file(s) checked`);
}
