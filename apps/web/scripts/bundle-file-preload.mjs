import http from "node:http";
import { installBundleFileFraming } from "./bundle-file-framing.mjs";

installBundleFileFraming(http);
