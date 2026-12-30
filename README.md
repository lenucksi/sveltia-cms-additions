# Sveltia CMS Additions

Server-side additions to [Sveltia CMS](https://github.com/sveltia/sveltia-cms) that a single-page app can’t provide on its own: user management with roles, commits for users without a GitHub account, entry locking, showing who has an entry open, comments on entries, and credentials such as API keys shared with every user. It runs as a Cloudflare Worker registered as a GitHub App.

See the [documentation](https://sveltiacms.app/en/docs/additions) for what it does and how to use it with Sveltia CMS.

## Setting up

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sveltia/sveltia-cms-additions/tree/main/templates/cloudflare)

See [`docs/setup.md`](docs/setup.md) for deploying the Worker, connecting the CMS, the setup wizard and a security checklist.

## Self-hosted Bun runtime

This fork also runs the portable core on Bun with file-backed SQLite, native WebSockets, a scheduler, tenant databases and a broker authentication bridge. No Cloudflare bindings or GitHub App are required for the broker path.

### Build and run

Requires Bun 1.5.0 and Node.js 26 for the repository checks. The server dependencies are installed with `pnpm install`.

```sh
pnpm run build:bun
# Equivalent: bun build --compile ./bin/sveltia-additions-bun.js --outfile ./dist/sveltia-additions-bun
```

This produces the single executable `dist/sveltia-additions-bun` (about 156 MB; do not commit it). Configure it with environment variables and start it:

```sh
export ADMIN_SECRET="$(openssl rand -base64 32)"   # keeps this value out of logs and source
export DATA_DIR=/var/lib/sveltia-cms-additions/data
export PORT=8787
./dist/sveltia-additions-bun
```

The process handles `SIGINT` and `SIGTERM` gracefully, closing WebSockets, waiting for background tasks and closing SQLite databases. `./dist/sveltia-additions-bun --health` probes `http://127.0.0.1:${PORT}/health` and exits 0 or 1, for container health checks.

### Environment

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_SECRET` | required | Random secret that unlocks the setup wizard and wraps tenant data keys. |
| `DATA_DIR` | `./data` | Directory for `registry.sqlite` and `tenants/<id>.sqlite`; use `/data` in the container. |
| `PORT` | `8787` | HTTP port; use `0` for an ephemeral local port. |
| `BROKER_AUTH_ENABLED` | disabled | Set to `true` to enable `POST /v1/auth/broker`. See [`docs/broker-auth.md`](docs/broker-auth.md). |
| `BROKER_AUTH_USERS` | none | JSON map of GitHub IDs/logins to roles; also acts as an allowlist. |
| `BROKER_AUTH_DEFAULT_ROLE` | none | `viewer` or `editor` for GitHub accounts not listed in `BROKER_AUTH_USERS`. |
| `BROKER_AUTH_BOOTSTRAP_ADMIN` | `false` | Make the first broker-created user an admin when no active admin exists. |
| `GITHUB_REBUILD_TOKEN` | none | Server-side GitHub token with Actions write access for rebuild dispatch; never logged. |
| `GITHUB_REBUILD_TARGETS` | none | JSON map of tenant IDs to `{ repository, workflow?, ref? }` for GitHub workflow dispatch. |

`GET /health` returns `{ "status": "ok", "name": ..., "version": ... }` without touching a tenant database. `GET /version` is the core version and capability endpoint. The service reports email as unavailable when no mailer is configured; broker and password sign-in still work.

See [`docs/broker-auth.md`](docs/broker-auth.md) for the broker endpoint and CMS integration. Scheduled rebuild dispatch calls `POST /repos/<owner>/<repo>/actions/workflows/<workflow>/dispatches` with `{ "ref": "<ref>" }`; a missing token or target disables it with a warning when a rebuild is due.

### Container and Quadlet

Build the image from the repository root. Keep `VERSION` equal to the version in `package.json` and use the same value as the image tag:

```sh
podman build -f Containerfile \
  --build-arg VERSION=1.5.1 \
  --build-arg GIT_REVISION="$(git rev-parse HEAD)" \
  -t localhost/sveltia-cms-additions:1.5.1 .
podman run -d --name sveltia-cms-additions \
  -p 127.0.0.1:8787:8787 \
  -v sveltia-cms-additions-data:/data \
  -e ADMIN_SECRET="$(cat ~/.config/sveltia-cms-additions/admin-secret)" \
  localhost/sveltia-cms-additions:1.5.1
```

The image is built with Bun 1.5.0, compiles the single binary, and runs it as non-root user 65532 from a distroless runtime. The `/data` volume must be writable by UID 65532; a named volume starts with the ownership copied from the image. For a bind mount in rootless Podman, use `UserNS=keep-id:uid=65532,gid=65532` and a directory owned by your user, as in the Quadlet template at [`templates/quadlet/sveltia-cms-additions.container`](templates/quadlet/sveltia-cms-additions.container).

The Quadlet template expects an environment file at `~/.config/sveltia-cms-additions/env` (mode `0600`) with `ADMIN_SECRET` and any optional `BROKER_AUTH_*` / `GITHUB_REBUILD_*` values, and a data directory at `~/.local/share/sveltia-cms-additions`. Install it under `~/.config/containers/systemd/sveltia-cms-additions.container`, then run:

```sh
systemctl --user daemon-reload
systemctl --user start sveltia-cms-additions
systemctl --user status sveltia-cms-additions
```

Put Caddy in front of `http://127.0.0.1:8787`. Reverse proxy HTTP and WebSocket traffic for `/v1/socket` and tenant paths `/t/<id>/v1/socket`; Caddy’s `reverse_proxy` forwards upgrades and sets `X-Forwarded-Proto`/`X-Forwarded-For` from a loopback peer automatically. Add the CMS origin to Additions’ allowed domains through the setup wizard or Administration, and keep the service bound to loopback (`127.0.0.1`) rather than exposing port 8787 directly. Broker auth requires HTTPS.

### Backup and recovery

All persistent state is in `DATA_DIR`: `registry.sqlite` (tenant list and shared rate limits) and `tenants/<id>.sqlite` (each site’s users, settings, secrets, locks, comments and schedules). Back up the whole directory while the service is stopped, or copy the SQLite files with their `-wal`/`-shm` companions while running. Keep `ADMIN_SECRET` separately in a password manager: data keys are wrapped with it, and losing it locks encrypted settings and tokens. To restore, stop the service, restore `DATA_DIR`, start it with the same `ADMIN_SECRET`, and run the migration check by requesting `/version`. The compiled binary contains no state and can be replaced independently.

### Fork and upstream

This branch is `feat/task-175-bun-platform`. Keep the upstream remote for pulls and review changes in small commits so the Bun platform can be proposed upstream separately from fork-specific broker/deployment defaults:

```sh
git remote add upstream https://github.com/sveltia/sveltia-cms-additions.git
# or keep the existing upstream remote
git fetch upstream
git rebase upstream/main feat/task-175-bun-platform
```

The upstreamable part is mostly `lib/platforms/bun/`, the shared platform interfaces and the optional `dispatchRebuild` hook; fork-specific pieces are the broker auth configuration, rebuild env mapping, `Containerfile`, Quadlet template and this deployment documentation. Run `pnpm test --project node lib/platforms/bun` and `pnpm check` after rebasing. Cloudflare behavior remains the default and is covered by the existing test suite.

## Development

Use [pnpm](https://pnpm.io/) and the Node.js version in `.nvmrc`.

```sh
pnpm install
cp .dev.vars.example .dev.vars  # then set a throwaway local ADMIN_SECRET
pnpm dev                        # local Worker, with local Durable Object storage
pnpm test                       # tests on Cloudflare’s runtime and on Node
pnpm check                      # ESLint, Prettier, cSpell and audit
```

### Layout

- `lib/core/` is the app, which knows nothing of the platform it runs on or of GitHub. Its routes are in `routes/`, and every SQL query is in `store/`, one module per table, written with [Kysely](https://kysely.dev/) so it runs on any database Kysely supports. `jobs.js` holds the background jobs, and `git-provider.js` the interface Git providers implement.
- `lib/git/github/` is the GitHub adapter: the GitHub App, its tokens, signing in with GitHub, and the routes that set up and manage the app.
- `lib/platforms/cloudflare/` runs the app on Workers: a Durable Object per site, whose SQLite storage is the site’s database, with hibernating WebSockets for live updates and an alarm for the background jobs, and one more that lists the sites.
- `lib/platforms/memory/` keeps everything in one Node process, for the tests. It isn’t part of the package.
- `lib/platforms/bun/` is the self-hosted Bun platform: file-backed SQLite per tenant, HTTP server, scheduler, native WebSocket realtime, rate limits and optional GitHub rebuild dispatch. `bin/sveltia-additions-bun.js` is the CLI entrypoint.
- `lib/types.js` defines the `Platform` interfaces a platform implements: the site’s database, rate limits, a scheduler for the jobs, and live updates. A platform without live updates says so, and the tabs then send heartbeats instead; the CMS doesn’t poll yet.
- `migrations/` holds the schema, which each site’s database is migrated to on its first request after a deploy.
- `templates/cloudflare/` is the small wrapper that users deploy; it depends on the published `@sveltia/cms-additions` package. It has its own lockfile, so whenever its `package.json` changes, e.g. to bump the version after a release, run `pnpm install --lockfile-only` in that folder and commit `pnpm-lock.yaml` with it.
- `templates/quadlet/` holds the example Podman Quadlet for the Bun runtime. `Containerfile` builds the compiled binary into a distroless non-root image.
- `docs/broker-auth.md` documents the broker sign-in endpoint and its environment configuration.

[`docs/portability.md`](docs/portability.md) explains the design, and the plan for other platforms and Git providers.

### Tests

`pnpm test` runs two [Vitest](https://vitest.dev/) projects:

- `cloudflare` runs the tests in the Workers runtime, against the Worker and its Durable Objects: all of them except the in-memory platform’s.
- `node` runs the core’s tests, and the GitHub adapter’s, on the in-memory platform, along with the tests of the endpoints that stand in for live updates where a platform has none. The tests that need a Durable Object’s WebSockets or alarm only run on Cloudflare.

The tests reach the app through `lib/test/helpers.js`, which takes what depends on the platform from `lib/test/harness.js`; the `node` project swaps that for `harness.node.js`. A fake GitHub (`lib/test/fake-github.js`) answers GitHub’s API. To run one project, add its name, e.g. `pnpm test --project node`.

`pnpm test:live:gitea` tests the Gitea and Forgejo adapter against the real thing: it starts a Gitea and a Forgejo in Docker, seeds them with bot accounts, an organization and repositories, and runs the service against each, through setup, sessions, revocations and the sweep (`scripts/live/`). Add `--keep` to leave the containers running. `pnpm test:live:gitlab` does the same for the GitLab adapter with a GitLab CE, which takes a few minutes to start and about 4 GB of memory: it seeds a project in a subgroup with project access tokens and a user’s personal access token, and goes through setup, sessions, commits, group membership and the rotations.

## License

MIT
