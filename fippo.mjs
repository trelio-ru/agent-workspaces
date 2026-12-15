// Public CLI of the pinned checkout. Keep the loader in the original plugin
// directory so its relative imports, installation root and trust pins are
// exactly the ones used by existing clients.
import { runLoaderCli } from "./plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-loader.mjs";

// Only new, public installer artifacts use the Fippo vocabulary. The loader
// keeps its existing private state, verification keys and upgrade policy.
process.env.FIPPO_MCP_NAMES = "1";
await runLoaderCli();
