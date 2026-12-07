import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Each external plugin boots a fresh process. A single entry avoids hundreds of
// module lookups within the initialization deadline on network-mounted installs.
const directory = new URL("../dist/server/server/plugins/", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("plugin-process.js", directory))],
  outfile: fileURLToPath(new URL("plugin-process.bundle.mjs", directory)),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["undici", "https-proxy-agent"],
  banner: {
    js: 'import { createRequire as createWorkerRequire } from "node:module"; const require = createWorkerRequire(import.meta.url);',
  },
});
