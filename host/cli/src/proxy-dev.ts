import { resolve } from "node:path";
import type { Plugin } from "vite";
import { serveProxy, type RunningProxy } from "../../proxy/src/server.ts";

/** Starts a local mod proxy with the dev server when TG_MOD_PROXY_LOCAL=1 (`tg web --local-proxy`). */
export function modProxy(): Plugin {
  let running: RunningProxy | undefined;
  return {
    name: "tinkerglass-mod-proxy",
    apply: "serve",
    configureServer(server) {
      if (process.env.TG_MOD_PROXY_LOCAL !== "1") return;
      const port = Number(process.env.TG_MOD_PROXY_PORT ?? "8787");
      if (!Number.isInteger(port) || port < 0 || port > 65535)
        throw new Error("invalid TG_MOD_PROXY_PORT");
      const dir = process.env.TG_MOD_PROXY_DIR;
      const configFile = process.env.TG_MOD_PROXY_CONFIG;
      const listen = server.listen.bind(server);
      server.listen = async (...args) => {
        if (!running) {
          running = await serveProxy({
            port,
            host: "127.0.0.1",
            ...(dir ? { dir: resolve(dir) } : {}),
            ...(configFile ? { configFile: resolve(configFile) } : {}),
          });
          process.stderr.write(`mod proxy at ${running.url}/repos\n`);
        }
        server.config.env.VITE_TG_MOD_PROXY = running.url;
        const proxy = running;
        try { return await listen(...args); }
        catch (error) {
          await proxy.close();
          if (running === proxy) running = undefined;
          throw error;
        }
      };
    },
    async closeBundle() {
      await running?.close();
      running = undefined;
    },
  };
}
