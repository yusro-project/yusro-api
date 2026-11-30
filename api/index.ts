// Vercel Functions Web-handler entry: named HTTP-method exports receiving a
// web-standard Request (see vercel.com/docs/functions/functions-api-reference).
// All paths are rewritten to this function via vercel.json; Hono routes them.
import app from '../src/index.js';

const handler = async (request: Request): Promise<Response> => app.fetch(request);

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
export const HEAD = handler;
