import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';

const root = process.cwd();
const read = (relativePath: string) => readFile(resolve(root, relativePath), 'utf8');

test('package is private and the mobile trust boundary is API-only', async () => {
  const packageJson = JSON.parse(await read('package.json')) as {
    private?: boolean;
    dependencies?: Record<string, string>;
  };
  const dependencies = Object.keys(packageJson.dependencies ?? {});

  assert.equal(packageJson.private, true);
  assert.equal(
    dependencies.some((name) => name.includes('firebase')),
    false,
  );
  assert.equal(dependencies.includes('@supabase/supabase-js'), false);
  assert.equal(dependencies.includes('jose'), true);
  assert.equal(dependencies.includes('@hono/node-server'), true);
});

test('seed tooling uses maintained spreadsheet dependencies', async () => {
  const packageJson = JSON.parse(await read('package.json')) as {
    devDependencies?: Record<string, string>;
    allowScripts?: Record<string, boolean>;
  };
  const packageLock = JSON.parse(await read('package-lock.json')) as {
    packages?: Record<string, { version?: string }>;
  };

  assert.equal(packageJson.devDependencies?.exceljs, undefined);
  assert.equal(packageJson.devDependencies?.['read-excel-file'], '9.3.4');
  assert.equal(packageJson.devDependencies?.['adm-zip'], '0.6.0');
  assert.equal(packageJson.devDependencies?.['@types/adm-zip'], undefined);
  assert.equal(packageJson.devDependencies?.tsx, '4.23.1');
  assert.equal(packageJson.allowScripts?.['esbuild@0.28.1'], true);

  const lockedPackages = packageLock.packages ?? {};
  assert.equal(lockedPackages['node_modules/exceljs'], undefined);
  assert.equal(lockedPackages['node_modules/adm-zip']?.version, '0.6.0');
  assert.equal(lockedPackages['node_modules/@types/adm-zip'], undefined);
  assert.equal(lockedPackages['node_modules/inflight'], undefined);
  assert.equal(lockedPackages['node_modules/fstream'], undefined);
  assert.equal(lockedPackages['node_modules/lodash.isequal'], undefined);
  assert.notEqual(lockedPackages['node_modules/rimraf']?.version, '2.7.1');
  assert.notEqual(lockedPackages['node_modules/glob']?.version, '7.2.3');
  assert.notEqual(lockedPackages['node_modules/uuid']?.version, '8.3.2');
});

