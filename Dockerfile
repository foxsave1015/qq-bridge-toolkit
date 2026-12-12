# The relay as a container: one process, no runtime dependencies beyond Node built-ins.
#
#   docker build -t qq-bridge-toolkit-relay .
#
# Read the two configuration facts before running it anywhere useful:
#
#   1. The shipped example binds 127.0.0.1. Inside a container that address is the container's own loopback,
#      so a gateway in another container cannot reach it. Set "listenHost": "0.0.0.0" in the config you
#      mount, and address the container by service name (see docker-compose.example.yml).
#   2. The relay reads qq-bot/relay.config.json from next to its own file, so the config has to be mounted
#      at that path. It is not baked into the image: an image built from this repository carries no
#      endpoint, no allowlist and no secret.
#
# The token needs no .env in a container: the relay checks the process environment first, so -e
# ONEBOT_TOKEN=<value> is enough. $DSH_HOME/.env stays as the fallback for Desktop installs.
#
# engines in package.json asks for Node >= 22.13; node:22-slim is asserted below rather than trusted,
# because the patch level of that tag moves.
FROM node:22-slim

WORKDIR /app

RUN node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (!(a>22 || (a===22&&b>=13))) { console.error("node " + process.versions.node + " is older than the 22.13 this project requires"); process.exit(1) }'

# --chown matters: the relay keeps one transcript file per chat under qq-bot/sessions, and a read-only
# root-owned directory would make every reply fail on the way to the disk write.
COPY --chown=node:node qq-bot/ ./qq-bot/

# The fallback location for a token file. Unset if you pass ONEBOT_TOKEN in the environment instead.
ENV DSH_HOME=/home/node/.dsh

EXPOSE 3200

USER node

# The relay has no HTTP health route - anything that is not POST gets 405 and an unconfigured relay answers
# 503 - so the probe is a TCP connect to the configured listenPort, which is exactly "the process is up and
# holding its port". A live QQ session is the only thing that proves the rest.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "-e", "const fs=require('node:fs');const net=require('node:net');let port=3200;try{port=Number(JSON.parse(fs.readFileSync('/app/qq-bot/relay.config.json','utf8')).listenPort)||3200}catch{}const s=net.connect(port,'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),4000)"]

CMD ["node", "qq-bot/qq_relay.mjs"]
