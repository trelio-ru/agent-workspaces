// Public CLI of the pinned checkout. Keep the loader in the original plugin
// directory so its relative imports, installation root and trust pins are
// exactly the ones used by existing clients.
import { runLoaderCli } from "./plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-loader.mjs";

await runLoaderCli();
