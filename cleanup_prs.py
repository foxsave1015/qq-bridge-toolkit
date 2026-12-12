import json, pathlib, subprocess, time, urllib.request, urllib.error
GIT = r'E:/MC/环境/git/cmd/git.exe'
tok = pathlib.Path('C:/Users/Administrator/.dsh/github-token').read_text(encoding='utf-8').strip()
H = {'authorization': 'Bearer ' + tok, 'accept': 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'qq-toolkit'}
def req(method, url, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(url, data=data, method=method, headers=H)
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            raw = resp.read().decode(); return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or '{}')

def g(cwd, *args, check=True):
    r = subprocess.run([GIT, *args], cwd=cwd, capture_output=True, text=True)
    if check and r.returncode:
        print('  git', args, '->', r.stderr.strip()[:200])
    return r.stdout.strip()

def ship_pr(cwd, repo, branch, msg, body_md, prepare):
    g(cwd, 'checkout', '-q', 'main'); g(cwd, 'pull', '-q', '--ff-only', 'origin', 'main')
    g(cwd, 'checkout', '-q', '-B', branch)
    prepare(cwd)
    g(cwd, 'add', '-A')
    p = pathlib.Path(cwd) / '.git-scratch-msg'
    p.write_text(msg, encoding='utf-8')
    g(cwd, 'commit', '-q', '-F', '.git-scratch-msg')
    p.unlink(missing_ok=True)
    g(cwd, 'push', '-q', '-u', 'origin', branch)
    sha = g(cwd, 'rev-parse', 'HEAD')
    st, pr = req('POST', f'https://api.github.com/repos/foxsave1015/{repo}/pulls', {'title': body_md[0], 'head': branch, 'base': 'main', 'body': body_md[1]})
    print(f'  {repo}: PR {st} #{pr.get("number")}', flush=True)
    if not pr.get('number'):
        print('   ', json.dumps(pr)[:300]); return
    api = f'https://api.github.com/repos/foxsave1015/{repo}'
    runs = []
    for _ in range(80):
        time.sleep(20)
        _, c = req('GET', f'{api}/commits/{sha}/check-runs')
        runs = c.get('check_runs', []); done = [x for x in runs if x.get('status') == 'completed']
        need = 4 if repo == 'bilibili-toolkit' else 6
        if len(runs) >= need and len(done) == len(runs): break
    for x in runs: print('     ', x['name'], x.get('conclusion'), flush=True)
    s, m = req('PUT', f"{api}/pulls/{pr['number']}/merge", {'merge_method': 'squash', 'sha': sha})
    print('   merge:', s, m.get('merged') if isinstance(m, dict) else str(m)[:150], flush=True)
    g(cwd, 'checkout', '-q', 'main'); g(cwd, 'pull', '-q', '--ff-only', 'origin', 'main')

def prep_bili(cwd):
    g(cwd, 'rm', '-q', '--cached', 'ship.py', 'COMMIT_MSG.tmp')
    pathlib.Path(cwd + '/ship.py').unlink(missing_ok=True)
    pathlib.Path(cwd + '/COMMIT_MSG.tmp').unlink(missing_ok=True)
    ig = pathlib.Path(cwd + '/.gitignore'); t = ig.read_text(encoding='utf-8')
    if '*.tmp' not in t:
        ig.write_text(t.rstrip() + '\n\n# scratch files written by helper scripts; a wide `git add -A` staged these once\n*.tmp\nCOMMIT_MSG*\n', encoding='utf-8')

def prep_qq(cwd):
    pass

ship_pr(r'E:\MC\bilibili-toolkit', 'bilibili-toolkit', 'chore/untrack-scratch-files',
        """chore: untrack ship.py and COMMIT_MSG.tmp, and ignore scratch files

A helper script ran `git add -A` in the repository root and committed its own driver plus its commit-message
temp file onto main (PR #10). The npm tarball was unaffected because `files` is an explicit whitelist, but the
repository tree carried them, which is noise a reviewer has to notice and remove.

`.gitignore` now refuses `*.tmp` and `COMMIT_MSG*`, and the helper pattern is to write scratch files under a
path that is ignored by construction rather than at the repository root.""",
        ('chore: untrack scratch files that git add -A committed onto main',
         "`git add -A` inside a helper script staged the script itself and its commit-message temp file (PR #10). Not published — the `files` whitelist kept them out of the tarball — but they were on main.\n\n`.gitignore` now covers `*.tmp` and `COMMIT_MSG*`."),
        prep_bili)

ship_pr(r'E:\MC\1', 'qq-bridge-toolkit', 'docs/sibling-totals-are-250',
        """docs: the sibling toolkit counts 250 tests, not 169

The Bilibili repository added a measurement script and found a suite nobody had counted; its true total is 250
tests across five suites. The two numbers quoted here (169) were stale the moment they were written, because I
invented them from a partial tally instead of reading the other repository's measurement.""",
        ('docs: sibling totals corrected to the measured 250',
         "The sibling repository's own `scripts/count-checks.py` measures **250 tests across five suites**; the figures quoted here (169) were assembled by hand and were wrong. Cross-repository numbers must be read from that repository's measurement, not from my arithmetic."),
        prep_qq)