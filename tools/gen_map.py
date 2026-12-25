#!/usr/bin/env python3
"""Generate map.json for wildcard-router from lane.db (card t_a5198df8).

Map = slug -> origin URL for every site served through the wildcard.
Sources (never guess — every candidate must curl-verify 200):
  1. live Railway GraphQL domains(serviceId) -> serviceDomains (authoritative;
     catches stale deploys.origin, e.g. strays regrouped by t_89effd8a)
  2. deploys.origin fallback
Writes map.json (sorted). Exit 0 = every slug mapped and verified.

Usage: python3 tools/gen_map.py [--no-walk]
"""
import argparse
import concurrent.futures as cf
import json
import os
import sqlite3
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

LANE = Path('/Users/rleon/.hermes/projects/websites/lane.db')
RAILWAY_CFG = Path('/Users/rleon/.railway/config.json')
OUT = Path(__file__).resolve().parent.parent / 'map.json'
_ENV_CACHE = {}


def gql(query):
    tok = os.environ.get("RAILWAY_API_TOKEN")
    if not tok:
        try:
            tok = open("/Users/rleon/.hermes/projects/websites/credentials/railway_api_token.txt").read().strip()
        except OSError:
            pass
    if not tok:
        cfg = json.load(open(RAILWAY_CFG))
        tok = cfg['user']['accessToken']
    body = json.dumps({'query': query}).encode()
    req = urllib.request.Request('https://backboard.railway.com/graphql/v2', data=body, headers={
        'Authorization': f"Bearer {tok}",
        'Content-Type': 'application/json',
        'User-Agent': 'railway-cli/4.0 (websites-lane wildcard-router)'})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        return {'__http__': e.code, 'body': e.read().decode()[:300]}
    except Exception as e:
        return {'__error__': str(e)}


def env_for(project):
    if project not in _ENV_CACHE:
        r = gql('{ project(id: "%s") { baseEnvironmentId primaryEnvironmentId } }' % project)
        p = (r.get('data') or {}).get('project') or {}
        _ENV_CACHE[project] = p.get('baseEnvironmentId') or p.get('primaryEnvironmentId')
    return _ENV_CACHE[project]


def live_service_domains(project, service):
    env = env_for(project)
    if not env:
        return []
    r = gql('{ domains(environmentId: "%s", projectId: "%s", serviceId: "%s") '
            '{ serviceDomains { domain } } }' % (env, project, service))
    d = (r.get('data') or {}).get('domains') or {}
    return ['https://' + sd['domain'] for sd in (d.get('serviceDomains') or [])]


def curl_code(url):
    try:
        out = subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}',
                              '--max-time', '20', url + '/'],
                             capture_output=True, text=True, timeout=25)
        return out.stdout.strip()
    except Exception:
        return 'ERR'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--no-walk', action='store_true', help='skip live curl verification')
    args = ap.parse_args()

    db = sqlite3.connect(str(LANE))
    rows = db.execute(
        "SELECT slug, origin, service, project FROM deploys "
        "WHERE origin IS NOT NULL AND origin != '' ORDER BY slug").fetchall()

    final, unverified = {}, []
    for slug, origin, service, project in rows:
        cands = []
        if service and project:
            cands.extend(live_service_domains(project, service))
        if origin and origin not in cands:
            cands.append(origin)
        if args.no_walk:
            if cands:
                final[slug] = cands[0]
            continue
        code_by_cand = {}
        if cands:
            with cf.ThreadPoolExecutor(min(8, len(cands))) as ex:
                for c, code in zip(cands, ex.map(curl_code, cands)):
                    code_by_cand[c] = code
        hit = next((c for c in cands if code_by_cand.get(c) == '200'), None)
        if hit:
            final[slug] = hit
        else:
            unverified.append((slug, cands, code_by_cand))

    OUT.write_text(json.dumps(final, indent=1, sort_keys=True) + '\n')
    print(f'wrote {OUT} with {len(final)} slugs')
    for slug, cands, codes in unverified:
        print(f'UNVERIFIED {slug}: {[(c, codes.get(c)) for c in cands]}', file=sys.stderr)
    return 1 if unverified else 0


if __name__ == '__main__':
    sys.exit(main())
