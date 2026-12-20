// ============================================================================
// uiwiring.ts — bridges registry change events into the app store so chrome
// re-renders when plugin contributions change.
// ============================================================================

import { store } from "../../app/store";
import { registry } from "./registry";

let installed = false;

export function installPluginUiWiring(): () => void {
  if (installed) return () => {};
  installed = true;
  const bump = () => store.setState((s) => ({ pluginUiVersion: s.pluginUiVersion + 1 }));
  const unsubs = [
    registry.on("navSections", bump),
    registry.on("commands", bump),
    registry.on("menuItems", bump),
    registry.on("searchProviders", bump),
  ];
  return () => {
    installed = false;
    unsubs.forEach((u) => u());
  };
}
