// Web-only tokens shared between web.tsx and any external web facet. Imports nothing from Node.

import { plugin } from "@earendil-works/pi-roam/v1/web";
import type { CyberControlSpot, CyberSwarmSpot } from "./lib/web/cyber-pane-route.ts";

const cyberWeb = plugin("jlan45.cyber");

/**
 * A session's side-pane entry for the Cyber settings and control pages. Its piece names the page shown
 * (`CyberControlSpot`, `lib/web/cyber-pane-route.ts`); a tab per piece, so each page can sit in a pane of its own.
 */
export const CyberControlPane = cyberWeb.sidePart<CyberControlSpot | undefined>("control");

/** A session's side-pane entry for the swarm display (graph, tree, steps…): its piece names the view (`CyberSwarmSpot`). */
export const CyberSwarmPane = cyberWeb.sidePart<CyberSwarmSpot | undefined>("swarm");
