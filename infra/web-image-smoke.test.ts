import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// deploy/ci/smoke-web-image.sh run for real against a FAKE `docker`. The fake runs the Dockerfile's own start-up script
// and, for a container that must serve, a real nginx (the Dockerfile's own default.conf and header snippet, with the
// image paths moved into a scratch directory and the port moved off 5173). What this proves: the smoke script passes
// a start-up script and nginx configuration that behave, and fails when the script accepts a bad value or the CSP is
// wrong. It does NOT prove that the image builds, that `docker run --network none --read-only ...` behaves like this,
// or anything about the nginx or sh of the real image. Skipped when nginx or curl is missing, or the machine will not let a
// process listen on a loopback port.

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(`${root}${rel}`, 'utf8');
const have = (cmd: string): boolean => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const nginxPath = ['/usr/sbin/nginx', '/usr/local/bin/nginx', '/usr/bin/nginx'].find(
  (p) => spawnSync('test', ['-x', p]).status === 0,
);
// The sandbox of some machines refuses to listen on a port: then the nginx part cannot run.
const canListen =
  spawnSync(process.execPath, [
    '-e',
    "require('net').createServer().on('error',()=>process.exit(1)).listen(0,'127.0.0.1',()=>process.exit(0))",
  ]).status === 0;
const available = nginxPath !== undefined && have('curl') && canListen;

const dockerfile = read('deploy/docker/web-app.Dockerfile');
const heredoc = (target: string, marker: string): string => {
  const start = dockerfile.indexOf(`<<'${marker}' ${target}\n`);
  if (start < 0) throw new Error(`no heredoc for ${target}`);
  const bodyStart = dockerfile.indexOf('\n', start) + 1;
  return dockerfile.slice(bodyStart, dockerfile.indexOf(`\n${marker}\n`, bodyStart));
};

/** The fake. $FAKE_DIR holds the Dockerfile's files; $FAKE_PORT is where nginx listens instead of 5173. */
const FAKE_DOCKER = `#!/bin/sh
echo "$*" >>"$FAKE_DIR/calls.log"
cmd="$1"; shift
case "$cmd" in
  run)
    detach=0; netnone=0; envs=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --rm | --read-only) shift ;;
        -d) detach=1; shift ;;
        --network) [ "$2" = none ] && netnone=1; shift 2 ;;
        --tmpfs | --cap-drop | --security-opt) shift 2 ;;
        -e) envs="$envs
$2"; shift 2 ;;
        *) break ;;
      esac
    done
    [ "$netnone" = 1 ] || { echo "fake docker: a test container must run with --network none" >&2; exit 97; }
    id="c$$-$(date +%s%N)"
    cdir="$FAKE_DIR/$id"; mkdir -p "$cdir/cfg" "$cdir/tmp"
    run_entry() { # the start-up script, as the image runs it, with the -e values
      (
        IFS='
'
        for kv in $envs; do [ -z "$kv" ] || export "$kv"; done
        unset IFS
        MAGNET_CONFIG_DIR="$cdir/cfg" /bin/sh "$FAKE_DIR/entrypoint.sh"
      )
    }
    if [ "$detach" = 0 ]; then
      run_entry; rc=$?
      [ "$rc" = 0 ] || exit $rc
      exec sleep 120   # a started container keeps running (nginx would follow)
    fi
    run_entry >"$cdir/log" 2>&1 || { echo "$id"; echo stopped >"$cdir/state"; exit 0; }
    sed -e "s#/tmp/magnet-config#$cdir/cfg#g" -e "s#/etc/nginx/security-headers.conf#$FAKE_DIR/security-headers.conf#g" \\
      -e "s#listen 5173;#listen 127.0.0.1:$FAKE_PORT;#" -e "s#root /usr/share/nginx/html;#root $FAKE_DIR/html;#" \\
      "$FAKE_DIR/default.conf" >"$cdir/site.conf"
    cat >"$cdir/nginx.conf" <<CONF
pid $cdir/nginx.pid;
error_log $cdir/error.log;
daemon on;
events {}
http {
  access_log off;
  client_body_temp_path $cdir/tmp/b; proxy_temp_path $cdir/tmp/p; fastcgi_temp_path $cdir/tmp/f;
  uwsgi_temp_path $cdir/tmp/u; scgi_temp_path $cdir/tmp/s;
  include $FAKE_DIR/mime.types;
  include $cdir/site.conf;
}
CONF
    "$NGINX_BIN" -c "$cdir/nginx.conf" -p "$cdir" >>"$cdir/log" 2>&1 || { echo stopped >"$cdir/state"; echo "$id"; exit 0; }
    echo running >"$cdir/state"
    echo "$id" ;;
  exec)
    id="$1"; shift
    [ "$1" = curl ] || { echo "fake docker: unexpected exec" >&2; exit 98; }
    shift
    args=""
    for a in "$@"; do
      case "$a" in http://127.0.0.1:5173*) a="http://127.0.0.1:$FAKE_PORT\${a#http://127.0.0.1:5173}" ;; esac
      set -- "$@" "$a"; shift
    done
    exec curl "$@" ;;
  inspect) [ "$(cat "$FAKE_DIR/$3/state" 2>/dev/null)" = running ] && echo true || echo false ;;
  logs) cat "$FAKE_DIR/$1/log" 2>/dev/null ;;
  rm)
    shift   # -f
    for id in "$@"; do
      [ -f "$FAKE_DIR/$id/nginx.pid" ] && kill "$(cat "$FAKE_DIR/$id/nginx.pid")" 2>/dev/null
    done
    exit 0 ;;
esac
exit 0
`;

