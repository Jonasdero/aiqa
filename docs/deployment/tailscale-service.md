# AIQA behind Tailscale Serve

Run AIQA in service mode on loopback and let Tailscale Serve be the only network-facing entrypoint.

## Topology

AIQA must bind only to `127.0.0.1` (the default `AIQA_BIND_ADDRESS`). It is never exposed directly on
a LAN or tailnet interface. Tailscale Serve fronts the loopback listener and terminates TLS:

```sh
aiqa serve --mode service --port 3000
tailscale serve --https=443 3000
```

Set the exact public HTTPS origin used by browsers and remote clients:

```sh
AIQA_PUBLIC_URL=https://aiqa.<tailnet-host>
AIQA_ALLOWED_ORIGINS=https://aiqa.<tailnet-host>
AIQA_URL=https://aiqa.<tailnet-host>
```

`AIQA_PUBLIC_URL` controls secure session/CSRF cookies. `AIQA_ALLOWED_ORIGINS` is the service-mode
browser-origin allowlist. `AIQA_URL` is the remote CLI/MCP client base URL, not the listen address.

## HTTPS and tokens

The remote CLI and the MCP adapter reject `AIQA_URL=http://...` for non-loopback hosts. `AIQA_ALLOW_INSECURE_URL=1` is the only
override and explicitly sends the bearer token over cleartext HTTP. Tailscale Serve supplies the HTTPS
hop so the token does not cross the network in clear text.

Service mode also requires `AIQA_PUBLIC_URL` to start with `https://`, unless
`AIQA_ALLOW_INSECURE_COOKIES=1` is explicitly set for local testing. Without HTTPS, secure and
`__Host-` cookies do not work reliably.

## Trusted proxy and identity headers

Forwarded-header handling requires both settings:

```sh
AIQA_TRUST_TAILSCALE_HEADERS=1
AIQA_TRUSTED_PROXY_IPS=127.0.0.1,::1
```

`AIQA_TRUST_TAILSCALE_HEADERS` also accepts `true`. The proxy list is comma-separated; unset defaults to
`127.0.0.1` and `::1`.

Hard rule: `Tailscale-User-Login` and related headers LABEL an already-authenticated request; they never
AUTHORIZE it. They do not create a principal, grant a scope, mint a session, or replace
`Authorization: Bearer`. A token is always required. Both the opt-in and immediate-peer allowlist must
match, so a direct caller cannot spoof the label. Rate limiting still keys on the actual peer address;
traffic through one local Serve proxy is effectively instance-wide for the auth bucket.

## Tailscale grants and ACLs

Use Tailscale grants/ACLs to limit the Serve hostname to the operators, groups, or tagged devices that
need it. Avoid a tailnet-wide rule. Tailscale admission is only the outer boundary: AIQA scopes and
zones remain the authorization layer, and every request still needs an AIQA token. Removing tailnet/ACL
access is not immediate PAT revocation; revoke the PAT separately:

```sh
aiqa principal token revoke <token-id>
```
