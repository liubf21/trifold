// Import this first. A worker that runs these tests has its server's address and its own IDs in the environment, and a
// fake CLI must not reach that server with them.
for (const key of Object.keys(process.env)) if (key.startsWith('TRIFOLD_')) delete process.env[key];
