#!/bin/sh
# Host unit tests for cortex/wan.js (needs node; set NODE=/path/to/node if it is not in PATH).
cd "$(dirname "$0")" && exec ${NODE:-node} run.js "$@"
