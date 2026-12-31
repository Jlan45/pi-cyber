// Web-only tokens shared between web.tsx and any external web facet. Imports nothing from Node.

import { plugin } from "@earendil-works/pi-roam/v1/web";
import type { CyberPaneSpot } from "./lib/web/cyber-pane-route.ts";

const cyberWeb = plugin("jlan45.cyber");

/**
 * A session's side-pane entry for the Cyber control center. Its piece names the Cyber page shown (`CyberPaneSpot`,
 * `lib/web/cyber-pane-route.ts`); a tab per piece, so each page can sit in a pane of its own in the session's area.
 */
export const CyberControlPane = cyberWeb.sidePart<CyberPaneSpot | undefined>("control");
