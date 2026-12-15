import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Grant } from '../../storage/api-data.js';

export type Fields = Record<string, string | number | boolean>;
export type Delivery = (status: number, body?: unknown, headers?: Record<string, string>) => void;
export type RouteContext = {
  request: IncomingMessage;
  response: ServerResponse;
  parameters: Fields;
  body: unknown;
  grant?: Grant;
  send: Delivery;
};
export type Handler = (context: RouteContext) => void | Promise<void>;
