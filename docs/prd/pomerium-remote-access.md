# Remote access with Pomerium

Plan for a proof of concept. No product code in this change.

Pomerium is the access layer. It is tool-agnostic: a route is a policy in front of some process on a private network. This proof has two consumers of that layer.

1. **Web.** T3 Code, through a Pomerium HTTP route. Browser, phone, and the desktop app talk to T3 Code's existing HTTP and WebSocket server.
2. **Terminal.** Any agent TUI, through Pomerium native SSH plus Mosh over a Pomerium UDP route. Claude Code, Codex CLI, and the rest, ideally inside tmux. This path does not run, pair with, or depend on T3 Code. It is for terminal-first users who never open T3 Code.

[Theo's note on SSH as a TUI transport](https://x.com/theo/status/2132012698011615618): SSH forwards raw escape sequences and does not diff frames, and the labs' remote-control features are worse. The idea is to keep a fast transport and put identity in front of it. [Terminal-first users who still like T3 Code](https://x.com/typecraft_dev/status/2132227464088666336) are the second consumer, not a special case of the first.

## Problem

A self-hosted agent host is reachable today by opening a port, sharing a key, or using a vendor tunnel. Opening a port has no SSO, no central revocation, and weak audit. SSH keys do not expire when someone leaves, and SSH is a poor way to paint a TUI. A vendor remote-control channel is tied to that vendor's client.

The host should stay on a private network. Clients should authenticate with an identity provider, hit a policy, and lose access when that policy or session is revoked. Someone should be able to see who was allowed in.

## Goals

- Reach a private host without publishing its ports on the internet. Pomerium is the only process with a public listener.
- SSO from an OIDC provider, instead of long-lived keys as the front door.
- A policy per route (who can open the web UI, who can SSH, who can open the Mosh tunnel).
- Revocation that drops the proxied connection when a Pomerium session ends. Whether an already-running Mosh session dies is a phase 1 test.
- An audit trail of allow and deny decisions.
- A fast path for TUIs (Mosh) next to the web path (T3 Code's own WebSocket UI).

## Non-goals

- Teaching T3 Code to accept a Pomerium JWT as a session. Phase 1 keeps T3 Code's own pairing behind the proxy. That double login is a test, and a later product decision.
- Replacing T3 Connect, Tailscale Serve, LAN pairing, or desktop-managed SSH.
- Installing T3 Code on the terminal host. The SSH and Mosh routes must work on a machine that has never run `t3`.
- Enterprise-only policy (groups, time of day, directory sync). The proof uses Core email rules.
- A Pomerium route per preview port, thread, or guest link.
- Changing upstream `pingdotgg/t3code`.

## Access layer

Pomerium runs on a server, not on the laptop that holds the source trees. An OIDC provider sits beside it. Target hosts stay on a private network Pomerium can route to. Clients only dial Pomerium.

Phase 1 collapses those boxes onto one laptop so the routes can be proven before the homelab. The shape does not change.

```mermaid
flowchart TB
  subgraph clients [Clients]
    browser[Browser and phone]
    term[ssh and pomerium-cli]
  end

  subgraph edge [Server]
    idp[OIDC provider]
    proxy[Pomerium]
  end

  subgraph private [Private network]
    t3[T3 Code HTTP and WebSocket]
    box[Linux host with sshd and mosh]
  end

  browser -->|HTTPS| proxy
  term -->|SSH and UDP over HTTPS| proxy
  proxy --> idp
  proxy -->|HTTP| t3
  proxy -->|SSH and UDP| box
```

The web box is one consumer. The Linux host is the other. They share Pomerium and the identity provider. They do not share a process, a port, or a session.

## What T3 Code exposes today

This section is only about the web consumer. The terminal consumer does not use any of it.

T3 Code is a GUI. The desktop app is Electron and bundles the server. The web UI is the same frontend, served by that server or opened from `app.t3.codes` as a client. Mobile is a React Native client. There is no T3 Code TUI. The integrated terminal is a PTY on the host, streamed over the WebSocket, which is a different thing from SSH or Mosh. Provider CLIs (Claude Code, Codex, and others) are child processes of the server when T3 Code launches them. People who run those CLIs themselves are the terminal consumer above.

The server is one HTTP listener. Default port is 3773 (`DEFAULT_PORT` in `apps/server/src/config.ts`). It serves the built web UI, the HTTP API, and WebSocket upgrades on `GET /ws`. Desktop mode binds `127.0.0.1`. `t3 serve --lan` or a background service on a private network binds `0.0.0.0`. `t3 serve --host` picks an address explicitly.

Auth belongs to the environment, not to the route. A one-time pairing link (`/pair#token=...`) becomes a session. Browsers send an httpOnly cookie. Bearer and DPoP clients mint a short-lived WebSocket ticket over authenticated HTTP, so the long-lived token is not in the socket URL. Every RPC checks a scope. Sessions are revoked from Sharing and access or `t3 auth session revoke`.

An opt-in setting, off by default, reads `X-Pomerium-Jwt-Assertion` on `GET /api/auth/session` and exchanges a valid assertion for that same browser cookie. With the setting off, the header is ignored. See [Mobile clients](#mobile-clients) for why that cookie does not sign in the native app.

The server already expects a TLS-terminating proxy in front of loopback, which is how Tailscale Serve and T3 Connect's tunnel reach it:

- `X-Forwarded-Proto: https` is honored when building request URLs (`apps/server/src/requestUrl.ts`) and when deciding the session cookie's `Secure` flag (`apps/server/src/auth/http.ts`). Pomerium sets that header from the client connection when `xff_num_trusted_hops` is unset or 0 ([X-Forwarded-For settings](https://www.pomerium.com/docs/reference/x-forwarded-for-settings)).
- `X-Forwarded-For` is trusted only when the TCP peer is loopback (`apps/server/src/auth/utils.ts`). In Compose, Pomerium's connection comes from the bridge network, so T3 Code will record the proxy's address as the client. On a single host, proxying to `127.0.0.1` makes the peer loopback and the forwarded address is trusted.

Where the proxy sits for the web consumer: TLS ends at Pomerium, upstream is `http://<t3>:3773`, and T3 Code is not published on the host. That is the same seat as Tailscale Serve.

Other remote paths, left as they are: T3 Connect (outbound tunnel, Clerk at the relay, clients dial the tunnel hostname), LAN pairing, Tailscale HTTPS, and desktop-managed SSH that copies a T3 Code runtime onto a Linux or Apple Silicon Mac and port-forwards. None of those is the terminal-consumer path.

## Routes

Hostnames in the local proof use `*.localhost.pomerium.io`. Pomerium publishes DNS for that zone to `127.0.0.1` ([Kubernetes quickstart](https://www.pomerium.com/docs/deploy/k8s/quickstart)).

Pin Pomerium at v0.32 or newer. UDP and `codec_type: http3` exist from v0.29. Native SSH exists from v0.30, and v0.32 uses the authorization-code OAuth flow ([native SSH](https://www.pomerium.com/docs/capabilities/native-ssh-access)).

### Web: T3 Code

One HTTP route. `allow_websockets` defaults to false and must be turned on, or `GET /ws` never upgrades ([timeouts](https://www.pomerium.com/docs/reference/routes/timeouts)). `pass_identity_headers` sends `X-Pomerium-Jwt-Assertion` and `X-Pomerium-Claim-*` ([per-route setting](https://www.pomerium.com/docs/reference/routes/pass-identity-headers-per-route)). A signing key is required for that JWT. Pomerium mints its own JWT and does not forward the identity provider's ID token ([JWT verification](https://www.pomerium.com/docs/get-started/fundamentals/core/jwt-verification)). T3 Code ignores the header. The header is there so the double-login test can see identity arrive and stop.

`preserve_host_header: true` keeps the public hostname on the upstream request. Pomerium otherwise rewrites `Host` to the host in the `to` URL ([headers](https://www.pomerium.com/docs/reference/routes/headers)). T3 Code builds redirects and the cookie decision from that request URL.

```yaml
- from: https://t3.localhost.pomerium.io
  to: http://t3:3773
  preserve_host_header: true
  pass_identity_headers: true
  allow_websockets: true
  policy:
    - allow:
        and:
          - email:
              is: user@example.com
```

Expected login, on purpose: Pomerium redirects to the identity provider, then T3 Code still asks for a pairing code. Logging out of Pomerium blocks the proxy and does not revoke the T3 Code session. Revoking the T3 Code session does not log the user out of Pomerium. The [Pomerium Verify](https://www.pomerium.com/docs/integrations/user-identity/oidc) container is the easy way to see the JWT before looking at T3 Code's logs.

For a websocket route, Pomerium sets the route timeout and the idle timeout to unlimited unless they are configured ([timeouts](https://www.pomerium.com/docs/reference/routes/timeouts)). A global stream idle timeout still exists (`timeout_idle`) and a route can only disable it, not exceed it ([connections](https://www.pomerium.com/docs/internals/connection)). Measure a live `/ws` anyway. A later load balancer can add its own idle timer.

### Terminal: SSH

Native SSH is a separate listener, `ssh_address`, default port 22 ([native SSH](https://www.pomerium.com/docs/capabilities/native-ssh-access)). Use another port when 22 is taken, for example `0.0.0.0:2222` on the laptop. The upstream is `sshd` on the terminal host. The host trusts Pomerium's user CA (`TrustedUserCAKeys`). The client is ordinary `ssh`:

```text
ssh <linux-user>@shell@127.0.0.1 -p 2222
```

The route name is the middle label (`from: ssh://shell`). The first connection opens a browser login and stores a [client binding](https://www.pomerium.com/docs/internals/client-binding) from that SSH key to the OIDC user. Later connections reuse it until the session timeout (cookie lifetime, default 14 hours, capped at 48 hours). Policy runs on every connection. v0.32 and newer need an identity provider with authorization-code OAuth. Device-code is the older SSH flow.

```yaml
ssh_address: "0.0.0.0:2222"
ssh_user_ca_key_file: /pomerium/pomerium_user_ca_key
ssh_host_key_files:
  - /pomerium/pomerium_ssh_host_ed25519_key

- from: ssh://shell
  to: ssh://target:22
  policy:
    - allow:
        and:
          - email:
              is: user@example.com
```

This session is a normal login on the target. Start tmux there and run the agent TUI inside it. Reattach with a new SSH login if the TUI's session is still alive. No T3 Code binary, port, or pairing is involved.

Revoking the client binding at `/.pomerium/session_binding_info` terminates SSH connections that used that key. Logout revokes every binding for the user and terminates those connections. Both behaviors are documented for SSH. Confirm them in phase 1 as the control for the Mosh test.

Most Core policy works on SSH (`email`, `domain`, `user`, `claim`), plus SSH criteria such as `ssh_username` and `ssh_publickey`. `groups` and time-of-day rules are Enterprise.

### Terminal: Mosh

Mosh is the fast TUI transport. Pomerium does not speak Mosh. It carries Mosh's UDP through [CONNECT-UDP](https://www.pomerium.com/docs/capabilities/non-http/udp) (v0.29 and newer).

On the target, from the SSH session above, start `mosh-server` on one fixed UDP port. The SSH session is the bootstrap: it is how the client learns `MOSH_KEY`. The Pomerium route is UDP:

```yaml
- from: udp+https://mosh.localhost.pomerium.io:60001
  to: udp://target:60001
  policy:
    - allow:
        and:
          - email:
              is: user@example.com
```

The port in `from` selects the route. The packets arrive on Pomerium's HTTPS address, port 443 by default, not on 60001 ([UDP](https://www.pomerium.com/docs/capabilities/non-http/udp)). HTTP-only route settings, including `set_request_headers` and identity headers, do nothing on a UDP route.

On the client, `pomerium-cli udp` listens on loopback and tunnels to that route. `--listen` defaults to `127.0.0.1:0` ([clients](https://www.pomerium.com/docs/deploy/clients)). Pin it so the wrapper has a stable port:

```text
pomerium-cli udp --listen 127.0.0.1:60001 mosh.localhost.pomerium.io:60001
```

The first connection goes through Pomerium's HTTP login. A small wrapper then runs `mosh-client` against `127.0.0.1` and that local port, with `MOSH_KEY` from the SSH bootstrap. Check the port flag against the `mosh` package in the image when the wrapper is written. The wrapper is part of this proof. It is not a Pomerium feature.

`codec_type: http3` is the setting Pomerium recommends when proxying UDP. It opens a UDP listener for QUIC and keeps a TCP listener for HTTP/1.1 and HTTP/2, and it advertises HTTP/3 with `Alt-Svc` ([codec type](https://www.pomerium.com/docs/reference/codec-type), [connections](https://www.pomerium.com/docs/internals/connection)). Default `auto` is HTTP/1.1 or HTTP/2. Phase 1 compares the two. The latency difference is not documented. It is a measurement.

For a UDP route, Pomerium disables the route timeout and the idle timeout unless they are set ([timeouts](https://www.pomerium.com/docs/reference/routes/timeouts)).

### Unsecured Mosh

Skip the UDP route and publish `mosh-server`'s UDP port. SSH can still be the Pomerium SSH route, or plain SSH.

Tradeoffs, which are the reason for the UDP route:

- The UDP port is open to anything that can route to the host.
- `MOSH_KEY` is the capability. Pomerium cannot revoke that session, because Pomerium is not on the path. Mosh itself has no identity-provider logout.
- After the SSH login that printed the key, nothing in Pomerium audits the Mosh session. Pomerium's audit of an SSH login is the authorization log for that connection only ([audit logs](https://www.pomerium.com/docs/capabilities/audit-logs)).

Use this variant in phase 1 as a baseline for keystroke latency, on a port that is published only to the laptop.

## Deployment

### Phase 1: the laptop, Docker Compose

Everything runs on Nick's laptop. One Compose project:

| Service    | Role                                                         | Published on the laptop              |
| ---------- | ------------------------------------------------------------ | ------------------------------------ |
| `pomerium` | Proxy, v0.32 or newer                                        | TCP 443, UDP 443, TCP 2222           |
| `keycloak` | OIDC. See the identity choice below                          | TCP 8080, for the admin console only |
| `verify`   | Shows the Pomerium JWT                                       | none                                 |
| `t3`       | Web consumer. `t3 serve --host 0.0.0.0 --port 3773`          | none                                 |
| `target`   | Terminal consumer. `sshd`, `mosh-server`, `tmux`. No T3 Code | none                                 |

Give Verify the route from the Keycloak guide: `https://verify.localhost.pomerium.io` to `http://verify:8000`, with `pass_identity_headers: true`. The repo does not publish a container image. Build a small image that runs the `t3` CLI, and put it on the Compose network only.

`*.localhost.pomerium.io` resolves to `127.0.0.1`, so a browser on the laptop hits Pomerium. A phone does not. The phone's `localhost` is the phone.

Identity provider, two documented options:

- **Keycloak** is the phase 1 default. The [Keycloak guide](https://www.pomerium.com/docs/integrations/user-identity/oidc) is a Compose file: `idp_provider: oidc`, provider URL `http://keycloak.localhost.pomerium.io:8080/realms/Pomerium`, redirect `https://authenticate.localhost.pomerium.io/oauth2/callback`. It stays on the laptop and has no session-length surprise beyond what Keycloak is configured for.
- **Hosted authenticate** works without a client id. It is the default when `authenticate_service_url` is unset ([authentication](https://www.pomerium.com/docs/capabilities/authentication)). Native SSH needs two extra settings: `authenticate_service_url: https://authenticate.localhost.pomerium.io` and `idp_provider: hosted`. Limits that matter here: sign-in is email and password, Google, or GitHub; sessions last about an hour and cannot be refreshed; there is no uptime commitment; Pomerium collects IP address, OS version, the internal domain, and session email, name, and domain. Fine for a shorter first pass. Poor if the Mosh test needs to stay up.

Certificates: `mkcert "*.localhost.pomerium.io"`, as in the Kubernetes quickstart, so the laptop browser trusts the proxy. The Keycloak guide also points at the self-signed interstitial ([troubleshooting](https://www.pomerium.com/docs/internals/troubleshooting)). Whether `pomerium-cli` trusts an mkcert CA without an extra flag is not stated in the docs. That is a phase 1 result to write down.

Publish UDP 443 only when `codec_type: http3` is on. Pomerium then listens for QUIC on that UDP port and still serves HTTP/2 on TCP 443.

### Phase 2: the homelab Kubernetes cluster

Same two consumers. Pomerium moves off the laptop onto the cluster Nick already runs. Targets stay on the private network (pods, or hosts the cluster can route to). Clients are his laptop, his phone, and a second network when he roams.

Use the [ingress controller](https://www.pomerium.com/docs/deploy/k8s/install). The install doc lists Kubernetes 1.19 or newer, PostgreSQL 11 or newer, and a certificate manager such as cert-manager. Pin the kustomize ref the doc names (currently `0-34-0`), not `main`.

The default `pomerium-proxy` Service is a LoadBalancer on TCP 80 and TCP 443. HTTP is redirected to HTTPS. That is not enough for this proof:

- UDP 443 for HTTP/3. Published overlays exist for an AWS NLB (`config/http3-eks`) and a GKE external load balancer (`config/http3-gke`). A homelab load balancer is neither. Add a UDP port to the Service and set `codec_type: http3`. Whether MetalLB or his specific load balancer actually forwards UDP 443 is a phase 2 result.
- The SSH listener. `config/ssh` enables it on TCP 4022. Expose that TCP port on the same Service. In-cluster SSH routes use the `ingress.pomerium.io/ssh_upstream: "true"` annotation, `pathType: ImplementationSpecific`, and no path ([ingress](https://www.pomerium.com/docs/deploy/k8s/ingress)).
- The Mosh route uses `ingress.pomerium.io/udp_upstream: "true"` with the same path rules. One hostname cannot carry two TCP or UDP routes on different ports in the ingress controller. Give Mosh its own hostname.
- The T3 Code route is a normal Ingress with `ingress.pomerium.io/allow_websockets: "true"`, `pass_identity_headers`, and `preserve_host_header`.

Phase 2 is what closes the gaps in the next section: real latency, phone access, roaming, a certificate the phone trusts, and UDP 443 through his network.

## What local testing doesn't prove

Phase 1 runs on loopback. These stay open until the homelab:

- **Real latency and packet loss.** Compose on one machine hides them. Compare the HTTP/2 tunnel with HTTP/3 under delay and loss. The CONNECT-UDP hop is between `pomerium-cli` and Pomerium, so the delay that answers this question has to sit on that path (the Pomerium container's published interface). `tc netem` on the target container is still worth running: it delays the plain UDP hop after Pomerium, which is the number to subtract so the tunnel cost is visible. Example on the interface under test: `tc qdisc add dev eth0 root netem delay 40ms loss 1%`. Record keystroke round trip for Mosh, and time-to-next-byte for `/ws`, for `codec_type: auto` and `codec_type: http3`.
- **Phone access.** `*.localhost.pomerium.io` is `127.0.0.1` on the phone, which is the phone. Phase 2 uses the homelab LoadBalancer address on the LAN, or a remote name if the cluster is reachable from outside.
- **Roaming between networks.** Mosh's own roaming, and HTTP/3 connection migration, are different mechanisms. HTTP/3 migration is documented ([codec type](https://www.pomerium.com/docs/reference/codec-type)). Mosh roaming while its UDP is inside CONNECT-UDP is not. Phase 2 walks the laptop from one network to another with the TUI in use.
- **A certificate clients already trust.** mkcert covers the laptop browser. It does not cover a phone, and it may not cover `pomerium-cli`. Phase 2 uses cert-manager (or whatever already issues certs for the cluster) and a name the phone can validate.
- **UDP 443 through a real firewall and load balancer.** Publishing `443/udp` to localhost skips both. Phase 2 is the first time a QUIC packet has to survive his network.

## What local testing can answer

These three are design holes. Phase 1 answers them on the laptop. Write down the observed result next to each.

1. **Does revoking access kill an established Mosh session?** Docs: revoking a client binding terminates the associated client connection, and logout terminates all of them. For SSH, that includes connections started with that key ([client bindings](https://www.pomerium.com/docs/internals/client-binding)). The docs do not mention Mosh. Test: open Mosh through `pomerium-cli udp`, revoke the binding at `/.pomerium/session_binding_info`, and record whether the tunnel closes, whether `mosh-client` exits, and whether `mosh-server` on the target is still running. Repeat with a Pomerium logout. Run the same revoke against the SSH session as a control, because that outcome is documented. Also revoke while using the unsecured Mosh path, and confirm the session survives, which is the tradeoff above.
2. **Double login between T3 Code and Pomerium.** Fresh browser, web route only. Confirm the identity-provider redirect happens, then T3 Code still requires pairing. Reload and confirm both sessions stick. Revoke the T3 Code session and confirm Pomerium still proxies and the UI asks to pair again. Log out of Pomerium and confirm the request never reaches T3 Code, while the T3 Code cookie is still valid. Confirm `X-Pomerium-Jwt-Assertion` is present on the Verify service and that T3 Code does not create a session from it. The terminal route is not part of this test. A terminal user never gets a T3 Code cookie.
3. **Long-lived WebSocket idle time through the proxy.** Sign in, open a thread, send nothing. With `allow_websockets: true` and no `idle_timeout`, confirm `/ws` is still up at 30 seconds (the default route timeout, which websocket routes are documented to disable) and at 10 minutes. Then set `idle_timeout: 30s` on that route, idle again, and record when the socket closes and whether the UI reconnects. The terminal path has its own version of this question: leave the Mosh TUI idle for the same 10 minutes, since UDP routes also default the idle timeout to unlimited.

## Phases and acceptance

### Phase 1, laptop

Demo, in order:

- A denied email cannot open `https://t3.localhost.pomerium.io` or the SSH route. The authorize log shows the deny ([audit logs](https://www.pomerium.com/docs/capabilities/audit-logs)).
- An allowed email opens the T3 Code UI in a browser on the laptop, completes pairing, and sends a message. The agent process is the T3 Code server's child, not an SSH session.
- The same email runs `ssh <user>@shell@127.0.0.1 -p 2222`, lands in tmux on `target`, and runs a shell. T3 Code is not installed in that container. A second check starts Claude Code or Codex CLI inside that tmux if an API key is available. The path is accepted without that check.
- From that SSH session, start `mosh-server` on UDP 60001, then the `pomerium-cli udp` listener, then `mosh-client` through the wrapper. Type in the TUI.
- Repeat the three tests in the previous section.
- Run the unsecured Mosh baseline and the `tc netem` comparison.

Measure:

- Seconds from revoke to SSH drop, to `pomerium-cli` exit, and to `mosh-server` exit if it exits.
- Minutes `/ws` stays up at the default timeouts, and seconds until close with `idle_timeout: 30s`.
- Mosh keystroke round trip with no netem, with netem on the Pomerium interface, and with netem only on the target, for HTTP/2 and HTTP/3.

Done when those numbers are written down and both consumers work on the laptop with the target unpublished.

### Phase 2, homelab

Move the same Compose topology onto the cluster: ingress controller, LoadBalancer with TCP 443, UDP 443, and the SSH port (4022 if `config/ssh` is used), cert-manager, Keycloak or the identity provider the homelab already runs. Point the T3 Code Ingress at the web consumer and the SSH and UDP Ingresses at the terminal host.

This phase closes the local gaps:

| Gap from local testing      | What phase 2 does                                                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real latency and loss       | Repeat the keystroke and `/ws` timings on the LAN, without netem. Keep the phase 1 numbers beside them.                                                  |
| Phone access                | Open the T3 Code route from a phone on the LAN, and from off-LAN if the cluster is reachable. The phone uses the web consumer.                           |
| Roaming                     | Move the laptop between networks with Mosh in use. Record whether the TUI survives, and whether HTTP/3 behaves differently from HTTP/2.                  |
| Real TLS                    | Use a certificate the phone and `pomerium-cli` validate. No interstitial, no private CA installed by hand on the phone.                                  |
| UDP 443 through the network | Confirm QUIC reaches the LoadBalancer. If UDP 443 is dropped, HTTP/2 on TCP 443 is the fallback Pomerium already keeps, and that fallback is the result. |

Re-run the WebSocket idle test from the phone and from the laptop. A load balancer can close an idle connection even when Pomerium's route timeout is disabled. Re-run the Mosh revoke test once, in case the extra hop changes teardown.

Done when a phone can use T3 Code through the cluster, a terminal-only host can run an agent TUI through SSH and Mosh, and the five rows above have a written result.

## Mobile clients

T3 Code ships a native app and a web UI that a phone browser can use.

The native app is React Native, in `apps/mobile`, for iOS and Android. It is not a wrapper around the website. A saved connection (`apps/mobile/src/lib/connection.ts`) keeps the pairing URL, the HTTP and WebSocket base URLs, and either a bearer token or a DPoP access token. Pairing arrives as a URL or a QR code. The mobile pairing link is `t3code://pair?pairingUrl=...` (`apps/mobile/src/features/connection/pairing.ts`). After pairing, HTTP calls send `Authorization: Bearer` or `Authorization: DPoP` plus a `DPoP` proof (`packages/client-runtime/src/state/environmentHttpAuth.ts`). A WebSocket cannot set those headers, so the upgrade carries a short-lived ticket and the DPoP proof in the `dpop` query parameter (`packages/client-runtime/src/authorization/remote.ts`). The native client does not present the browser session cookie.

The web UI also has a web app manifest (`apps/web/public/manifest.webmanifest`, `display: standalone`). A phone can install that UI from the browser. That install is the same site, with the same cookies. It is not the App Store or Play app.

The Pomerium browser flow works for the phone browser and for that installed web UI. The browser follows the redirect to Keycloak, stores the `_pomerium` cookie, and Pomerium adds `X-Pomerium-Jwt-Assertion` on the proxied request. With the opt-in trust setting, `GET /api/auth/session` turns that assertion into a T3 session cookie, so the web UI does not need a pairing link.

The same flow does not sign in the native app. Pomerium's normal route answers a request that has no session cookie with a redirect to the identity provider. The native HTTP client does not complete that redirect and does not store `_pomerium`. The assertion header is added only after Pomerium has already authorized the request, so the trust setting never runs. The trust setting also only mints a cookie on the session endpoint. Later native calls authenticate with bearer or DPoP, which this proof does not issue from the assertion.

Options, limited to what Pomerium's docs describe:

- **In-app web view.** A web view can follow the Keycloak redirect and use the web UI, because it is a browser. The native client's own HTTP stack does not share that cookie jar, so the React Native screens still have no T3 credential.
- **Service account JWT.** Pomerium can authenticate a non-browser caller with `Authorization: Bearer Pomerium-${jwt}`, `X-Pomerium-Authorization`, or `Authorization: Pomerium` ([service accounts](https://www.pomerium.com/docs/capabilities/service-accounts)). The docs show that JWT being created in the Enterprise Console or Pomerium Zero, and they tie it to a user so the route policy still applies. `pomerium-cli` accepts the same JWT as `--service-account`. This gets a request through Pomerium without a redirect. It does not mint the bearer or DPoP token the native app sends to T3 Code.
- **Machine bearer tokens.** A route with `bearer_token_format: jwt` verifies a token from a declared issuer and does not redirect. A missing token is `401`, not a sign-in page. A request that carries both a session cookie and a bearer token is `400` ([bearer token access](https://www.pomerium.com/docs/capabilities/bearer-token-access), [bearer token format](https://www.pomerium.com/docs/reference/bearer-token-format)). Same gap as a service account: Pomerium authorization is not a T3 session.
- **Keep pairing for the native app.** Pairing still has to reach the T3 server. A cookie-only Pomerium route redirects that call before T3 Code sees it. Pairing works for the native app when the request is allowed through Pomerium by one of the non-browser methods above, or when the app is aimed at a T3 server that is not behind this proxy. This proof does not add that path.

The programmatic login `pomerium-cli` uses for UDP opens a localhost callback (`pomerium_programmatic=true`). A phone has no matching listener. That flow is how the terminal tunnel authenticates, not how the mobile app should.

## Local proof results

Run on this VM with `deploy/pomerium/test/run.sh`. Pomerium v0.34.3, `pomerium-cli` v0.34.1, Keycloak 26.0.7. The one-command suite exited 0.

| Check                    | Result                                              |
| ------------------------ | --------------------------------------------------- |
| dev@example.com web      | HTTP 200, T3 session `authenticated: true`          |
| dev@example.com SSH      | `printf ssh-ok` returned `ssh-ok`                   |
| dev@example.com Mosh     | `agent-tui ready`, then the echo `POMERIUM_MOSH_OK` |
| web-only@example.com web | HTTP 200, T3 session created                        |
| web-only@example.com SSH | denied                                              |
| outsider@example.com web | HTTP 403, authorize log `claim-unauthorized`        |
| outsider@example.com SSH | denied                                              |
| missing assertion        | `authenticated: false`                              |
| bad assertion            | `authenticated: false`                              |

The session cookie subject was `pomerium:<keycloak user id>`. Trust is off unless `T3CODE_POMERIUM_TRUST=true` plus the JWKS URL, issuer, and audience. Unit tests cover a valid assertion, a missing one, expiry, the wrong audience, a bad signature, and the off-by-default config (`vp test run apps/server/src/auth/PomeriumTrust.test.ts`, 6 passed).

Decisions recorded here:

- Keycloak, not the hosted authenticate service. Seeded realm `pomerium`, three fixture users, groups `developers`, `web`, and `outsiders`.
- Opt-in JWT trust is implemented. A valid assertion becomes a browser session. Pairing still works when the setting is off.
- Homelab manifests are in `deploy/pomerium/k8s`. They were not applied.

What this VM showed about the open questions:

- **HTTP/3 versus HTTP/2.** `codec_type: http3` listens on UDP 443. `pomerium-cli` then logs `http3tunneler` `connected` in the same second, with no `http3 tunneler failed` line. `pomerium-cli udp --help` has no flag to choose HTTP/2 or HTTP/3. With `codec_type: auto`, UDP 443 is closed, the CLI still tries QUIC first, and that attempt fails after 5.0 seconds (`http/3: unsupported: failed to connect to server: timeout: no recent network activity`, `05:19:40Z` to `05:19:45Z`) before the HTTP/2 tunnel connects. Echo latency, 30 samples, no added delay: direct Mosh p50 20.48 ms, p95 20.71 ms; HTTP/2 tunnel p50 20.02 ms, p95 20.49 ms; HTTP/3 tunnel p50 20.10 ms, p95 20.57 ms. On this host the tunnel is not the expensive hop. `tc qdisc add dev lo root netem delay 50ms` failed with `Specified qdisc kind is unknown`. Kernel 6.12.115+ has no `/lib/modules/6.12.115+/kernel/net/sched` and no `modprobe`, so `sch_netem` cannot be loaded. Loss and delay were not injected.
- **Revoke.** Disabling the Keycloak user `dev` did not stop Mosh echoes over the next 12 seconds. Pomerium sign-out for the browser session returned `200 Signed Out` and the UDP tunnel was still echoing 20 seconds later. The CLI session is separate from that cookie. The client-binding page listed the SSH key and did not list the UDP tunnel. Clicking revoke dropped an open SSH session in 0.16 seconds (`echo DONE` never ran). Revoking that SSH binding while Mosh was echoing did not stop the echoes. Pomerium's docs say a revoked binding terminates the associated client connection, and they do not mention Mosh ([client bindings](https://www.pomerium.com/docs/internals/client-binding)).
- **Idle WebSocket.** `GET /ws?orchestrationProtocol=2` through the T3 route, with the dev cookie, returned `101 Switching Protocols`. The socket was still open at 600 seconds. The client then closed it. The route sets `allow_websockets: true` and leaves `timeout` and `idle_timeout` unset, which is the documented way to disable both ([timeouts](https://www.pomerium.com/docs/reference/routes/timeouts)).
- **Roaming.** Not measured. Phase 2.
- **`pomerium-cli` and the local certificate.** The CLI used the host trust store after `update-ca-certificates` installed the proof CA. No extra CLI flag was required for that. Browsers and the headless Chrome used for the SSH user-code page needed the CA or `ignoreHTTPSErrors`.
- **Bridge networking.** Containers on a Compose bridge could not reach each other (connections timed out). Published host ports worked. The Compose file uses the host network for that reason. A normal Docker host should use the bridge and service DNS. The kustomize bundle does.
- **JWT to session.** Implemented and checked above. No longer an open product question for this proof.

Screenshots and the Mosh transcript are in `deploy/pomerium/test/artifacts/`: Keycloak sign-in, the T3 Code setup screen after a dev login through Pomerium, the outsider 403, and `mosh-session.txt`.

## Still open

- Mosh roaming through the tunnel. HTTP/3 is listening. A network change was not tested.
- Keystroke timings under delay and loss. This kernel cannot load `sch_netem`. The homelab LAN is the place to measure that.
- Whether an idle `/ws` survives a load balancer. It survived 10 minutes against Pomerium on this VM.
- Whether the homelab load balancer forwards UDP 443.
- A way for the native app to get a T3 bearer or DPoP session from a Pomerium assertion. The options above stop at Pomerium's authorization.
- Per-datagram audit of an established Mosh or WebSocket session. The log we saw is the authorization decision.
