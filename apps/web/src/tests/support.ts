import { describeSharing, pruneRevisions as pruneRevisionsEffect } from "@hosti/bundles";
import { ALL_SCOPES, type AgentConnectionRequest, CATALOG_UPLOAD } from "@hosti/identity";
import type { PushScope } from "@hosti/shared";
import { PREVIEW_TOKEN_TTL_MS } from "@hosti/serving";
import { PRIVATE_CHANNEL_HEADER, PRIVATE_CHANNEL_SECRET } from "@/app/_http/private-channel";
import { HOST_BUNDLES, parseHostBundles } from "../../scripts/host-bundles.mjs";
import { bundlesDir, keepRevisions } from "@/server/config";
import { signingSecret } from "@/server/auth/config";
import {
  runBundlesPromise,
  runCatalogSync,
  runIdentityPromise,
  runIdentitySync,
  runServingSync,
  runStorageSync,
} from "@/server/runtime";

export { CATALOG_UPLOAD, PREVIEW_TOKEN_TTL_MS, describeSharing };

const TEST_PRIVATE_CHANNEL_SECRET = "test-private-channel-secret-0123456789abcdef";

export function privateRequest(url: string, init: RequestInit = {}): Request {
  Reflect.set(globalThis, PRIVATE_CHANNEL_SECRET, TEST_PRIVATE_CHANNEL_SECRET);
  const headers = new Headers(init.headers);
  headers.set(PRIVATE_CHANNEL_HEADER, TEST_PRIVATE_CHANNEL_SECRET);
  return new Request(url, { ...init, headers });
}

export function publishBundleHosts(value: string | null): {
  hosts: Map<string, string>;
  error: string | null;
} {
  // The preload publishes the parsed map once per process; tests publish it the same way.
  Reflect.deleteProperty(globalThis, HOST_BUNDLES);
  const parsed = parseHostBundles(value, process.env.HOSTI_PUBLIC_URL);
  if (parsed.hosts.size > 0) Reflect.set(globalThis, HOST_BUNDLES, parsed.hosts);
  return parsed;
}

export function restartCatalog(detachedDataDir: string): void {
  runCatalogSync((catalog) => catalog.setDataDir(detachedDataDir));
}

export const SESSION_COOKIE = "hosti_admin";

export function signSession(
  secret: string,
  options: { now?: number; maxAgeSeconds?: number } = {},
): string {
  return runIdentitySync((identity) => identity.signSession(secret, options));
}

export function verifySession(secret: string, value: string | undefined | null, now?: number) {
  return runIdentitySync((identity) => identity.verifySession(secret, value, now));
}

export function mutationToken(
  secret: string,
  session: NonNullable<ReturnType<typeof verifySession>>,
) {
  return runIdentitySync((identity) => identity.mutationToken(secret, session));
}

export function checkMutationToken(
  secret: string,
  session: NonNullable<ReturnType<typeof verifySession>>,
  supplied: string | null | undefined,
): boolean {
  return runIdentitySync((identity) => identity.checkMutationToken(secret, session, supplied));
}

export function constantTimeEquals(left: string, right: string): boolean {
  return runIdentitySync((identity) => identity.constantTimeEquals(left, right));
}

export function createPushToken(name: string, scopes: readonly PushScope[] = ALL_SCOPES) {
  return runIdentitySync((identity) => identity.createPushToken(name, scopes));
}

export function listPushTokens() {
  return runIdentitySync((identity) => identity.listPushTokens);
}

export function deletePushToken(id: number): boolean {
  return runIdentitySync((identity) => identity.deletePushToken(id));
}

export function hashToken(secret: string): string {
  return runIdentitySync((identity) => identity.hashToken(secret));
}

export function readTokenName(value: unknown): string {
  return runIdentitySync((identity) => identity.readTokenName(value));
}

export function createAgentConnection(request: AgentConnectionRequest, now?: number) {
  return runIdentitySync((identity) => identity.createAgentConnection(request, now));
}

export function showAgentConnection(id: string, now?: number) {
  return runIdentitySync((identity) => identity.showAgentConnection(id, now));
}

export function hashPin(pin: string): Promise<string> {
  return runIdentityPromise((identity) => identity.hashPin(pin));
}

export function hashOwnerPassword(password: string): Promise<string> {
  return runIdentityPromise((identity) => identity.hashOwnerPassword(password));
}

export function verifyOwnerPassword(password: string, hash: string): Promise<boolean> {
  return runIdentityPromise((identity) => identity.verifyOwnerPassword(password, hash));
}

export function verifyPin(pin: string, stored: string): Promise<boolean> {
  return runIdentityPromise((identity) => identity.verifyPin(pin, stored));
}

export function findBundle(slug: string) {
  return runCatalogSync((catalog) => catalog.findBundle(slug));
}

export function createBundle(input: {
  slug: string;
  title?: string | null;
  collection?: string | null;
}) {
  return runCatalogSync((catalog) => catalog.createBundle(input));
}

export function recordRevision(input: {
  bundleId: number;
  seq: number;
  byteSize: number;
  fileCount: number;
  pushedBy: string;
}) {
  return runCatalogSync((catalog) => catalog.recordRevision(input));
}

export function listRevisions(bundleId: number) {
  return runCatalogSync((catalog) => catalog.listRevisions(bundleId));
}

export function listCatalog() {
  return runCatalogSync((catalog) => catalog.listCatalog);
}

export function listCollections() {
  return runCatalogSync((catalog) => catalog.listCollections);
}

export function db() {
  return runCatalogSync((catalog) => catalog.database);
}

export function bundleDir(bundleSlug: string): string {
  return runStorageSync((storage) => storage.bundleDir(bundlesDir(), bundleSlug));
}

export function pruneRevisions(bundleSlug: string, keep: number = keepRevisions()) {
  return runBundlesPromise(pruneRevisionsEffect({ bundleSlug, bundlesRoot: bundlesDir(), keep }));
}

export function unlockCookieName(shareSlug: string): string {
  return runServingSync((serving) => serving.unlockCookieName(shareSlug));
}

export function signUnlock(
  secret: string,
  shareSlug: string,
  binding: { bundleId: number; pinHash: string },
  options: { now?: number; maxAgeSeconds?: number } = {},
): string {
  return runServingSync((serving) => serving.signUnlock(secret, shareSlug, binding, options));
}

export function verifyUnlock(
  secret: string,
  shareSlug: string,
  binding: { bundleId: number; pinHash: string },
  value: string | null | undefined,
  now?: number,
): boolean {
  return runServingSync((serving) => serving.verifyUnlock(secret, shareSlug, binding, value, now));
}

export function signPreviewToken(secret: string, bundleSlug: string, now?: number): string {
  return runServingSync((serving) => serving.signPreviewToken(secret, bundleSlug, now));
}

export function previewGrant(bundleSlug: string, now?: number) {
  return runServingSync((serving) => serving.previewGrant(bundleSlug, signingSecret(), now));
}

export function previewUrl(bundleSlug: string): string {
  return runServingSync((serving) => serving.previewUrl(bundleSlug, signingSecret()));
}
