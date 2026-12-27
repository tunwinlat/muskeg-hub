const config = require("./windows-broker-builder.cjs");
config.appId = "ca.pocotech.muskeg-hub-settings-qa";
config.productName = "Muskeg Hub Settings QA";
config.extraMetadata = { ...config.extraMetadata, name: "muskeg-hub-settings-qa" };
config.win.artifactName = "Muskeg-Hub-Settings-QA-${arch}.${ext}";
config.nsis.guid = "faa66875-c0f6-4dea-8d61-70d7af8ac041";
config.nsis.deleteAppDataOnUninstall = false;

// The ordinary installer and broker-only QA package exclude both provider fixtures.
config.win.extraResources.push({
  from: "vendor/native-agent",
  to: "native-agent",
  filter: ["settings-provider-1.0.0.exe", "settings-provider-2.0.0.exe"],
});

module.exports = config;
