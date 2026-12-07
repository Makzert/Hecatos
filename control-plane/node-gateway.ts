/** Hecatos gateway composition, shared service graph, and managed session bindings. */
import { createGatewayServices, type GatewayServices } from "./gateway/runtime.ts";
import type { CommittedStage } from "./brain/stage-store.ts";

export { validateNodeTransport } from "./gateway/node-client.ts";
export type { NodeTransport } from "./gateway/node-client.ts";
export { bgStatusToExecResult, formatBgWatcherMessage } from "./gateway/watchers/background.ts";

// One graph per loaded gateway module, shared by all registered sessions.
const services = createGatewayServices();
const { watchers, commands, onboarding } = services;
export const createBootstrapHandler = onboarding.createBootstrapHandler;
export function getSharedGatewayServices(): GatewayServices {
  return services;
}
export function attachManagedGatewaySession(sessionId: string, emitter: { postEvent: any }): () => void {
  watchers.attach(sessionId, emitter as any);
  return () => watchers.detach(sessionId, emitter as any);
}

// Preserve existing consumers and lifecycle test entry points.
export const getWatcherRuntimeSnapshotForTest = watchers.snapshot;
export const resetWatcherRuntimeForTest = watchers.reset;
export const seedWatcherRuntimeForTest = watchers.seedForTest;
export const clearWatcherRuntimeForTest = watchers.clearForTest;
export const recoverWatcherRuntimeForTest = watchers.recover;
export const pollBgWatcherForTest = watchers.bg.poll;
export async function activateManagedGatewaySession(
  sessionId: string,
  stages: CommittedStage[],
  opts?: { reconcileRetentionHolds?: (activeHoldIds: ReadonlySet<string>) => Promise<void> },
): Promise<void> {
  restoreManagedGatewayReservations(sessionId, stages);
  await watchers.restoreConfirmed(
    sessionId,
    stages,
    opts?.reconcileRetentionHolds ? { beforeSchedule: opts.reconcileRetentionHolds } : undefined,
  );
}
export function restoreManagedGatewayReservations(sessionId: string, stages: CommittedStage[], scope?: Parameters<typeof commands.restoreConfirmed>[2]): void {
  commands.restoreConfirmed(sessionId, stages, scope);
}
export function deactivateManagedGatewaySession(sessionId: string, preserveReservations = false): void {
  if (!preserveReservations) commands.clearSession(sessionId);
  watchers.bg.clearSession(sessionId);
}
export function purgeSettledSessionTickets(sessionId: string): void {
  commands.purgeSettledSessionTickets(sessionId);
}
export function notifyCommandSlotSettled(callInstanceId: string): void {
  commands.notifyCommandSlotSettled(callInstanceId);
}
export function purgeSettledGatewaySession(sessionId: string): void {
  watchers.bg.clearSession(sessionId);
  commands.clearSession(sessionId);
  commands.purgeSettledSessionTickets(sessionId);
}
export function hasActiveGatewayActivityForSession(sessionId: string): boolean {
  return watchers.bg.hasActiveForSession(sessionId) || commands.hasPendingTicketForSession(sessionId);
}
