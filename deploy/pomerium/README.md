# Pomerium remote access proof

Local Docker Compose proof of an identity-aware front door. Pomerium is the access layer. T3 Code is the web consumer. A separate Linux container, with sshd, mosh, tmux, and a stand-in agent TUI, is the terminal consumer. That container does not run T3 Code.

Seeded Keycloak users, passwords, and the OIDC client secret live in `realm/pomerium-realm.json`. They are fixture accounts for this proof (`dev@example.com`, `web-only@example.com`, `outsider@example.com`). Do not reuse them anywhere else.

## One command

```sh
deploy/pomerium/test/run.sh
```

That brings the stack up, logs in as each seeded user, checks the HTTP route, the opt-in JWT session, and native SSH, then tears the stack down. `deploy/pomerium/up` and `deploy/pomerium/down` start and stop it without the assertions.

`up` generates a local CA, Pomerium's signing key, and SSH host keys under `deploy/pomerium/.local/` (gitignored). On this VM, containers on a bridge cannot reach each other, so Compose uses the host network. Pomerium listens on TCP 443, UDP 443, and TCP 2222. The target's sshd listens on TCP 22022 and mosh on UDP 60001, both on the host, and Pomerium is the only intended client.

Personas:

| User                 | Groups          | Web route | SSH and Mosh |
| -------------------- | --------------- | --------- | ------------ |
| dev@example.com      | developers, web | allow     | allow        |
| web-only@example.com | web             | allow     | deny         |
| outsider@example.com | outsiders       | deny      | deny         |

T3 Code runs on the host at `0.0.0.0:3773` with `T3CODE_POMERIUM_TRUST=true`, because the server has native modules and is not published as an image. Pomerium reaches it at `host.docker.internal:3773`. Trust is off unless those variables are set. A valid `X-Pomerium-Jwt-Assertion` (`iss` and `aud` are `t3.localhost.pomerium.io`, signature checked against Pomerium's JWKS) becomes a normal browser session. A missing or invalid assertion does not.

## Terminal

```sh
ssh agent@shell@127.0.0.1 -p 2222
deploy/pomerium/pmosh
```

`pmosh` opens the native SSH route, starts `mosh-server` on UDP 60001, starts `pomerium-cli udp` on `127.0.0.1:60002`, and runs `mosh-client` with `MOSH_KEY`. The local port is 60002 because this proof runs the target on the same machine as the client. It kills the local UDP listener on exit.

`pomerium-cli udp` has no flag to choose HTTP/2 or HTTP/3. It tries QUIC first. If nothing is listening on UDP 443 it waits about 5 seconds, logs `http3 tunneler failed`, and connects with HTTP/2. `up` defaults `POMERIUM_CODEC` to `http3`, which makes Pomerium listen on UDP 443 so that first attempt succeeds. Set `POMERIUM_CODEC=auto` to force the fallback.

The T3 route sets `allow_websockets: true` and does not set `timeout` or `idle_timeout`. Pomerium then disables both for that route.

## Homelab manifests

`deploy/pomerium/k8s` is a kustomize bundle for a cluster this environment cannot reach. It is not applied here.

Assumptions:

- The cluster can create a LoadBalancer that forwards TCP 443, UDP 443, and TCP 4022. The default Pomerium ingress Service does not listen for UDP, and the published HTTP/3 overlays target EKS and GKE, so a homelab load balancer has to be checked.
- DNS names in the sample (`*.example.lab`) are placeholders. Replace them, and issue a certificate the phone and `pomerium-cli` trust. The manifests mount no TLS files and no SSH user CA. Generate those the same way `up` does, and mount them before the pods start.
- Keycloak is the identity provider. The kustomization generates the realm ConfigMap from `realm/pomerium-realm.json`.
- T3 Code is not a pod in this bundle. Point the HTTP route at the host that actually runs `t3 serve` with the trust variables set. The audience and issuer must be that route's hostname.
- The target image `pomerium-proof-target:local` is the image built from `target/`. Load it onto the cluster. Mount Pomerium's user CA public key at `/etc/pomerium/user_ca.pub`.
- `codec_type: http3` makes Pomerium listen for QUIC on UDP 443 and keep HTTP/2 on TCP 443.

## Layout

- `docker-compose.yml` Pomerium v0.34.3, Keycloak 26.0.7, the Verify service, and the target.
- `pomerium.yaml.tpl` routes. `up` writes the codec into `.local/pomerium.yaml`.
- `pmosh` client wrapper.
- `test/run.sh` the persona suite.
