import * as Alchemy from "alchemy";
import { Stage } from "alchemy/Stage";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Docker from "@alchemy.run/docker";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { image, nodeId, runtimeEnvironment } from "./runtime.mjs";

const state = Layer.unwrap(
  Effect.map(Stage, (stage) => (stage === "prod" ? Cloudflare.state() : Alchemy.localState())),
);

export default Alchemy.Stack(
  "hosti",
  { providers: Docker.providers(), state },
  Effect.gen(function* () {
    const runtime = yield* Config.Redacted("HOSTI_RUNTIME_ENV");
    const environment = Object.fromEntries(
      Object.entries(runtimeEnvironment(Redacted.value(runtime))).map(([name, value]) => [
        name,
        Redacted.make(String(value)),
      ]),
    );
    const manager = yield* Docker.Context("hosti-hetzner-manager", {
      docker: "host=ssh://hetzner-manager",
    });
    const service = yield* Docker.Service("hosti", {
      context: manager,
      name: "hosti",
      image,
      environment,
      replicas: 1,
      placement: { constraints: [`node.id==${nodeId}`] },
      networks: ["dokploy-network"],
      volumes: [{ hostPath: "hosti-data", containerPath: "/data" }],
      stopGracePeriod: "10s",
      healthcheck: {
        cmd: [
          "CMD-SHELL",
          "node -e \"fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"",
        ],
        interval: "10s",
        timeout: "5s",
        startPeriod: "20s",
        retries: 10,
      },
      updateConfig: { parallelism: 1, order: "stop-first", failureAction: "pause", monitor: "5s" },
      rollbackConfig: {
        parallelism: 1,
        order: "stop-first",
        failureAction: "pause",
        monitor: "5s",
      },
      restartPolicy: { condition: "any", delay: "5s", maxAttempts: 0 },
      labels: {
        "managed-by": "alchemy",
        stack: "hosti",
        "traefik.enable": "true",
        "traefik.swarm.network": "dokploy-network",
        "traefik.http.services.hosti-alch.loadbalancer.server.port": "3000",
        "traefik.http.routers.hosti-alch-web.rule": "Host(`hosti-private.kubaszwajka.com`)",
        "traefik.http.routers.hosti-alch-web.entrypoints": "web",
        "traefik.http.routers.hosti-alch-web.middlewares": "redirect-to-https@file",
        "traefik.http.routers.hosti-alch-web.service": "hosti-alch",
        "traefik.http.routers.hosti-alch-web.priority": "100",
        "traefik.http.routers.hosti-alch-websecure.rule": "Host(`hosti-private.kubaszwajka.com`)",
        "traefik.http.routers.hosti-alch-websecure.entrypoints": "websecure",
        "traefik.http.routers.hosti-alch-websecure.tls.certresolver": "letsencrypt",
        "traefik.http.routers.hosti-alch-websecure.service": "hosti-alch",
        "traefik.http.routers.hosti-alch-websecure.priority": "100",
      },
    });
    return { service: service.name, image };
  }),
);
