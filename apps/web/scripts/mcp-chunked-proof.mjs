import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { create, extract } from "tar";
import { check, setupProof } from "./mcp-proof-runtime.mjs";

const MiB = 1024 * 1024;
const partBytes = 64 * MiB;
const proof = await setupProof();
const hashes = new Map();
async function hash(source) {
  const digest = createHash("sha256");
  for await (const chunk of source) digest.update(chunk);
  return digest.digest("hex");
}
try {
  const source = path.join(proof.root, "large-source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "index.html"), "<!doctype html><h1>Chunked proof</h1>");
  for (const name of ["one.mp4", "two.mp4", "three.mp4"]) {
    const file = await fs.open(path.join(source, name), "wx");
    try {
      for (let i = 0; i < 36; i++) await file.write(randomBytes(MiB));
    } finally {
      await file.close();
    }
  }
  for (const name of await fs.readdir(source)) {
    hashes.set(name, await hash(createReadStream(path.join(source, name))));
  }
  const archive = path.join(proof.root, "large.tar.gz");
  await create({ file: archive, cwd: source, gzip: true, portable: true }, ["."]);
  const total = (await fs.stat(archive)).size;
  check(total > 100 * MiB, "incompressible archive exceeds 100 MiB");
  console.log(`PASS fixture: ${total} compressed bytes, three random 36 MiB files`);
  const parts = [];
  for (let start = 0; start < total; start += partBytes) {
    const end = Math.min(start + partBytes, total) - 1;
    const file = path.join(proof.root, `part-${start}`);
    await pipeline(createReadStream(archive, { start, end }), createWriteStream(file));
    parts.push({ start, end, file });
  }
  await proof.start();
  await proof.initialize();
  const grant = await proof.call("push", { slug: "chunked-proof" });
  const put = (part, size = total) =>
    proof.curl(grant.url, "PUT", part.file, undefined, {
      "Content-Range": `bytes ${part.start}-${part.end}/${size}`,
    });
  const first = await put(parts[0]);
  check(first.status === 202 && JSON.parse(first.body).received === partBytes, "first offset");
  const id = new URL(grant.url).pathname.split("/").pop();
  const staging = path.join(proof.root, "data", "mcp-transfers", `${id}.part`);
  check(((await fs.stat(staging)).mode & 0o777) === 0o600, "private staging mode");
  await proof.stop();
  await proof.start();
  await proof.initialize();
  const replay = await put(parts[0]);
  check(replay.status === 409 && JSON.parse(replay.body).received === partBytes, "restart offset");
  check((await put(parts[1], total + 1)).status === 409, "changed total refused");
  const final = await put(parts[1]);
  check(final.status === 201 && JSON.parse(final.body).revision === 1, "final revision");
  const shown = await proof.call("get_bundle", { slug: "chunked-proof" });
  check(
    shown.bundle.sharing.mode === "private" && shown.revisions.length === 1,
    "one private revision",
  );
  check((await put(parts[1])).status === 409, "final grant consumed");
  check(!(await fs.readdir(path.dirname(staging))).includes(`${id}.part`), "staging removed");
  console.log(
    "PASS curl PUT: 64 MiB part 202; restart; offset/total conflicts 409; final 201; replay 409",
  );
  console.log("PASS one private revision; mode-0600 staging removed after completion");
  const download = await proof.call("get_download_link", { slug: "chunked-proof" });
  const downloaded = path.join(proof.root, "download.tar.gz");
  check((await proof.curl(download.url, "GET", undefined, downloaded)).status === 200, "download");
  const destination = path.join(proof.root, "downloaded");
  await fs.mkdir(destination);
  await extract({ file: downloaded, cwd: destination });
  for (const [name, expected] of hashes) {
    check(
      (await hash(createReadStream(path.join(destination, name)))) === expected,
      `download ${name}`,
    );
  }
  console.log("PASS private capability download: all four SHA256 hashes match");
  const shared = await proof.call("set_sharing", { slug: "chunked-proof", mode: "link" });
  for (const [name, expected] of hashes) {
    const response = await fetch(new URL(name, shared.shareUrl));
    check(response.status === 200 && (await hash(response.body)) === expected, `served ${name}`);
  }
  const range = await fetch(new URL("one.mp4", shared.shareUrl), {
    headers: { Range: "bytes=100-199" },
  });
  check(
    range.status === 206 && range.headers.get("content-range") === `bytes 100-199/${36 * MiB}`,
    "range",
  );
  const file = await fs.open(path.join(source, "one.mp4"), "r");
  const bytes = Buffer.alloc(100);
  try {
    await file.read(bytes, 0, 100, 100);
  } finally {
    await file.close();
  }
  check(bytes.equals(Buffer.from(await range.arrayBuffer())), "range bytes");
  await proof.call("set_sharing", { slug: "chunked-proof", mode: "private" });
  console.log(
    "PASS temporary local link: all served hashes match; correct 206 bytes 100-199; restored private",
  );
} finally {
  await proof.cleanup();
  console.log("PASS cleanup: stopped isolated Next/JWKS processes and removed synthetic data");
}
console.log("GAP Cloudflare ingress and deployed OAuth are not tested; no production access");
