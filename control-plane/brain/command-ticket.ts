import { AsyncLocalStorage } from "node:async_hooks";

/** A local denial of conflicting allocation, never permission to dispatch. */
export interface CommandTicket {
  propose(stageId: string, node: string, url: string, body: string, epoch?: string): void;
  submit(stageId: string, expectedHead: number): void;
  dispatch?(node: string, url: string, body: string): void;
  admitted?(node: string, url: string, body: string): void;
  seqConsumed?(node: string, url: string, body: string): void;
  released?(node: string, url: string, body: string): void;
  response(node: string, url: string, body: string): void;
}
const tickets = new AsyncLocalStorage<CommandTicket>();
export function withCommandTicket<T>(ticket: CommandTicket, run: () => Promise<T>): Promise<T> { return tickets.run(ticket, run); }
export function currentCommandTicket(): CommandTicket | undefined { return tickets.getStore(); }
export function exitCommandTicket<T>(run: () => T): T { return tickets.exit(run); }
