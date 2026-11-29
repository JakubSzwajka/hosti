import http from "node:http";
import "./bundle-file-preload.mjs";
import { installPrivateChannel } from "./private-channel.mjs";

installPrivateChannel(http);
