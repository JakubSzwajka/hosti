const FILE_LENGTH_HEADER = "x-hosti-file-length";
const INSTALLED = Symbol.for("hosti.bundleFileFramingInstalled");

export function installBundleFileFraming(http) {
  if (Reflect.get(globalThis, INSTALLED)) return;
  Reflect.set(globalThis, INSTALLED, true);
  const createServer = http.createServer;
  http.createServer = function createBundleFileServer(...args) {
    const index = args.findIndex((argument) => typeof argument === "function");
    if (index === -1) throw new Error("Bundle file framing needs a request listener");
    const listener = args[index];
    args[index] = function bundleFileListener(request, response) {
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
      return listener.call(this, request, response);
    };
    return createServer.apply(this, args);
  };
}
