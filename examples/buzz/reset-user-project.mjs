#!/usr/bin/env node

import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exampleDirectory = dirname(fileURLToPath(import.meta.url));
const projectDirectory = join(exampleDirectory, 'user-project');

for (const path of [
  join(exampleDirectory, '.user-project-operator'),
  join(projectDirectory, '.env'),
  join(projectDirectory, 'nxtlinq', 'agent.manifest.json'),
  join(projectDirectory, 'nxtlinq', 'agent.manifest.sig'),
  join(projectDirectory, 'nxtlinq', 'private.key'),
  join(projectDirectory, 'nxtlinq', 'public.key'),
]) {
  rmSync(path, { recursive: true, force: true });
}

process.stdout.write('Buzz user-project example reset to its publishable baseline.\n');
