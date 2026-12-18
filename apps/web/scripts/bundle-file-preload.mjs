import http from "node:http";
import { installBundleFileFraming } from "./bundle-file-framing.mjs";
import { installHostBundles } from "./host-bundles.mjs";

installBundleFileFraming(http);
installHostBundles(http);
