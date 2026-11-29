const FILE_LENGTH_HEADER = "x-hosti-file-length";
const INSTALLED = Symbol.for("hosti.bundleFileFramingInstalled");

export function installBundleFileFraming(http) {
  if (Reflect.get(globalThis, INSTALLED)) return;
  Reflect.set(globalThis, INSTALLED, true);
  const createServer = http.createServer;
  http.createServer = function createBundleFileServer(...args) {
    const listenerIndex = args.findIndex((argument) => typeof argument === "function");
    if (listenerIndex === -1) return createServer.apply(this, args);
    const server = createServer.apply(this, args);
    server.prependListener("request", (request, response) => {
      const setHeader = response.setHeader;
      response.setHeader = function setBundleFileHeader(name, value) {
        if (name.toLowerCase() !== FILE_LENGTH_HEADER) {
          return setHeader.call(this, name, value);
        }
        const length = String(value);
        if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) {
          throw new Error("Invalid bundle file length");
        }
        request.headers["accept-encoding"] = "identity";
        return setHeader.call(this, "Content-Length", length);
      };
    });
    return server;
  };
}
