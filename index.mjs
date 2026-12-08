// Magpie 页面插件入口（零副作用导入；只在宿主调用 server() 时启动本地服务）。
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let starting = null;

const plugin = {
  id: "magpie-account-map",
  server: async (input, options) => {
    if (!starting) {
      const n = Number(options?.port);
      const port = Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
      const configDir =
        typeof input?.directory === "string" && input.directory.trim()
          ? input.directory.trim()
          : undefined;
      starting = import(pathToFileURL(path.join(here, "server.mjs")).href)
        .then((m) =>
          m.startServer({
            port,
            gateway: options?.gateway,
            configDir,
          }),
        )
        .then((boundPort) => ({ ok: true, port: boundPort }))
        .catch((err) => {
          starting = null;
          console.error("[magpie-account-map] server failed to start:", err?.message || err);
          throw err;
        });
    }
    return await starting;
  },
};

export default plugin;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  plugin.server().catch((err) => {
    console.error(`[magpie-account-map] failed to start: ${err?.message || err}`);
    process.exit(1);
  });
}
