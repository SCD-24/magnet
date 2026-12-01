import { describe, expect, it } from 'vitest';
import { MASK_INPUT_MAX_CHARS, maskSecrets, maskUrlUserinfo } from './tool-mask.js';

/** Obviously fake secrets, assembled so secret scanners do not match the source. */
const S = ['fake', 'val', '123'].join('');
const SPACED = `${S} ${S}`;
const BODY = 'x'.repeat(24);

describe('maskSecrets', () => {
  it.each([
    [`curl -H "Authorization: Bearer ${S}" u`, 'curl -H "Authorization:***'],
    [`curl -H 'Proxy-Authorization: Basic ${S}' u`, "curl -H 'Proxy-Authorization:***"],
    [`curl -H Authorization:${S} u`, 'curl -H Authorization:***'],
    [`curl -H Authorization: Bearer ${S}; ls`, 'curl -H Authorization:***'],
    [`curl -H"X-Api-Key: ${S}" u`, 'curl -H"X-Api-Key:***'],
    [`curl -sH 'Cookie: a=${S}; b=${S}' u`, "curl -sH 'Cookie:***"],
    [`curl --header="X-Auth-Token: ${SPACED}" u`, 'curl --header="X-Auth-Token:***'],
    [`curl --header='Client-Secret: ${S}' u`, "curl --header='Client-Secret:***"],
    [`curl "--header=X-Password: ${SPACED}" u`, 'curl "--header=X-Password:***'],
    [`curl --header X-Token:${S} u`, 'curl --header X-Token:***'],
    [`sh -c "curl -H \\"X-Key: ${SPACED}\\" u"`, 'sh -c "curl -H \\"X-Key:***'],
    [`curl -H "X-Token: ${SPACED}`, 'curl -H "X-Token:***'],
    [`h = {'Authorization': 'Bearer ${S}'}`, "h = {'Authorization':***"],
    [`git clone https://bob:${S}@host/r.git`, 'git clone https://***'],
    [`psql postgres://bob:p/${S}@host/db`, 'psql postgres://***'],
    [`curl https://${S}@host`, 'curl https://***'],
    [`x --password ${S} y`, 'x --password ***'],
    [`x --password="${SPACED}" y`, 'x --password=***'],
    [`x --token '${SPACED}' y`, 'x --token ***'],
    [`x --secret=${S}`, 'x --secret=***'],
    [`x --api-key ${S}`, 'x --api-key ***'],
    [`x --client-secret ${S}`, 'x --client-secret ***'],
    [`x --authorization ${S}`, 'x --authorization ***'],
    [`x --no-password --token ${S}`, 'x --no-password --token ***'],
    [`x --password "${SPACED}`, 'x --password ***'],
    [`x --password '${SPACED}`, 'x --password ***'],
    [`x --password ${S}\\ ${S} y`, 'x --password ***'],
    [`x --token $(echo ${S}) y`, 'x --token ***'],
    [`mysql -p${S} db`, 'mysql -p***'],
    [`mysql -p'${SPACED}' db`, 'mysql -p***'],
    [`curl -u bob:${S} u`, 'curl -u ***'],
    [`GITHUB_TOKEN=${S} gh pr list`, 'GITHUB_TOKEN=***'],
    [`export api_key="${SPACED}"; ls`, 'export api_key=***'],
    [`DB_PASSWORD='${SPACED}' MYSQL_PASS=${S} run`, 'DB_PASSWORD=***'],
    [`CLIENT_SECRET=${S} NPM_AUTH=${S} run`, 'CLIENT_SECRET=***'],
    [`OPTS="--x TOKEN=${S}" run`, 'OPTS="--x TOKEN=***'],
    [`bash -c "x --password \\"${SPACED}\\" y"`, 'bash -c "x --password ***'],
    [`x --password \\\n  ${S} y`, 'x --password \\\n  ***'],
    [
      `curl "https://h/p?access_token=${S}&a=1&sig=${S}" -o f`,
      'curl "https://h/p?access_token=***',
    ],
    [
      `curl 'https://h/p?api_key=${S}&client_secret=${S}&password=${S}&auth=${S}'`,
      "curl 'https://h/p?api_key=***",
    ],
    [`docker run -e "DB_PASSWORD=ab&${S}" img`, 'docker run -e "DB_PASSWORD=***'],
    [`docker run -e "DB_PASSWORD=correct ${S}" img`, 'docker run -e "DB_PASSWORD=***'],
    [`env 'API_TOKEN=ab;${S}' cmd`, "env 'API_TOKEN=***"],
    [`docker run -e 'PGPASSWORD=Tr0ub(${S})'`, "docker run -e 'PGPASSWORD=***"],
    [`mysql "-pab&${S}" db`, 'mysql "-p***'],
    [`x "--password=ab ${S}"`, 'x "--password=***'],
    [`x "--token ab ${S}"`, 'x "--token ***'],
    [`curl "-ubob:ab ${S}" u`, 'curl "-u***'],
    [`sqlcmd -S s "Server=x;Password=ab ${S};"`, 'sqlcmd -S s "Server=x;Password=***'],
    [`curl -d "a=1&password=ab ${S}" u`, 'curl -d "a=1&password=***'],
    [`sh -c "e \\"DB_PASSWORD=ab ${S}\\""`, 'sh -c "e \\"DB_PASSWORD=***'],
    [
      `git -c http.extraheader="Authorization: OAuth ${S}" fetch`,
      'git -c http.extraheader="Authorization:***',
    ],
    [`http GET api.x.com "Authorization: OAuth ${S}"`, 'http GET api.x.com "Authorization:***'],
    [`headers={"Authorization": "Splunk ${S}"}`, 'headers={"Authorization":***'],
    [`'Authorization: AWS4-HMAC-SHA256 Credential=a/b, Signature=${S}'`, "'Authorization:***"],
    [`Authorization: OAuth ${S}\nAccept: x`, 'Authorization:***'],
    [`curl -H "X-Api-Key:"${S} x`, 'curl -H "X-Api-Key:***'],
    [`curl -H "X-Api-Key: "'${S}' x`, 'curl -H "X-Api-Key:***'],
    [`curl -H "Authorization: Bearer "'${S}' x`, 'curl -H "Authorization:***'],
    [`curl "https://bob:pa'ss${S}@h"`, 'curl "https://***'],
    [`curl "https://bo'b:${S}@h"`, 'curl "https://***'],
    [`TOKENS[0]=${S} run`, 'TOKENS[0]=***'],
  ])('masks %s', (command, expected) => {
    const masked = maskSecrets(command);
    expect(masked).not.toContain(S);
    expect(masked).toBe(expected);
  });

  it.each([
    `env 'PASSWORD=ab'\\''${S}' c`,
    `x "--password=abc"${S}`,
    `env "API_KEY=abc"'${S}' c`,
    `mysql "-pabc"'${S}' db`,
    `# it's\nexport PASSWORD=pre'${S}'`,
    `# don't\nPASSWORD=$'${S}' run`,
    `# don't\nx --password abc'${S}'`,
    `curl -H Authorization:Bearer\\ "${S}" u`,
    `curl -H Authorization:$'${S}' u`,
    `curl -H Authorization:\${X:-"${S}"} u`,
    `printf 'SECRET_KEY=%s\\n' ${S} > .env`,
    `printf "API_TOKEN=%s\\n" "${S}"`,
    `curl "Authorization: Bearer "'${S}'`,
  ])('hides the secret of %j and everything after it', (command) => {
    const masked = maskSecrets(command);
    expect(masked).not.toContain(S);
    expect(masked.endsWith('***')).toBe(true);
  });

  it.each([
    `ghp_${BODY}`,
    `gho_${BODY}`,
    `github_pat_${BODY}`,
    `sk-${BODY}`,
    ...['a', 'b', 'p', 'r'].map((kind) => `xox${kind}-${BODY}`),
    `AKIA${'X'.repeat(16)}`,
    `sk_live_${BODY}`,
    `rk_live_${BODY}`,
    `glpat-${BODY}`,
    `hvs.${BODY}`,
    `xapp-${BODY}`,
    `hf_${BODY}${BODY}`,
    `npm_${BODY}${BODY}`,
    `eyJ${BODY}.${BODY}.${BODY}`,
  ])('masks the opaque token %s', (token) => {
    expect(maskSecrets(`echo "${token}" done`)).toBe('echo "***');
  });

  it.each([
    [`sshpass -p ${S} ssh h`, 'sshpass -p ***'],
    [`sshpass -p${S} ssh h`, 'sshpass -p***'],
    [`docker login -u me -p ${S} reg`, 'docker login -u me -p ***'],
    [`redis-cli -h h -a ${S} ping`, 'redis-cli -h h -a ***'],
    [`redis-cli -a${S} ping`, 'redis-cli -a***'],
    [`redis-cli -a"${S}" ping`, 'redis-cli -a***'],
    [`openssl enc -aes-256-cbc -k ${S} -in f`, 'openssl enc -aes-256-cbc -k ***'],
    [`openssl enc -k${S} -in f`, 'openssl enc -k***'],
    [`redis-cli --pass ${S} ping`, 'redis-cli --pass ***'],
    [`redis-cli -h h --pass=${S} ping`, 'redis-cli -h h --pass=***'],
    [`redis-cli -a ${S} --pass x`, 'redis-cli -a ***'],
    [`redis-cli --pass ${S} -a x`, 'redis-cli --pass ***'],
    [`openssl aes-256-cbc -k ${S} -in f`, 'openssl aes-256-cbc -k ***'],
    [`openssl enc -aes-256-cbc -K ${S} -iv 00 -in f`, 'openssl enc -aes-256-cbc -K ***'],
    [`openssl enc -K${S} -in f`, 'openssl enc -K***'],
    [`openssl dgst -sha256 -hmac ${S} f`, 'openssl dgst -sha256 -hmac ***'],
    [`openssl dgst -sha256 -hmac${S} f`, 'openssl dgst -sha256 -hmac***'],
    [
      `openssl dgst -sha256 -mac HMAC -macopt key:${S} f`,
      'openssl dgst -sha256 -mac HMAC -macopt key:***',
    ],
    [
      `openssl mac -digest SHA256 -macopt hexkey:${S} HMAC`,
      'openssl mac -digest SHA256 -macopt hexkey:***',
    ],
    [`openssl mac -macopt "key:${S}" HMAC`, 'openssl mac -macopt "key:***'],
    [
      `openssl cms -EncryptedData_encrypt -secretkey ${S} -secretkeyid 01 -in f`,
      'openssl cms -EncryptedData_encrypt -secretkey ***',
    ],
    [`openssl cms -encrypt -pwri_password ${S} -in f`, 'openssl cms -encrypt -p***'],
    [`curl -d '{"password":"${S}"}' u`, `curl -d '{"password":***`],
    [`curl -d '{"client_secret": "${S}"}' u`, `curl -d '{"client_secret":***`],
    [`curl -b 'sid=${S}' u`, 'curl -b ***'],
    [`curl --cookie 'sid=${S}' u`, 'curl --cookie ***'],
    [`http u X-Api-Key:${S}`, 'http u X-Api-Key:***'],
  ])('masks %j', (command, expected) => {
    expect(maskSecrets(command)).toBe(expected);
  });

  it.each([
    'npm test',
    'mkdir -p dir && cp -p a b',
    'docker run -p 80:80 task-runner-service-long',
    'du disk-usage-report-folder',
    'git log --author=bob',
    'curl -H "Accept: application/json" http://localhost:4873/@types/node',
    'curl https://h/p?page=2',
    'curl "http://h:80" a@b',
    'sshpass --help',
    'docker login reg && docker run -p 80:80 img',
    'redis-cli -h h -p 6379 ping',
    'openssl enc -d -in f',
    'redis-cli --pipe < cmds',
    'redis-cli --pass',
    'openssl x509 -K -in f',
    'openssl dgst -sha256 f',
    'openssl dgst -sha256 -hmac',
    'openssl mac -digest SHA256 -macopt digest:SHA256 HMAC',
    'openssl dgst -sha256 f && echo -hmac x',
    'openssl cms -decrypt -secretkeyid 01 -in f',
    'openssl cms -verify -in f && echo -secretkey x',
    'openssl enc -d -in f && tar -K x',
    'curl -d \'{"name":"x"}\' u',
    'curl -b cookies.txt u',
    'curl -H "X-Request-Id: 1" u',
  ])('leaves %s unchanged', (command) => {
    expect(maskSecrets(command)).toBe(command);
  });

  it('never exposes part of a secret split by the processing bound', () => {
    const lead = `${'a '.repeat(MASK_INPUT_MAX_CHARS / 2 - 10)}https://bob:`;
    const masked = maskSecrets(`${lead}${S.repeat(5)}@host`);
    expect(masked).not.toContain('fake');
    expect(masked.endsWith('…')).toBe(true);
  });

  it.each([
    '-H ',
    '://a:',
    '--',
    'TOKEN',
    '"\\',
    'eyJ.',
    '?key',
    'Authorization:',
    'Authorization="',
    '"-p ',
    "'--token  ",
    'KEY[',
    '-u',
  ])('bounds a huge repetition of %j', (unit) => {
    const masked = maskSecrets(unit.repeat(MASK_INPUT_MAX_CHARS * 4));
    expect(masked.length).toBeLessThanOrEqual(MASK_INPUT_MAX_CHARS + 1);
  });
});

describe('maskUrlUserinfo', () => {
  it('masks userinfo and nothing else', () => {
    expect(maskUrlUserinfo(`https://bob:${S}@host --token abc`)).toBe(
      'https://***@host --token abc',
    );
  });
});
