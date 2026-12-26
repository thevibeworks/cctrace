import { readFileSync } from "node:fs";
import claudeAsset from "../assets/agents/claude.png" with { type: "file" };
import codexAsset from "../assets/agents/codex.png" with { type: "file" };
import grokAsset from "../assets/agents/grok.png" with { type: "file" };
import kimiAsset from "../assets/agents/kimi.png" with { type: "file" };
import opencodeAsset from "../assets/agents/opencode.png" with { type: "file" };

// Official site assets, embedded so live pages and offline snapshots use
// the same marks without making third-party requests. Sources: assets/agents/README.md.
export const CLIENT_ICONS: Record<string, string> = Object.fromEntries(
  Object.entries({ claude: claudeAsset, codex: codexAsset, grok: grokAsset, kimi: kimiAsset, opencode: opencodeAsset }).map(([name, asset]) => {
    const data = readFileSync(asset).toString("base64");
    return [name, `<svg viewBox="0 0 24 24" aria-hidden="true"><image width="24" height="24" href="data:image/png;base64,${data}"/></svg>`];
  }),
);

/** The mark: the name, and the cell that stands for you (house.css .mark). */
export const CCTRACE_MARK = "cctrace<i></i>";

/** The favicon: two calls on a wire, and the ask that started them. ccx's is
 * the same three cells standing up. */
export const CCTRACE_FAVICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1b1e24"/>' +
  '<path fill="#f0862b" d="M5 6h9v5H5z"/><path fill="#eeece6" d="M11 14h16v5H11zM19 22h8v5h-8z"/></svg>';
