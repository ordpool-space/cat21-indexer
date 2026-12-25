#!/usr/bin/env bash
#
# Lets the deploy job of a build workflow check what the build job handed it.
#
#   built-files.sh digest <folder>
#   built-files.sh check <folder> <digest> <repository URL> <branch>
#
# digest: one sha256 over the names and contents of all files.
# check:  the folder has that digest, and the branch it goes to exists. The
#         deploy tool would create a missing one, so a mistyped name must stop
#         here. Shell and git only: this runs before any package does.
set -euo pipefail
export LC_ALL=C

fail() { echo "built-files: $*" >&2; exit 1; }

digest() {
  local folder=$1 odd
  [ -d "$folder" ] || fail "$folder is no folder"
  odd=$(cd "$folder" && find . ! -type f ! -type d)
  [ -z "$odd" ] || fail "only files and folders can be deployed, not: $odd"
  [ -z "$(cd "$folder" && find . -name .git)" ] || fail "$folder contains a .git"
  [ -n "$(cd "$folder" && find . -type f)" ] || fail "$folder is empty"
  (cd "$folder" && find . -type f -print0 | sort -z | xargs -0 sha256sum) | sha256sum | cut -d ' ' -f 1
}

check() {
  local folder=$1 expected=$2 url=$3 branch=$4 actual
  actual=$(digest "$folder")
  [ "$actual" = "$expected" ] || fail "the folder is not the one that was built: digest $actual, expected $expected"
  GIT_TERMINAL_PROMPT=0 git ls-remote --exit-code "$url" "refs/heads/$branch" || fail "cannot find the branch $branch of $url"
}

case "${1-}:$#" in
  digest:2) digest "$2" ;;
  check:5) check "$2" "$3" "$4" "$5" ;;
  *) fail "usage: digest <folder> | check <folder> <digest> <repository URL> <branch>" ;;
esac
