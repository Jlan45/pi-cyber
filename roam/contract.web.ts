// Web-only tokens shared between web.tsx and any external web facet. Imports nothing from Node.

import { plugin } from "@earendil-works/pi-roam/v1/web";

const cyberWeb = plugin("jlan45.cyber");

/** A session's side-pane entry for the Cyber control center (piece undefined: one panel per session). */
export const CyberControlPane = cyberWeb.sidePart<undefined>("control");
