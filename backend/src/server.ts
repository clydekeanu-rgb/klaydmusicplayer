import { serve } from '@hono/node-server';
import worker from './index';

const port = Number(process.env.PORT) || 8787;
const host = '0.0.0.0';

console.log(`klyd Music Backend starting on http://${host}:${port}`);

serve(
  {
    fetch: (req: Request) =>
      worker.fetch(req, {
        ENVIRONMENT: process.env.NODE_ENV || 'production',
        YT_COOKIE: process.env.YT_COOKIE,
      }),
    port,
    hostname: host,
  },
  (info: { port: number; address?: string }) => {
    console.log(`Server is running on port ${info.port}`);
  }
);
