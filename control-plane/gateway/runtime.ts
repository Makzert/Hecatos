import { createCommandLanes } from "./command-lanes.ts";
import { createExecution } from "./execution.ts";
import { createMedia } from "./media.ts";
import { callNode } from "./node-client.ts";
import { getNode } from "./nodes-config.ts";
import { createOnboarding } from "./onboarding/server.ts";
import { createWatchers } from "./watchers/index.ts";

/** Composition only: individual services own their state and never import this module. */
export function createGatewayServices() {
  const commands = createCommandLanes();
  const watchers = createWatchers({ getNode, callNode });
  const media = createMedia(commands);
  const onboarding = createOnboarding();
  const execution = createExecution(commands, watchers);
  return { commands, watchers, media, onboarding, execution };
}

export type GatewayServices = ReturnType<typeof createGatewayServices>;
