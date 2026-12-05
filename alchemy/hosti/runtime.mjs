const runtimeNames = [
  "HOSTI_SECRET",
  "HOSTI_PUBLIC_URL",
  "HOSTI_OWNER_PASSWORD_HASH",
  "CLERK_ISSUER",
  "HOSTI_OWNER_CLERK_USER_ID",
  "HOSTI_MCP_URL",
  "HOSTI_MCP_DELETE_CLIENT_IDS",
];

const required = (name, value) => {
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};

export const image = required("HOSTI_IMAGE", process.env.HOSTI_IMAGE);
export const nodeId = required("HOSTI_NODE_ID", process.env.HOSTI_NODE_ID);
export const envNames = runtimeNames;

export function runtimeEnvironment(value) {
  const parsed = JSON.parse(required("HOSTI_RUNTIME_ENV", value));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid HOSTI_RUNTIME_ENV");
  }
  const keys = Object.keys(parsed).sort();
  if (keys.join("\0") !== [...runtimeNames].sort().join("\0")) {
    throw new Error("Invalid HOSTI_RUNTIME_ENV");
  }
  return Object.fromEntries(
    runtimeNames.map((name) => {
      const item = parsed[name];
      if (typeof item !== "string") throw new Error("Invalid HOSTI_RUNTIME_ENV");
      return [name, name === "HOSTI_MCP_DELETE_CLIENT_IDS" ? item : required(name, item)];
    }),
  );
}