const dirs: string[] = [];

/** Stops every nginx a call of `smoke()` started in `dir`. */
function stopNginx(dir: string): void {
  for (const pid of spawnSync('sh', ['-c', `cat ${dir}/*/nginx.pid 2>/dev/null`], {
    encoding: 'utf8',
  })
    .stdout.split('\n')
    .filter(Boolean)) {
    spawnSync('kill', [pid]);
  }
}

afterAll(() => {
  for (const d of dirs) {
    stopNginx(d);
    rmSync(d, { recursive: true, force: true });
  }
});

/**
 * A loopback port the OS has just handed out (listen on 0, read the port, close). A guess such as `45100 + pid % 400`
 * collides with whatever else runs on the machine (a parallel test worker, another job): nginx then fails with
 * "Address already in use". A port the OS assigned is free now, and the OS does not assign one again while a
 * container of this file still listens on it. The window between closing here and nginx binding is not zero, but it
 * is a few milliseconds, not the whole run.
 */
function freePort(): number {
  const r = spawnSync(
    process.execPath,
    [
      '-e',
      "const s=require('net').createServer();s.on('error',()=>process.exit(1));" +
        "s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close(()=>process.exit(0))})",
    ],
    { encoding: 'utf8' },
  );
  const port = Number(r.stdout);
  if (r.status !== 0 || !Number.isInteger(port) || port < 1) {
    throw new Error(`could not get a free port from the OS: ${r.stderr}`);
  }
  return port;
}

/** Runs the smoke script against the fake. `entrypoint` replaces the image's start-up script (to simulate a bug). */
function smoke(opts: { entrypoint?: string; csp?: (conf: string) => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-smoke-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'html'));
  writeFileSync(join(dir, 'html/index.html'), '<!doctype html><html><body>magnet</body></html>\n');
  writeFileSync(join(dir, 'html/healthz.json'), '{"status":"ok"}\n');
  writeFileSync(join(dir, 'mime.types'), 'types { text/html html; application/json json; }\n');
  writeFileSync(
    join(dir, 'entrypoint.sh'),
    opts.entrypoint ?? heredoc('/docker-entrypoint.d/40-magnet-config.sh', 'ENTRYPOINT'),
  );
  writeFileSync(join(dir, 'default.conf'), heredoc('/etc/nginx/conf.d/default.conf', 'EOF'));
  writeFileSync(
    join(dir, 'security-headers.conf'),
    heredoc('/etc/nginx/security-headers.conf', 'EOF'),
  );
  writeFileSync(join(dir, 'bin/docker'), FAKE_DOCKER);
  chmodSync(join(dir, 'bin/docker'), 0o755);
  const port = freePort();
  const result = spawnSync('bash', [`${root}deploy/ci/smoke-web-image.sh`, 'magnet-web-app:test'], {
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
      FAKE_DIR: dir,
      FAKE_PORT: String(port),
      NGINX_BIN: nginxPath ?? '',
      SMOKE_WAIT_S: '10',
      SMOKE_RUN_TIMEOUT_S: '2',
    },
  });
  // A container that was meant to stay up (the "accepts every value" case) must not hold its port until afterAll.
  stopNginx(dir);
  return { ...result, calls: readFileSync(join(dir, 'calls.log'), 'utf8') };
}

describe.skipIf(!available)('deploy/ci/smoke-web-image.sh against a fake docker', () => {
  it('passes for the image start-up script and nginx configuration, and runs every container with no network', () => {
    const r = smoke();
    expect(r.stderr).toBe('');
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('smoke: all checks passed');
    expect(r.stdout).toContain('VITE_PLATFORM_WS_URL refused');
    expect(r.stdout).toContain('/config.js is not cacheable');
    for (const line of r.calls.split('\n').filter((l) => l.startsWith('run '))) {
      expect(line, line).toContain('--network none');
    }
  });

  it('fails when the start-up script accepts every value', () => {
    const lax = heredoc('/docker-entrypoint.d/40-magnet-config.sh', 'ENTRYPOINT').replace(
      /^check\(\) \{/m,
      'check() { return 0; }\nunused() {',
    );
    const r = smoke({ entrypoint: lax });
    expect(r.status).toBe(1);
    // A start that accepts a bad value goes on to serve, so the container is still running when the test gives up.
    expect(r.stderr).toContain('did not stop the container');
  }, 60_000);

  it('fails when the refusal message shows the value', () => {
    const leaky = heredoc('/docker-entrypoint.d/40-magnet-config.sh', 'ENTRYPOINT').replace(
      'is not an acceptable value',
      'is not an acceptable value: $2',
    );
    const r = smoke({ entrypoint: leaky });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the message shows the value');
  });

  it('fails when the start-up script drops an origin from connect-src', () => {
    const noWs = heredoc('/docker-entrypoint.d/40-magnet-config.sh', 'ENTRYPOINT').replace(
      '"${VITE_PLATFORM_API_URL:-}" "${VITE_PLATFORM_WS_URL:-}" ',
      '"${VITE_PLATFORM_API_URL:-}" ',
    );
    const r = smoke({ entrypoint: noWs });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('connect-src lists the WebSocket origin');
  });

  it('refuses a call without an image and an image that looks like an option', () => {
    for (const args of [[], ['--privileged']]) {
      const r = spawnSync('bash', [`${root}deploy/ci/smoke-web-image.sh`, ...args], {
        encoding: 'utf8',
      });
      expect(r.status).toBe(2);
    }
  });
});
