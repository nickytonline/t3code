FROM debian:bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-server mosh tmux ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /run/sshd /etc/pomerium \
  && useradd --create-home --shell /bin/bash agent \
  && printf '%s\n' /usr/local/bin/agent-tui >> /etc/shells \
  && printf '%s\n' 'case $- in *i*) exec /usr/local/bin/agent-tui ;; esac' >> /home/agent/.bashrc \
  && chown agent:agent /home/agent/.bashrc

COPY agent-tui /usr/local/bin/agent-tui
COPY sshd-pomerium.conf /etc/ssh/sshd_config.d/50-pomerium.conf
COPY entrypoint.sh /entrypoint.sh

RUN chmod 755 /usr/local/bin/agent-tui /entrypoint.sh

EXPOSE 22 60001/udp
ENTRYPOINT ["/entrypoint.sh"]
