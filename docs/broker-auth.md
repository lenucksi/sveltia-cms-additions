# Broker authentication

Self-hosted Bun deployments can sign in to Sveltia CMS Additions with the GitHub OAuth broker the CMS already uses, for example `decapcms-oauth2` at `auth.web.internal`, instead of a GitHub App or a second Additions password. The CMS keeps the GitHub access token from the broker for repository calls and sends it once to Additions to get a normal Additions session for users, roles, audit, locks, comments and tenants.

No GitHub App is created or installed for this path. Additions verifies the GitHub token with `GET https://api.github.com/user` and does not store the token. The CMS keeps using the broker’s GitHub token for repository writes and refreshes it through the broker as before.

## Endpoint

`POST <additions-base-url>/v1/auth/broker`

Requirements:

- The request must arrive over HTTPS. Direct TLS works; behind a loopback reverse proxy such as Caddy, Additions trusts `X-Forwarded-Proto: https` from the loopback peer.
- The CMS origin must be in Additions’ allowed domains, as it already is for normal API calls.
- The request body is JSON: `{ "access_token": "<GitHub OAuth user access token>" }`.
- No `Authorization` header or cookie is needed. The GitHub token is only sent to GitHub and is never logged, stored or returned.

Successful response (`200`):

```json
{
  "session_token": "<Additions bearer session token>",
  "user": {
    "id": "…",
    "username": "octocat",
    "name": "The Octocat",
    "email": null,
    "role": "editor",
    "disabled": false,
    "must_change_password": false,
    "created_at": "…"
  }
}
```

Send `Authorization: Bearer <session_token>` to Additions on subsequent calls. The response shape matches `POST /v1/auth/sign-in`. `GET /v1/auth/session` also works with the session and returns `"git": null` while no GitHub App connection is set up; this is expected for broker deployments because repository writes use the CMS’s broker token.

Errors use the normal Additions JSON error shape:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | Body or `access_token` is missing or malformed. |
| 401 | `invalid_github_token` | GitHub rejected the token (expired, revoked or invalid). |
| 403 | `https_required` | Request wasn’t HTTPS. |
| 403 | `not_invited` | GitHub account isn’t allowed by the broker configuration. |
| 403 | `user_disabled` | Matching Additions user is disabled. |
| 404 | `broker_auth_disabled` | Broker authentication isn’t enabled or configured. |
| 409 | `broker_provider_unsupported` | The site’s Git provider isn’t GitHub. |
| 429 | `too_many_attempts` | Per-client rate limit reached (30 attempts per 10 minutes). |
| 502 | `github_unavailable` | GitHub couldn’t be reached or answered with an unexpected error. |
| 503 | `broker_auth_misconfigured` | `BROKER_AUTH_*` settings are invalid. |

GitHub profile fields used: immutable numeric `id`, `login` and optional `name`. Additions matches accounts by `(provider = github, external_id = GitHub id)`; an administrator can therefore link or change a user’s GitHub account in Administration.

## Configuration

Broker authentication is disabled unless `BROKER_AUTH_ENABLED=true` is set in the Additions process environment. The Bun server passes these variables to the core app. All of them are read only from the process environment, not from a tenant database or UI.

| Variable | Required | Description |
| --- | --- | --- |
| `BROKER_AUTH_ENABLED` | Yes | Must be `true` to enable the endpoint. Otherwise `/v1/auth/broker` answers `404 broker_auth_disabled`. |
| `BROKER_AUTH_USERS` | No | JSON object mapping GitHub numeric IDs (preferred) or logins (case-insensitive) to `admin`, `editor` or `viewer`. Works as an allowlist when no default role is set. |
| `BROKER_AUTH_DEFAULT_ROLE` | No | `editor` or `viewer`. When set, GitHub accounts not listed in `BROKER_AUTH_USERS` are allowed and provisioned with this role. Omit to allow listed accounts only. |
| `BROKER_AUTH_BOOTSTRAP_ADMIN` | No | `true` makes the first broker-provisioned user an `admin` when the site has no active admin. Use only while bootstrapping a fresh site, or map an admin explicitly. |

A numeric key in `BROKER_AUTH_USERS` matches GitHub’s immutable user ID and takes precedence over a login key. An explicit map value determines the role when Additions creates the user; once a user exists, roles changed in Administration remain authoritative on later exchanges. Disabled users are rejected with `user_disabled`, and the allowlist is checked on every exchange.

Example for a fresh tenant with one owner and unlisted editors:

```sh
BROKER_AUTH_ENABLED=true
BROKER_AUTH_USERS='{"42424242":"admin"}'
BROKER_AUTH_DEFAULT_ROLE=editor
```

First-admin bootstrap without listing an ID:

```sh
BROKER_AUTH_ENABLED=true
BROKER_AUTH_BOOTSTRAP_ADMIN=true
BROKER_AUTH_DEFAULT_ROLE=viewer
```

The first GitHub account to exchange a token becomes the site’s admin. Turn `BROKER_AUTH_BOOTSTRAP_ADMIN` off or use an explicit `BROKER_AUTH_USERS` entry before opening the service to other users.

## CMS integration

After the CMS completes the existing broker popup login and has a GitHub access token:

1. `POST <additions-base-url>/v1/auth/broker` with `{ "access_token": "<GitHub token>" }` (HTTPS, from the allowed CMS origin).
2. Keep the returned `session_token` for Additions API calls; keep the GitHub token from the broker for repository API calls.
3. Send `Authorization: Bearer <session_token>` to Additions routes such as `/v1/auth/session`, `/v1/users`, `/v1/locks`, `/v1/comments`, `/v1/audit`, `/v1/builds` and `/v1/schedules`.
4. On sign-out, call `POST /v1/auth/sign-out` with the Additions session token and clear the broker GitHub token as before.
5. On Additions error, clear the Additions session token; content editing through the broker’s GitHub token still works. A `403 not_invited` or `403 user_disabled` means the Additions session won’t be issued for that GitHub account.

`GET /v1/auth/session` does not mint GitHub tokens for broker sessions. The CMS must not switch its GitHub backend token to the Additions session; it should keep using the token obtained from the broker.
