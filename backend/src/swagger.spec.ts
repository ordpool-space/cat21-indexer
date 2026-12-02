/**
 * @test-kind unit
 * Real:   AppModule (every controller and DTO), the ConfigModule's env validation, createSwaggerDocument as main.ts calls it, the Nest Swagger plugin (ts-jest transformer, as nest build)
 * Faked:  nothing; the app is never initialised, so no migration, sync or database connection runs (the mysql2 pool connects on first query)
 * Proves: no string in the OpenAPI document that /docs, /docs-json and the generated frontend client show contains an em-dash (U+2014) or a middle dot (U+00B7)
 */
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppModule } from './app.module';
import { createSwaggerDocument } from './swagger';

/** Separators banned in public copy (HQ CLAUDE.md "No em-dashes and no middle dot"). */
const BANNED = /[—·]/;

/** Every string in `value` that matches `pattern`, as `<JSON path>: <string>`. */
function stringsMatching(value: unknown, pattern: RegExp, path = '$'): string[] {
  if (typeof value === 'string') return pattern.test(value) ? [`${path}: ${value}`] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => stringsMatching(v, pattern, `${path}[${i}]`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => [
      ...(pattern.test(k) ? [`${path} key: ${k}`] : []),
      ...stringsMatching(v, pattern, `${path}[${JSON.stringify(k)}]`),
    ]);
  }
  return [];
}

describe('OpenAPI document', () => {
  let app: NestFastifyApplication;
  // Valid values for the env validation; nothing connects to them. Restored
  // afterwards: a jest worker shares process.env with the next spec file.
  const ENV = {
    DATABASE_URL: 'mysql://cat21:cat21@127.0.0.1:1/cat21',
    ORD_API_URL: 'http://127.0.0.1:1',
    ELECTRS_API_URL: 'http://127.0.0.1:1',
  };
  const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false }));
  });

  afterAll(async () => {
    await app.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('has the routes of every controller', () => {
    const paths = Object.keys(createSwaggerDocument(app).paths);
    expect(paths).toEqual(expect.arrayContaining([
      '/api/health',
      '/api/cat/{catNumber}',
      '/api/v1/listings',
      '/api/v1/bids',
    ]));
  });

  it('carries no em-dash and no middle dot in any string', () => {
    expect(stringsMatching(createSwaggerDocument(app), BANNED)).toEqual([]);
  });

  it('names the JSON path of a banned character', () => {
    expect(stringsMatching({ paths: { '/x': { get: { description: 'a — b' } } }, tags: ['ok', 'c·d'] }, BANNED)).toEqual([
      '$["paths"]["/x"]["get"]["description"]: a — b',
      '$["tags"][1]: c·d',
    ]);
  });
});
