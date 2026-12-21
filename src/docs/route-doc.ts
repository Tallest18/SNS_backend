import type { z } from 'zod';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
type Auth = 'none' | 'bearer' | 'refreshCookie';

/** One endpoint in the API docs. */
export interface RouteDoc {
  method: Method;
  path: string;
  tag: string;
  summary: string;
  description?: string;
  auth: Auth;
  permission?: string;
  stepUp?: boolean;
  body?: z.ZodType;
  query?: z.ZodObject;
  pathParams?: string[];
  headers?: { name: string; required: boolean; description: string }[];
  /** The body is a CSV file, not JSON. */
  csvBody?: boolean;
  responses: Record<number, string>;
}
