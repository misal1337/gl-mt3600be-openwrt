#!/bin/sh
# Host unit tests for the dashboard chart in Access Point mode (needs node).
cd "$(dirname "$0")" && exec ${NODE:-node} run.js "$@"
