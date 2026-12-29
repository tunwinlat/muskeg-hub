const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { load } = require("js-yaml");

const config = load(readFileSync(join(__dirname, "..", "electron-builder.yml"), "utf8"));

// Only the explicit synthetic broker QA build includes this fixture.
config.win.extraResources.push({
  from: "vendor/native-agent",
  to: "native-agent",
  filter: ["muskeg-native-broker.exe"],
});

module.exports = config;
