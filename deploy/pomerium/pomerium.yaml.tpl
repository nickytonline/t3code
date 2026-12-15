authenticate_service_url: https://authenticate.localhost.pomerium.io
idp_provider: oidc
idp_provider_url: https://127.0.0.1:8443/realms/pomerium
certificate_authority_file: /pomerium/tls.crt
idp_client_id: pomerium
idp_client_secret: local-pomerium-client-secret
idp_scopes: openid,email,profile

signing_key_file: /pomerium/ec_private.pem
certificate_file: /pomerium/tls.crt
certificate_key_file: /pomerium/tls.key

address: :443
codec_type: __CODEC_TYPE__
ssh_address: :2222
ssh_user_ca_key_file: /pomerium/ssh/pomerium_user_ca_key
ssh_host_key_files:
  - /pomerium/ssh/pomerium_ssh_host_ed25519_key

routes:
  - from: https://verify.localhost.pomerium.io
    to: http://127.0.0.1:8000
    pass_identity_headers: true
    allow_any_authenticated_user: true
  - from: https://t3.localhost.pomerium.io
    to: http://127.0.0.1:3773
    preserve_host_header: true
    pass_identity_headers: true
    allow_websockets: true
    # timeout and idle_timeout stay unset. Pomerium turns both off for a
    # websocket route unless they are set. That is what the idle hold relies on.
    policy:
      - allow:
          or:
            - claim/groups:
                has: web
            - claim/groups:
                has: developers
  - from: ssh://shell
    to: ssh://127.0.0.1:22022
    policy:
      - allow:
          or:
            - claim/groups:
                has: developers
  - from: udp+https://mosh.localhost.pomerium.io:60001
    to: udp://127.0.0.1:60001
    policy:
      - allow:
          or:
            - claim/groups:
                has: developers
