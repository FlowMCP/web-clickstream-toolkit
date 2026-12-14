#!/usr/bin/env bash
# Download the monthly Wikipedia clickstream files of one or more languages.
#
# Every value comes from the environment and is required (no silent default):
#   CLICKSTREAM_LANGS    languages, space- or comma-separated, e.g. "de" or "de,en"
#   CLICKSTREAM_RAW_DIR  folder for the raw files (an external drive is the right place);
#                        files land in <dir>/<lang>/clickstream-<lang>wiki-<month>.tsv.gz
#   CLICKSTREAM_RATE     curl --limit-rate value, e.g. 3M
#   CLICKSTREAM_FROM     first month, YYYY-MM (German and English start 2017-11)
#   CLICKSTREAM_TO       last month, YYYY-MM or "latest"
#
# The months come from the index of dumps.wikimedia.org/other/clickstream/. A file
# whose size equals the server's content-length is skipped, a shorter one is resumed
# (curl -C -), and every download is checked against that size again. A month that
# was not published for a language (HTTP 404) is reported as ABSENT, not as an error.
# Run it throttled on a weak machine:
#   taskpolicy -c background nice -n 19 bash scripts/download-months.sh
#
# Exit codes: 0 all files complete, 1 missing or invalid variable,
#             2 download or size error, 3 month index not readable.

set -u

BASE='https://dumps.wikimedia.org/other/clickstream'
AGENT='FlowMCP web-clickstream-toolkit (+https://github.com/FlowMCP)'

require() {
    if [ -z "${!1:-}" ]; then
        echo "CS-DOWNLOAD-001: environment variable $1 is required" >&2
        exit 1
    fi
}

require CLICKSTREAM_LANGS
require CLICKSTREAM_RAW_DIR
require CLICKSTREAM_RATE
require CLICKSTREAM_FROM
require CLICKSTREAM_TO

if ! [[ "${CLICKSTREAM_FROM}" =~ ^[0-9]{4}-[0-9]{2}$ ]]; then
    echo "CS-DOWNLOAD-002: CLICKSTREAM_FROM must be YYYY-MM, got '${CLICKSTREAM_FROM}'" >&2
    exit 1
fi
if ! [[ "${CLICKSTREAM_TO}" =~ ^([0-9]{4}-[0-9]{2}|latest)$ ]]; then
    echo "CS-DOWNLOAD-002: CLICKSTREAM_TO must be YYYY-MM or latest, got '${CLICKSTREAM_TO}'" >&2
    exit 1
fi

if ! [[ "${CLICKSTREAM_RATE}" =~ ^[0-9]+[KMG]?$ ]]; then
    echo "CS-DOWNLOAD-007: CLICKSTREAM_RATE must be a number with an optional K, M or G, got '${CLICKSTREAM_RATE}'" >&2
    exit 1
fi

LANGS="$(echo "${CLICKSTREAM_LANGS}" | tr ',' ' ')"
for lang in ${LANGS}; do
    if ! [[ "${lang}" =~ ^[a-z]{2,3}(-[a-z]+)?$ ]]; then
        echo "CS-DOWNLOAD-003: '${lang}' is not a Wikipedia language code such as de, en, zh" >&2
        exit 1
    fi
done

MONTHS="$(curl -s --max-time 60 -A "${AGENT}" "${BASE}/" | grep -o 'href="[0-9]\{4\}-[0-9]\{2\}/"' | grep -o '[0-9]\{4\}-[0-9]\{2\}' | sort -u)"
if [ -z "${MONTHS}" ]; then
    echo "CS-DOWNLOAD-004: month index ${BASE}/ not readable" >&2
    exit 3
fi

local_size() {
    if [ -f "$1" ]; then stat -f %z "$1" 2>/dev/null || stat -c %s "$1"; else echo 0; fi
}

# Prints "<status> <content-length>" of a HEAD request.
remote_head() {
    curl -sI --max-time 60 -A "${AGENT}" "$1" | tr -d '\r' | awk '
        /^HTTP\// { status = $2 }
        tolower($1) == "content-length:" { size = $2 }
        END { print status, size }'
}

fetch() {
    local lang="$1"
    local month="$2"
    local name="clickstream-${lang}wiki-${month}.tsv.gz"
    local url="${BASE}/${month}/${name}"
    local file="${CLICKSTREAM_RAW_DIR}/${lang}/${name}"
    local head status expected
    head="$(remote_head "${url}")"
    status="${head%% *}"
    expected="${head#* }"
    if [ "${status}" = "404" ]; then
        echo "$(date '+%F %T') ABSENT ${lang} ${month} (not published)"
        return 0
    fi
    if [ "${status}" != "200" ] || [ -z "${expected}" ] || [ "${expected}" = "${status}" ]; then
        echo "CS-DOWNLOAD-005: ${url} answered '${head}'" >&2
        exit 2
    fi
    if [ "$(local_size "${file}")" = "${expected}" ]; then
        echo "$(date '+%F %T') SKIP ${lang} ${month} (complete, ${expected} bytes)"
        return 0
    fi
    mkdir -p "${CLICKSTREAM_RAW_DIR}/${lang}"
    echo "$(date '+%F %T') START ${lang} ${month} (${expected} bytes, rate ${CLICKSTREAM_RATE})"
    curl -s -C - --retry 3 --retry-delay 20 --limit-rate "${CLICKSTREAM_RATE}" -A "${AGENT}" -o "${file}" "${url}"
    local got
    got="$(local_size "${file}")"
    if [ "${got}" != "${expected}" ]; then
        echo "CS-DOWNLOAD-006: ${lang} ${month} has ${got} bytes, expected ${expected}" >&2
        exit 2
    fi
    echo "$(date '+%F %T') DONE ${lang} ${month} (${got} bytes)"
}

COUNT=0
for month in ${MONTHS}; do
    if [[ "${month}" < "${CLICKSTREAM_FROM}" ]]; then continue; fi
    if [ "${CLICKSTREAM_TO}" != "latest" ] && [[ "${month}" > "${CLICKSTREAM_TO}" ]]; then continue; fi
    for lang in ${LANGS}; do
        fetch "${lang}" "${month}"
    done
    COUNT=$((COUNT + 1))
done

echo "$(date '+%F %T') READY ${COUNT} months (${CLICKSTREAM_FROM} .. ${CLICKSTREAM_TO}) for ${LANGS}"
