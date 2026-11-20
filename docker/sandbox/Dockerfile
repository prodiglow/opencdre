FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl bash \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm @anthropic-ai/claude-code opencode-ai \
  && npm cache clean --force

RUN mkdir -p /workspace /home/sandbox \
  && chown 1000:1000 /workspace /home/sandbox

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0755 /usr/local/bin/entrypoint.sh

ENV HOME=/home/sandbox
WORKDIR /workspace
USER 1000:1000

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
