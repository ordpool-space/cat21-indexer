#!/usr/bin/env bash
#
# Publishes a built folder as the content of a branch of an artifact repository.
#
#   deploy-artifact.sh digest <folder>
#   deploy-artifact.sh publish <repository URL> <branch> <folder> <digest>
#
# digest:  one sha256 over the names and contents of all files. The job that
#          builds hands it to the job that deploys.
# publish: checks the digest, then replaces everything on the branch by the
#          folder, in one commit, without force. A missing branch is an error:
#          a mistyped name must not create one.
#
# GH_TOKEN is read by `git push` alone, through a credential helper: it is in no
# URL, no command line, no git config and no output. Bash and git only, because
# whatever else runs in this step could read it too.
set -euo pipefail
export LC_ALL=C

fail() { echo "deploy-artifact: $*" >&2; exit 1; }

digest() {
  local folder=$1 odd
  [ -d "$folder" ] || fail "$folder is no folder"
  odd=$(cd "$folder" && find . ! -type f ! -type d)
  [ -z "$odd" ] || fail "only files and folders can be deployed, not: $odd"
  [ -z "$(cd "$folder" && find . -name .git)" ] || fail "$folder contains a .git"
  [ -n "$(cd "$folder" && find . -type f)" ] || fail "$folder is empty"
  (cd "$folder" && find . -type f -print0 | sort -z | xargs -0 sha256sum) | sha256sum | cut -d ' ' -f 1
}

publish() {
  local url=$1 branch=$2 folder=$3 expected=$4 token=${GH_TOKEN-} actual target
  unset GH_TOKEN
  actual=$(digest "$folder")
  [ "$actual" = "$expected" ] || fail "the folder is not the one that was built: digest $actual, expected $expected"

  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  target=$work/target
  # Nothing from the machine's own git setup: no helpers, no hooks, no prompt.
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
  git clone --quiet --depth 1 --single-branch --branch "$branch" --template= "$url" "$target" \
    || fail "cannot read the branch $branch of $url"

  find "$target" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
  cp -R "$folder/." "$target/"
  # The bytes as they were built, whatever a .gitattributes among them says.
  mkdir -p "$target/.git/info"
  echo '* -text -ident -filter -working-tree-encoding' > "$target/.git/info/attributes"
  # --force: a .gitignore among the files hides nothing.
  git -C "$target" add --all --force
  if git -C "$target" diff --cached --quiet; then
    echo "$branch has this content already, nothing to deploy"
    return
  fi

  git -C "$target" -c core.hooksPath=/dev/null -c user.name='The Buildbot' -c user.email=noreply@haushoppe.art \
    commit --quiet --message "Auto-generated commit" --message "Triggered by commit: ${GITHUB_SERVER_URL-}/${GITHUB_REPOSITORY-}/commit/${GITHUB_SHA-}
GitHub Actions build: ${GITHUB_SERVER_URL-}/${GITHUB_REPOSITORY-}/actions/runs/${GITHUB_RUN_ID-}"
  # shellcheck disable=SC2016 # git's shell expands $GH_TOKEN, not this one.
  GH_TOKEN=$token git -C "$target" -c core.hooksPath=/dev/null -c credential.helper= \
    -c credential.helper='!f() { test "$1" = get && printf "username=x-access-token\npassword=%s\n" "$GH_TOKEN"; }; f' \
    push --quiet origin "HEAD:refs/heads/$branch" || fail "the push to $branch was refused"
  echo "deployed $(git -C "$target" rev-parse HEAD) to $branch"
}

case "${1-}:$#" in
  digest:2) digest "$2" ;;
  publish:5) publish "$2" "$3" "$4" "$5" ;;
  *) fail "usage: digest <folder> | publish <repository URL> <branch> <folder> <digest>" ;;
esac
