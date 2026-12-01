/**
 * @test-kind unit
 * Real:   validate() and EnvironmentVariables (class-transformer + class-validator)
 * Faked:  nothing; the input is the env record ConfigModule passes in
 * Proves: the boot refuses an empty or malformed DATABASE_URL, ORD_API_URL, ELECTRS_API_URL and HOST, accepts the
 *         production and regtest-lane values, and never echoes the database URL (it carries the password)
 */
import { isMysqlUrl, validate } from './env.config';

const VALID = {
  DATABASE_URL: 'mysql://cat21:cat21@127.0.0.1:3306/cat21',
  ORD_API_URL: 'http://127.0.0.1:8080',
  ELECTRS_API_URL: 'https://api.ordpool.space/api',
};

/** The validation error's message, or null when the record is accepted. */
function refusal(env: Record<string, unknown>): string | null {
  try {
    validate(env);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

describe('validate: the env the backend boots with', () => {
  it('accepts the production shape and the regtest lane shape (localhost, no TLD)', () => {
    expect(refusal(VALID)).toBeNull();
    expect(refusal({
      DATABASE_URL: 'mysql://cat21:cat21@127.0.0.1:33061/cat21',
      ORD_API_URL: 'http://localhost:8998',
      ELECTRS_API_URL: 'http://localhost:8998',
      HOST: '127.0.0.1',
    })).toBeNull();
  });

  it('keeps the defaults for an unset ORD_API_URL and ELECTRS_API_URL', () => {
    const v = validate({ DATABASE_URL: VALID.DATABASE_URL });
    expect([v.ORD_API_URL, v.ELECTRS_API_URL]).toEqual(['https://ord.cat21.space', 'https://api.ordpool.space/api']);
  });

  it.each([
    ['DATABASE_URL', ''],
    ['DATABASE_URL', 'not a url'],
    ['DATABASE_URL', 'http://cat21:cat21@127.0.0.1:3306/cat21'],
    ['DATABASE_URL', 'mysql://cat21:cat21@127.0.0.1:3306/'],
    ['ORD_API_URL', ''],
    ['ORD_API_URL', 'not a url'],
    ['ORD_API_URL', '127.0.0.1:8080'],
    ['ELECTRS_API_URL', ''],
    ['ELECTRS_API_URL', 'not a url'],
    ['HOST', ''],
  ])('refuses %s=%j at boot', (key, value) => {
    expect(refusal({ ...VALID, [key]: value })).toMatch(new RegExp(key));
  });

  it('a malformed DATABASE_URL is refused without its value in the message: a port typo keeps the password out of the log', () => {
    const message = refusal({ ...VALID, DATABASE_URL: 'mysql://cat21:S3cret-pw@127.0.0.1:33o6/cat21' });
    expect(message).toBe(
      'Config validation failed:\nDATABASE_URL must be a mysql://user:password@host:port/database URL (value not shown)',
    );
  });
});

describe('isMysqlUrl', () => {
  it('is a mysql URL with a host and a database', () => {
    expect([
      'mysql://cat21:cat21@127.0.0.1:3306/cat21',
      'mysql://u:p@db.example:3306/x',
      'mysql://u:p@127.0.0.1:33o6/x',
      'mysql://u:p@/x',
      'mariadb://u:p@h/x',
      42,
    ].map(isMysqlUrl)).toEqual([true, true, false, false, false, false]);
  });
});