test('database schema is at least 3NF and uses stable lesson identities', async () => {
  const migration = await read('migrations/0000_initial.sql');
  const profileMigration = await read('migrations/0001_profile_details_and_avatars.sql');

  assert.match(migration, /create table if not exists public\.app_accounts/);
  assert.match(migration, /create table if not exists public\.profiles/);
  assert.match(migration, /create table if not exists public\.auth_sessions/);
  assert.match(
    migration,
    /profiles \([\s\S]*user_id uuid primary key references public\.app_accounts/,
  );
  assert.match(migration, /lessons_code_format check \(code ~ '\^l\[0-9\]\{3\}m\[0-9\]\{3\}\$'\)/);
  assert.match(migration, /primary key \(user_id, lesson_code\)/);
  assert.match(migration, /lesson_items_identity_unique unique \(lesson_code, exercise_code\)/);
  assert.match(migration, /primary key \(result_id, metric_code\)/);
  assert.doesNotMatch(migration, /completed_lesson_codes.*\[\]/i);
  assert.doesNotMatch(migration, /auth\.users/);
  assert.match(profileMigration, /create table if not exists public\.profile_avatars/);
  assert.match(profileMigration, /user_id uuid not null unique references public\.profiles/);
  assert.match(profileMigration, /create table if not exists public\.profile_avatar_uploads/);
  assert.doesNotMatch(profileMigration, /install_updated_at_trigger/);
  assert.match(
    profileMigration,
    /create trigger set_updated_at[\s\S]*before update on public\.profile_avatars/,
  );
  assert.match(
    profileMigration,
    /create trigger set_updated_at[\s\S]*before update on public\.profile_avatar_uploads/,
  );
});

test('local NLP sends JSON only and server stores normalized client-reported results', async () => {
  const migration = await read('migrations/0000_initial.sql');
  const service = await read('src/application/assessment-service.ts');
  const routes = await read('src/http/routes/assessment-routes.ts');
  const app = await read('src/app.ts');

  assert.match(migration, /create table if not exists public\.model_versions/);
  assert.match(migration, /create table if not exists public\.assessment_sessions/);
  assert.match(migration, /create table if not exists public\.assessment_results/);
  assert.match(migration, /create table if not exists public\.assessment_metrics/);
  assert.match(migration, /create table if not exists public\.assessment_payloads/);
  assert.match(
    migration,
    /assessment_results_score_range check \(overall_score between 0 and 100\)/,
  );
  assert.match(service, /trustLevel: 'client_reported'/);
  assert.match(routes, /POST|routes\.post\('\/:sessionId\/result'/);
  assert.match(app, /\/v1\/assessments/);
  assert.doesNotMatch(migration, /pronunciation_recordings|pronunciation_jobs/);
  assert.doesNotMatch(app, /\/v1\/worker/);
});

test('assessment submission is session-bound, nonce-protected, and idempotent', async () => {
  const migration = await read('migrations/0000_initial.sql');
  const repository = await read('src/infra/db/assessment-repository.ts');
  const routes = await read('src/http/routes/assessment-routes.ts');

  assert.match(migration, /nonce_hash char\(64\) not null/);
  assert.match(migration, /idempotency_key_hash char\(64\)/);
  assert.match(repository, /for update/);
  assert.match(repository, /idempotencyKeyHash/);
  assert.match(repository, /session\.nonceHash !== input\.nonceHash/);
  assert.match(routes, /idempotency-key/);
});

test('content sync makes audio availability authoritative and cacheable', async () => {
  const migration = await read('migrations/0000_initial.sql');
  const service = await read('src/application/content-service.ts');
  const repository = await read('src/infra/db/content-repository.ts');

  assert.match(migration, /create table if not exists public\.content_events/);
  assert.match(service, /AUDIO_NOT_AVAILABLE/);
  assert.match(service, /version: audioAsset\.etag \?\? audioAsset\.id/);
  assert.match(repository, /resetRequired/);
  assert.match(repository, /nextRevision/);
});

test('dangling audio and abandoned sessions have scheduled cleanup', async () => {
  const migration = await read('migrations/0000_initial.sql');
  const maintenance = await read('src/application/maintenance-service.ts');
  const repository = await read('src/infra/db/maintenance-repository.ts');
  const seeder = await read('scripts/seed-yusro.ts');
  const vercel = JSON.parse(await read('vercel.json')) as { crons?: unknown[] };

  assert.match(migration, /create table if not exists public\.storage_deletion_queue/);
  assert.match(maintenance, /expireAssessmentSessions/);
  assert.match(maintenance, /claimStorageDeletions/);
  assert.match(repository, /delete from public\.assessment_sessions/);
  assert.match(repository, /lesson_audio_upload_expired/);
  assert.match(repository, /profile_avatar_upload_expired/);
  assert.match(repository, /orphaned_lesson_audio/);
  assert.match(repository, /not exists \([\s\S]*lesson_items/);
  assert.match(seeder, /--prune/);
  assert.match(seeder, /storage_deletion_queue/);
  assert.ok((vercel.crons?.length ?? 0) > 0);
});

test('Podman development stack contains only API, PostgreSQL and lesson S3 storage', async () => {
  const compose = await read('compose.dev.yml');
  assert.match(compose, /postgres:/);
  assert.match(compose, /rustfs:/);
  assert.match(compose, /api:/);
  assert.match(compose, /lesson-audio/);
  assert.match(compose, /profile-avatars/);
  assert.match(compose, /rc anonymous set none local\/lesson-audio/);
  assert.match(compose, /rc anonymous set download local\/profile-avatars/);
  assert.doesNotMatch(compose, /pronunciation-temporary|nlp-worker/);
  assert.match(compose, /until rc alias set/);
  assert.match(compose, /condition: service_completed_successfully/);
});

test('Vercel entrypoint remains a small Fetch-compatible adapter', async () => {
  const entrypoint = await read('src/index.ts');
  const vercel = JSON.parse(await read('vercel.json')) as {
    functions?: Record<string, unknown>;
  };

  assert.match(entrypoint, /export default app;/);
  assert.ok(vercel.functions?.['api/index.ts']);
});

test('presigned transfers use a client-reachable endpoint and uploads bind content type', async () => {
  const storage = await read('src/infra/storage/s3-object-storage.ts');
  assert.match(storage, /clientBaseUrl/);
  assert.match(storage, /this\.clientFacingS3/);
  assert.match(storage, /GetObjectCommand/);
  assert.match(storage, /ContentType: input\.mimeType/);
  assert.doesNotMatch(storage, /ContentLength: input\.sizeBytes/);
  assert.doesNotMatch(storage, /'content-length'/);
});

test('seeded lesson audio uses immutable content-addressed object keys', async () => {
  const seeder = await read('scripts/seed-yusro.ts');
  assert.match(seeder, /createHash\('sha256'\)/);
  assert.match(seeder, /sha256\.slice\(0, 16\)/);
});

test('migration runner owns transactions and serializes concurrent migrators', async () => {
  const migration = await read('migrations/0000_initial.sql');
  const runner = await read('scripts/migrate.ts');

  assert.doesNotMatch(migration, /^\s*(begin|start\s+transaction)\s*;/im);
  assert.doesNotMatch(migration, /^\s*(commit|rollback)\s*;/im);
  assert.match(runner, /sql\.begin\(async \(transaction\) =>/);
  assert.match(runner, /pg_advisory_xact_lock/);
  assert.match(runner, /transaction\.unsafe\(migration\)/);
  assert.match(runner, /insert into public\.schema_migrations/);
});

test('CLI commands load only the configuration they actually use', async () => {
  const migration = await read('scripts/migrate.ts');
  const bootstrap = await read('scripts/bootstrap-admin.ts');
  const seed = await read('scripts/seed-yusro.ts');

  assert.match(migration, /loadDatabaseConfig/);
  assert.match(bootstrap, /loadDatabaseConfig/);
  assert.match(seed, /loadSeedConfig/);
  assert.doesNotMatch(migration, /loadConfig/);
  assert.doesNotMatch(bootstrap, /loadConfig/);
});

test('LAN development generates concrete public URLs before Compose starts', async () => {
  const script = await read('scripts/dev-lan.sh');

  assert.match(script, /APP_ORIGIN: "http:\/\/\$lan_ip:8787"/);
  assert.match(script, /S3_PUBLIC_BASE_URL: "http:\/\/\$lan_ip:9000"/);
  assert.match(script, /S3_CLIENT_BASE_URL: "http:\/\/\$lan_ip:9000"/);
  assert.match(script, /\.compose\.lan\.generated\.yml/);
  assert.doesNotMatch(script, /set -- \$lan_ip/);
});

test('LAN development preserves arguments forwarded to Podman Compose', async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'yusro-dev-lan-'));
  const fakeBinDirectory = join(temporaryDirectory, 'bin');
  const argumentsFile = join(temporaryDirectory, 'podman-arguments.txt');
  const fakePodman = join(fakeBinDirectory, 'podman');

  try {
    await mkdir(fakeBinDirectory);
    await writeFile(fakePodman, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PODMAN_ARGUMENTS_FILE"\n', {
      mode: 0o755,
    });

    const result = spawnSync('sh', ['scripts/dev-lan.sh', '--build', '-d'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        LAN_IP: '10.199.184.25',
        PATH: `${fakeBinDirectory}${delimiter}${process.env.PATH ?? ''}`,
        PODMAN_ARGUMENTS_FILE: argumentsFile,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual((await readFile(argumentsFile, 'utf8')).trim().split('\n'), [
      'compose',
      '-f',
      'compose.dev.yml',
      '-f',
      '.compose.lan.generated.yml',
      'up',
      '--build',
      '-d',
    ]);
    await assert.rejects(access(resolve(root, '.compose.lan.generated.yml')));
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

test('LAN development supports custom CONTAINER_ENGINE environment variable', async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'yusro-dev-lan-docker-'));
  const fakeBinDirectory = join(temporaryDirectory, 'bin');
  const argumentsFile = join(temporaryDirectory, 'docker-arguments.txt');
  const fakeDocker = join(fakeBinDirectory, 'docker');

  try {
    await mkdir(fakeBinDirectory);
    await writeFile(fakeDocker, '#!/bin/sh\nprintf "%s\\n" "$@" > "$DOCKER_ARGUMENTS_FILE"\n', {
      mode: 0o755,
    });

    const result = spawnSync('sh', ['scripts/dev-lan.sh', '--build', '-d'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        CONTAINER_ENGINE: 'docker',
        LAN_IP: '10.199.184.25',
        PATH: `${fakeBinDirectory}${delimiter}${process.env.PATH ?? ''}`,
        DOCKER_ARGUMENTS_FILE: argumentsFile,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual((await readFile(argumentsFile, 'utf8')).trim().split('\n'), [
      'compose',
      '-f',
      'compose.dev.yml',
      '-f',
      '.compose.lan.generated.yml',
      'up',
      '--build',
      '-d',
    ]);
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});
