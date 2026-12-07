import plugin from "../src/index";

if (plugin.id !== "opencode-agent-teams") {
  throw new Error(`Unexpected plugin id: ${plugin.id}`);
}

if (typeof plugin.setup !== "function") {
  throw new Error("Plugin setup is not callable");
}

console.log(`plugin smoke ok: ${plugin.id}`);
