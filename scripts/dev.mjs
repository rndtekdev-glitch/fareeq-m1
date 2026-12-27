import 'dotenv/config';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required. Set it in .env before running npm run dev.');
}

const databaseHost = new URL(databaseUrl).hostname.toLowerCase();
if (!['localhost', '127.0.0.1', '::1'].includes(databaseHost)) {
  throw new Error('npm run dev only runs migrations against localhost. Use a local DATABASE_URL.');
}

const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
if (!existsSync(tsxCli)) {
  throw new Error('tsx is missing. Run npm install before starting the project.');
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with ${signal ?? `code ${code}`}`));
      }
    });
  });
}

async function waitForDatabase() {
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 1000 });
  try {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await pool.query('SELECT 1');
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    throw new Error('Local PostgreSQL did not become ready within 30 seconds.');
  } finally {
    await pool.end();
  }
}

const children = [];
let shuttingDown = false;

function stopServices(exitCode) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  process.exitCode = exitCode;
  for (const child of children) {
    child.kill('SIGTERM');
  }
}

async function start() {
  await runCommand('docker', ['compose', 'up', '-d', 'db']);
  await waitForDatabase();
  await runCommand(process.execPath, [tsxCli, 'src/db/migrate.ts']);

  for (const [name, entry] of [
    ['API', 'src/api.ts'],
    ['worker', 'src/worker.ts'],
  ]) {
    const child = spawn(process.execPath, [tsxCli, 'watch', '--clear-screen=false', entry], {
      stdio: 'inherit',
    });
    children.push(child);
    child.once('error', (error) => {
      console.error(`${name} failed to start: ${error.message}`);
      stopServices(1);
    });
    child.once('close', (code, signal) => {
      if (!shuttingDown) {
        console.error(`${name} stopped unexpectedly (${signal ?? `code ${code}`}).`);
        stopServices(code ?? 1);
      }
    });
  }

  console.log(`Dashboard and API: http://localhost:${process.env.PORT || 3000}`);
  console.log('Press Ctrl+C to stop the API and worker. The local database stays running.');
}

process.once('SIGINT', () => stopServices(0));
process.once('SIGTERM', () => stopServices(0));

start().catch((error) => {
  console.error(`Could not start local services: ${error.message}`);
  stopServices(1);
});
