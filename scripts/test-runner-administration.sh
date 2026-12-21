#!/usr/bin/env bash
# Opt-in only. Requires Linux, Docker and OpenSSH. No user identity or host config.
set -euo pipefail
dir=$(mktemp -d)
prefix="wollipog-test-${dir##*.}"
prefix=${prefix,,}
cleanup() {
  docker rm -f "$prefix-jump" "$prefix-target" >/dev/null 2>&1 || true
  docker network rm "$prefix" >/dev/null 2>&1 || true
  docker image rm "$prefix" >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT
BUILDX_CONFIG="$dir/buildx" docker build -t "$prefix" - <<'EOF'
FROM ubuntu:22.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server python3 && mkdir /run/sshd && useradd -m worker && passwd -d worker
EOF
docker network create --internal "$prefix"
ssh-keygen -q -t ed25519 -N '' -f "$dir/identity"
for name in jump target; do
  ssh-keygen -q -t ed25519 -N '' -f "$dir/$name"
  args=(--network "$prefix" --network-alias target)
  if [[ "$name" == jump ]]; then args=(-p 127.0.0.1::22); fi
  # A managed runner can have a private /tmp invisible to the Docker daemon.
  docker create --name "$prefix-$name" "${args[@]}" "$prefix" \
    /usr/sbin/sshd -D -e -h /hostkey -o AuthorizedKeysFile=/authorized -o PasswordAuthentication=no
  docker cp "$dir/$name" "$prefix-$name:/hostkey"
  docker cp "$dir/identity.pub" "$prefix-$name:/authorized"
  docker start "$prefix-$name"
done
docker network connect "$prefix" "$prefix-jump"
SSH_TEST_PORT=$(docker port "$prefix-jump" 22/tcp | cut -d: -f2)
export SSH_TEST_PORT
export SSH_TEST_DIR="$dir"
ssh-agent bash -ec '
  ssh-add "$SSH_TEST_DIR/identity"
  node --import tsx --test --test-name-pattern="disposable SSH" apps/control-plane/src/owner-decision.test.ts
'
