import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const productVersion = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) })
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;
export const sourceRevision = process.env.SOURCE_REVISION ?? 'development';
