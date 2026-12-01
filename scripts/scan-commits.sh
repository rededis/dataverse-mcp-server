#!/usr/bin/env bash
# Scans commits with the rules in .betterleaks.toml (#124): their diffs, a
# merge commit against its first parent, and their messages. The lint job in
# ci.yml and the pre-push hook both call it (#167), so the scans cannot drift
# apart. Two scans of the same commits:
#
# - Environment hosts and tenant or client IDs, in every commit given.
# - GUIDs and private terms (#231), only in the commits after BOUNDARY below:
#   the history before it holds real IDs and names and is not rewritten.
#   The GUID rule is in .betterleaks.toml. The term rule is built here from
#   the PRIVATE_TERMS environment variable; with no terms in it, it is left
#   out with a note and the GUID rule runs alone.
#
#   scan-commits.sh <betterleaks binary> <git log revisions>...
#
# The revisions are what git log takes: HEAD for the whole history, or
# <commit> --not --remotes=origin for the commits a push adds. They go to
# Betterleaks as one string, so none may contain a space.
# It runs from the root of the repository, wherever it is called from: the
# rules file is read from there. So the binary is an absolute path or a name
# on PATH, not a path relative to another directory.
# A finding is printed as its rule, file, line and commit only; one in a
# message, as its rule, commit and line in the message. Never the matched
# line or the commit message: a term or an ID next to the match would show
# in a public log. Look the line up in the repository instead.
# Every scan runs, and any finding or error fails the script; a failing git
# log stops it there.
set -euo pipefail

# The last commit on main before #231. A commit that only removes a GUID or
# a term adds no line with it, so the commits after this one pass.
BOUNDARY=42dd4dcfbb375ad85554308f34f7f1ef4021cfdd

if [ "$#" -lt 2 ]; then
  echo "usage: $0 <betterleaks binary> <git log revisions>..." >&2
  exit 64
fi

betterleaks=$1
shift

# Assigned first: a failing rev-parse stops the script here, not at the scans.
root=$(git rev-parse --show-toplevel)
cd "$root"

status=0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The message stream the scans read; the commit of a message finding is
# taken from its `commit <sha>` line.
MESSAGES='commit %H%n%B'

# A finding is printed from a report these templates build, from the fields
# they name only: a finding also holds the matched line and the commit
# message.
cat >"$tmp/diffs.tmpl" <<'EOF'
{{ range . }}scan-commits: {{ .RuleID }} in {{ .File }}:{{ .StartLine }}, commit {{ .Commit }}
{{ end }}
EOF
cat >"$tmp/messages.tmpl" <<'EOF'
{{ range . }}{{ .RuleID }} {{ .StartLine }}
{{ end }}
EOF

# Scans the diffs and the messages of the commits in the revs array.
# $1: what the scan looks for, for its error line. The rest: Betterleaks
# options, the config and its rules.
# Exit 3 is a finding, any other failure an error. Betterleaks' own output
# is not printed at all: it quotes the matched line, the commit message, or,
# on an invalid regex in a term, the whole rule.
scan() {
  local what=$1 result
  shift
  local run=("$betterleaks" "$@" --redact --no-banner --exit-code 3 --report-format template)

  result=0
  "${run[@]}" --report-template "$tmp/diffs.tmpl" --report-path "$tmp/diffs.found" \
    git . --log-opts="--diff-merges=first-parent ${revs[*]}" >/dev/null 2>&1 || result=$?
  case $result in
    0) ;;
    3)
      grep . "$tmp/diffs.found" >&2
      status=1
      ;;
    *) scan_error "$what" "$result" ;;
  esac

  # A message finding has no commit: its line is counted in the stream, and
  # the commit is the one on the last `commit <sha>` line above it.
  git log --format="$MESSAGES" "${revs[@]}" >"$tmp/messages.txt"
  result=0
  "${run[@]}" --report-template "$tmp/messages.tmpl" --report-path "$tmp/messages.found" \
    stdin <"$tmp/messages.txt" >/dev/null 2>&1 || result=$?
  case $result in
    0) ;;
    3)
      # One pass: the findings by line first, then the stream.
      awk '
        NR == FNR { if (NF) rules[$2] = rules[$2] " " $1; next }
        /^commit [0-9a-f]+$/ && length($2) == 40 { sha = $2; start = FNR }
        FNR in rules {
          n = split(rules[FNR], found, " ")
          for (i = 1; i <= n; i++) {
            printf "scan-commits: %s in the message of commit %s, line %d\n", found[i], sha, FNR - start
          }
        }' "$tmp/messages.found" "$tmp/messages.txt" >&2
      status=1
      ;;
    *) scan_error "$what" "$result" ;;
  esac
}

# $1: what the scan looks for, $2: its exit status.
scan_error() {
  echo "scan-commits: the $1 scan could not run (exit $2); run Betterleaks by hand to see why, and keep its output out of public logs." >&2
  status=1
}

# Environment hosts and tenant or client IDs, in every commit given.
revs=("$@")
scan "host and ID" --config .betterleaks.toml --disable-rule guid

# GUIDs and private terms, from the boundary. ^BOUNDARY goes before the
# caller's revisions: after their --not it would count as a commit to scan.
# A clone without the boundary commit scans everything it was given.
if git cat-file -e "$BOUNDARY^{commit}" 2>/dev/null; then
  revs=("^$BOUNDARY" "$@")
else
  echo "scan-commits: the boundary commit $BOUNDARY is not in this clone; the GUID and term scan reads every commit given." >&2
fi

# The rules file, and the term rule after it when there are terms. One term
# or regex per line, matched case-insensitively; blank lines and lines
# starting with # are skipped, as are blanks and a carriage return around a
# term.
cp .betterleaks.toml "$tmp/rules.toml"
rules=(--enable-rule guid)
terms=$(printf '%s\n' "${PRIVATE_TERMS-}" |
  sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e '/^$/d' -e '/^#/d' |
  sed -e 's/^/(?:/' -e 's/$/)/' | paste -sd '|' -)
if [ -n "$terms" ]; then
  {
    echo
    echo '[[rules]]'
    echo 'id = "private-term"'
    echo 'description = "Private term"'
    echo "regex = '''(?i)(?:$terms)'''"
  } >>"$tmp/rules.toml"
  rules+=(--enable-rule private-term)
else
  echo "scan-commits: PRIVATE_TERMS holds no terms, so the term rule is left out; the GUID rule still runs." >&2
fi
scan "GUID and term" --config "$tmp/rules.toml" "${rules[@]}"

exit "$status"
