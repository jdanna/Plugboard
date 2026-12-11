/** Every provider (integrations/__init__.py): importing this fills `PROVIDERS` (integrations/registry.ts), in the
 *  original's order. */
import "./dropbox";
import "./gdrive";
import "./github";
import "./paddle";
import "./quickbooks";
import "./scope";
import "./slack";
import "./ssh";

export { PROVIDERS, getProvider } from "./registry";
