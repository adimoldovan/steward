#!/bin/sh
# Runs the e2e suite in a Linux container. Arguments go to `playwright test`.
# `seccomp=unconfined` lets Chromium make the user namespaces its sandbox needs.
set -e
cd "$(dirname "$0")/../../.."
docker build -q -t steward-e2e -f test/e2e/linux/Dockerfile . >/dev/null
exec docker run --rm --init --ipc=host --security-opt seccomp=unconfined -e CI \
  steward-e2e npx playwright test "$@"
